import type { Pool } from "pg";
import { appendSkillRelease, incrementGroupRevision, lockGroupForMutation, upsertPublicSkillSource } from "./group-storage.js";
import type { PreparedPublicRelease } from "./public-releases.js";
import { recordSetUpdate } from "./set-history.js";
import { savedKeysForSetItems } from "./set-item-view-only.js";
import { CLOUD_TOO_LARGE, syncedSkillGithubUrl, type SyncedPublicSource } from "./synced-group-publication.js";

/*
 * A skill added to a Set from the owner's Mac before it synced, that the library didn't recognize, was left view-only
 * ("Can't install"), though its Mac's git remote says where it lives publicly. Adding one now takes its public
 * version (see publicationForSyncedSkill); this puts the same public version into the items added before, so people
 * can install them. The owner's synced copy comes first: an item whose skill has a saved copy is left for the owner
 * to share. Run hourly by catalog-index-background, a slice of the items at a time.
 */

/** The view-only reasons a public version replaces: not recognized as a library skill, or too large to sync. */
export const PUBLIC_FALLBACK_REASONS = ["synced_ambiguous", "synced_unresolved", CLOUD_TOO_LARGE] as const;

type Candidate = {
  itemId: string; groupId: string; syncedSkillId: string; syncedOwnerId: string; reason: string;
  githubUrl: string | null; gitRelativePath: string | null;
};

export type SetPublicLinkResult = { checked: number; linked: number; skipped: number; cursor: string | null };

export type SetPublicLinkDeps = {
  /** The skill's public version, as adding it to a Set now pins it; null when it has none or it can't be read now. */
  resolveRelease: (skill: SyncedPublicSource) => Promise<PreparedPublicRelease | null>;
  /** The owners' saved-skill keys of these synced skills (savedKeysForSetItems); injectable for tests. */
  savedKeys?: (pool: Pool, ownerUserId: string, syncedSkillIds: string[]) => Promise<Map<string, string>>;
  /** Where the last run stopped (item id), so every item gets checked in turn. */
  cursor: string | null;
};

/** Items read per run; the next run carries on after the last one, then starts over. */
const BATCH = 200;
/** Most public versions looked up per run (each costs a few GitHub requests). */
const MAX_LOOKUPS = 20;

export async function linkSyncedSetItemsToPublic(pool: Pool, deps: SetPublicLinkDeps): Promise<SetPublicLinkResult> {
  const found = await pool.query<Candidate>(
    `
      SELECT item.id AS "itemId", item.group_id AS "groupId", item.synced_skill_id AS "syncedSkillId",
        synced.user_id AS "syncedOwnerId", item.metadata_only_reason AS reason,
        synced.github_url AS "githubUrl", synced.git_relative_path AS "gitRelativePath"
      FROM skill_group_items item
      JOIN synced_skills synced ON synced.id = item.synced_skill_id
      -- A frozen Set keeps what it has (checked again when switching, with the Set locked).
      JOIN skill_groups g ON g.id = item.group_id AND g.update_policy <> 'frozen'
      WHERE item.kind = 'synced' AND item.source_id IS NULL AND item.metadata_only_reason = ANY($3::text[])
        AND synced.github_url IS NOT NULL
        AND ($1::uuid IS NULL OR item.id > $1::uuid)
      ORDER BY item.id
      LIMIT $2
    `,
    [deps.cursor, BATCH, [...PUBLIC_FALLBACK_REASONS]],
  );
  const rows = found.rows;
  // A full batch: carry on after it next time; a short one: the end was reached, start over.
  const result: SetPublicLinkResult = { checked: rows.length, linked: 0, skipped: 0, cursor: rows.length === BATCH ? rows[rows.length - 1].itemId : null };
  const withSource = rows.filter((row) => syncedSkillGithubUrl(row));
  if (!withSource.length) return result;
  const synced = await syncedCopies(pool, withSource, deps.savedKeys ?? savedKeysForSetItems);
  let lookups = 0;
  for (const [index, row] of withSource.entries()) {
    if (synced.has(row.syncedSkillId)) continue;
    if (lookups >= MAX_LOOKUPS) {
      // Stopped early: the next run carries on from the last item handled, not the end of the batch.
      result.cursor = index > 0 ? withSource[index - 1].itemId : deps.cursor;
      break;
    }
    lookups += 1;
    try {
      const release = await deps.resolveRelease(row);
      if (release && await switchToPublic(pool, row, release)) result.linked += 1;
      else result.skipped += 1;
    } catch {
      // One item that can't switch never stops the rest.
      result.skipped += 1;
    }
  }
  return result;
}

