import type { Pool, PoolClient } from "pg";
import { appendSkillRelease, GroupStorageError, incrementGroupRevision, lockGroupForMutation, upsertPublicSkillSource } from "./group-storage.js";
import { PublicReleaseResolutionError, type PreparedPublicRelease } from "./public-releases.js";
import { recordSetUpdate, type SetUpdateApproval } from "./set-history.js";

/*
 * Library skills in Sets are pinned to the release they were added at. Once a day, for each library skill some Set
 * holds, the library's listed folder version is compared with the releases we know; a new one is resolved exactly
 * as adding the skill today would pin it (its GitHub default branch), and becomes the library's current release.
 * Automatic Sets take it on their own (see set-update-policy.ts); in a Set on "Ask me first" the owner sees it in
 * the Set's updates and decides.
 */

/**
 * SQL for the id of the library's current release of a source when its files differ from the item's release;
 * NULL otherwise (or when the source isn't a library skill). `sourceId` and `releaseId` are SQL expressions
 * (columns), never user input.
 */
export function newerLibraryReleaseSql(sourceId: string, releaseId: string) {
  return `(
    SELECT library.release_id
    FROM library_current_releases library
    JOIN skill_releases current_library ON current_library.id = library.release_id
    JOIN skill_releases pinned ON pinned.id = ${releaseId}
    WHERE library.source_id = ${sourceId} AND current_library.tree_sha <> pinned.tree_sha
  )`;
}

export type LibraryCheckDeps = {
  /** The folder version (tree SHA) the published library lists for each skill; a skill not listed is left out. */
  listedTrees: (catalogSkillIds: string[]) => Promise<Map<string, string | null>>;
  /** The library skill's current release, as adding it pins it; throws when it can't be resolved. */
  resolveRelease: (catalogSkillId: string) => Promise<PreparedPublicRelease>;
  /** Where the last run stopped (source id), so every library skill in a Set gets checked in turn. */
  cursor: string | null;
  /** Per source, the listed folder version already looked up, so an unchanged listing isn't asked about again. */
  seen: Record<string, string>;
  /** True once the run is out of time: checked before each lookup, so a slow batch stops where it is. */
  shouldStop?: () => boolean;
};

export type LibraryCheckResult = {
  checked: number; resolved: number; newer: number; failed: number;
  cursor: string | null; seen: Record<string, string>;
};

/** Library skills checked per run; the next run carries on after the last one, then starts over. */
const BATCH = 500;
/** Most library skills looked up on GitHub per run. */
const MAX_RESOLVES = 25;

export async function checkLibraryVersions(pool: Pool, deps: LibraryCheckDeps): Promise<LibraryCheckResult> {
  const found = await pool.query<{ sourceId: string; catalogSkillId: string; currentTree: string | null }>(
    `
      SELECT source.id AS "sourceId", source.catalog_skill_id AS "catalogSkillId", current_library.tree_sha AS "currentTree"
      FROM skill_sources source
      LEFT JOIN library_current_releases library ON library.source_id = source.id
      LEFT JOIN skill_releases current_library ON current_library.id = library.release_id
      WHERE source.kind = 'catalog' AND source.tombstoned_at IS NULL
        -- Only Sets that take updates (Favorites aren't reviewed and frozen Sets stay as they are, so they aren't checked).
        AND EXISTS (
          SELECT 1 FROM skill_group_items item JOIN skill_groups g ON g.id = item.group_id
          WHERE item.source_id = source.id AND item.release_id IS NOT NULL AND g.disabled_at IS NULL AND NOT g.is_favorites
            AND g.update_policy <> 'frozen'
        )
        AND ($1::uuid IS NULL OR source.id > $1::uuid)
      ORDER BY source.id
      LIMIT $2
    `,
    [deps.cursor, BATCH],
  );
  const rows = found.rows;
  const seen = { ...deps.seen };
  const result: LibraryCheckResult = {
    checked: rows.length, resolved: 0, newer: 0, failed: 0,
    // A full batch: carry on after it next time; a short one: the end was reached, start over.
    cursor: rows.length === BATCH ? rows[rows.length - 1].sourceId : null,
    seen,
  };
  if (!rows.length) return result;
  const listed = await deps.listedTrees(rows.map((row) => row.catalogSkillId));
  for (const [index, row] of rows.entries()) {
    const tree = listed.get(row.catalogSkillId);
    // Not listed (or listed without a folder version), the current one already, or already looked up: nothing new.
    // A listed version we knew before isn't skipped: the library may have gone back to it.
    if (!tree || row.currentTree === tree || seen[row.sourceId] === tree) continue;
    if (result.resolved >= MAX_RESOLVES || deps.shouldStop?.()) {
      // Stopped early: the next run carries on from the last library skill handled.
      result.cursor = index > 0 ? rows[index - 1].sourceId : deps.cursor;
      break;
    }
    result.resolved += 1;
    try {
      const release = await deps.resolveRelease(row.catalogSkillId);
      await recordRelease(pool, row.sourceId, release);
      if (release.coordinates.treeSha !== row.currentTree) result.newer += 1;
      seen[row.sourceId] = tree;
    } catch (error) {
      result.failed += 1;
      // What won't change until the library's listing does (GitHub's SKILL.md isn't the one the library lists yet,
      // the repository or folder is gone or moved) waits for that. Anything else (rate limits, outages, the full
      // catalog not loading, a database hiccup) is tried again next run; a catalog failure costs no GitHub calls.
      const lasting = error instanceof GroupStorageError || (error instanceof PublicReleaseResolutionError
        && (error.code === "skill_changed" || error.code === "repository_unavailable" || error.code === "invalid_source"));
      if (lasting) seen[row.sourceId] = tree;
    }
  }
  return result;
}