/** The synced skills (of these items) whose owner has a saved copy now: the owner shares that one instead. */
async function syncedCopies(pool: Pool, rows: Candidate[],
  savedKeys: NonNullable<SetPublicLinkDeps["savedKeys"]>): Promise<Set<string>> {
  const owners = new Map<string, string[]>();
  for (const row of rows) owners.set(row.syncedOwnerId, [...owners.get(row.syncedOwnerId) ?? [], row.syncedSkillId]);
  const synced = new Set<string>();
  for (const [ownerUserId, ids] of owners) {
    let keys: Map<string, string>;
    try {
      keys = await savedKeys(pool, ownerUserId, ids);
    } catch {
      // Its keys can't be worked out now: its items wait for the next run rather than skip the owner's copy.
      for (const id of ids) synced.add(id);
      continue;
    }
    if (!keys.size) continue;
    const saved = new Set((await pool.query<{ key: string }>(
      "SELECT skill_key AS key FROM cloud_saved_skills WHERE user_id = $1 AND skill_key = ANY($2::text[])",
      [ownerUserId, [...new Set(keys.values())]],
    )).rows.map((row) => row.key));
    for (const [id, key] of keys) if (saved.has(key)) synced.add(id);
  }
  return synced;
}

/**
 * Puts the public version into one view-only item, unless the Set is frozen, already holds that skill, or the item
 * changed since it was read. It stays the owner's skill from their Mac (kind synced); one the library has names it,
 * as the Set's manifest checks it by.
 */
async function switchToPublic(pool: Pool, row: Candidate, release: PreparedPublicRelease): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockGroupForMutation(client, row.groupId);
    const frozen = await client.query("SELECT 1 FROM skill_groups WHERE id = $1 AND update_policy = 'frozen'", [row.groupId]);
    if (frozen.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    const sourceId = await upsertPublicSkillSource(client, release.source);
    const catalogSkillId = release.source.kind === "catalog" ? release.source.catalogSkillId : null;
    const duplicate = await client.query(
      `SELECT 1 FROM skill_group_items WHERE group_id = $1 AND id <> $2
       AND (source_id = $3 OR (kind = 'catalog' AND catalog_skill_id = $4)) LIMIT 1`,
      [row.groupId, row.itemId, sourceId, catalogSkillId],
    );
    if (duplicate.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    const releaseId = await appendSkillRelease(client, { sourceId, ...release.coordinates, createdBy: release.createdBy });
    const moved = await client.query(
      `
        UPDATE skill_group_items
        SET source_id = $3, release_id = $4, metadata_only_reason = NULL, catalog_skill_id = COALESCE($5, catalog_skill_id)
        WHERE id = $1 AND group_id = $2 AND kind = 'synced' AND source_id IS NULL AND metadata_only_reason = $6
      `,
      [row.itemId, row.groupId, sourceId, releaseId, catalogSkillId, row.reason],
    );
    if (!moved.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    await incrementGroupRevision(client, row.groupId);
    // In the Set's history: a library skill reads as switched to the library's version, a GitHub one as updated.
    await recordSetUpdate(client, {
      groupId: row.groupId, itemId: row.itemId, fromReleaseId: null, toReleaseId: releaseId, approvedBy: null,
      linked: release.source.kind === "catalog",
    });
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