/** Records the library's current release for the source, unless the library skill now lives somewhere else. */
async function recordRelease(pool: Pool, sourceId: string, release: PreparedPublicRelease) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const resolvedSource = await upsertPublicSkillSource(client, release.source);
    if (resolvedSource !== sourceId) throw new GroupStorageError("source_mismatch", "Library skill moved");
    await appendSkillRelease(client, { sourceId, ...release.coordinates, createdBy: release.createdBy });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export type LibraryGroupItemUpdate = { itemId: string; releaseId: string; updated: boolean };

/**
 * Moves a library skill in the Set to the library's newer release the owner reviewed. Refused when there's no newer
 * release, or a newer one than the reviewed one came in since. The caller has checked the user may manage the Set.
 */
export async function updateLibraryGroupItemWithClient(
  client: PoolClient,
  groupId: string,
  itemId: string,
  /** Who approved it (null: auto-update), and the version they reviewed. */
  { reviewedReleaseId, approvedBy }: SetUpdateApproval,
): Promise<LibraryGroupItemUpdate> {
  await lockGroupForMutation(client, groupId);
  const found = await client.query<{ sourceId: string; releaseId: string; newerReleaseId: string | null }>(
    `
      SELECT item.source_id AS "sourceId", item.release_id AS "releaseId",
        ${newerLibraryReleaseSql("item.source_id", "item.release_id")} AS "newerReleaseId"
      FROM skill_group_items item
      JOIN skill_sources source ON source.id = item.source_id AND source.kind = 'catalog'
      WHERE item.id = $1 AND item.group_id = $2 AND item.release_id IS NOT NULL
    `,
    [itemId, groupId],
  );
  const row = found.rows[0];
  if (!row) throw new Response("Library skill not found in this Set", { status: 404 });
  if (!row.newerReleaseId) throw new Response("The Set already has the library's newest version", { status: 409 });
  if (reviewedReleaseId !== undefined && reviewedReleaseId !== row.newerReleaseId) {
    throw new Response("A newer version came out since you looked. Review it again.", { status: 409 });
  }
  const moved = await client.query(
    "UPDATE skill_group_items SET release_id = $3 WHERE id = $1 AND group_id = $2 AND source_id = $4",
    [itemId, groupId, row.newerReleaseId, row.sourceId],
  );
  if (moved.rowCount) {
    await incrementGroupRevision(client, groupId);
    await recordSetUpdate(client, { groupId, itemId, fromReleaseId: row.releaseId, toReleaseId: row.newerReleaseId, approvedBy });
  }
  return { itemId, releaseId: row.newerReleaseId, updated: Boolean(moved.rowCount) };
}
