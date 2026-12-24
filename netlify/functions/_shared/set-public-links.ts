import type { Pool, PoolClient } from "pg";
import { setHoldsPublicSource } from "./group-items.js";
import { appendSkillRelease, incrementGroupRevision, lockGroupForMutation, upsertPublicSkillSource } from "./group-storage.js";
import { lockCloudKey } from "./cloud-save.js";
import { recordSetUpdate } from "./set-history.js";
import { savedKeysForSetItems } from "./set-item-view-only.js";
import {
  CLOUD_TOO_LARGE,
  cloudSkipReasonOf,
  hasSavedCloudCopy,
  isLastingSkip,
  syncedSkillGithubUrl,
  type SyncedPublicRelease,
  type SyncedPublicSource,
} from "./synced-group-publication.js";

/*
 * A skill added to a Set from the owner's Mac that can't sync (too large, files outside its folder, unreadable) and
 * that the library didn't recognize was left view-only ("Can't install"), though its Mac's git remote says where it
 * lives publicly. Adding one now takes its public version (see publicationForSyncedSkill); this puts the same public
 * version into the items added before, so people can install them. Only in Sets that take updates automatically (an
 * owner who reviews updates never approved this content), only while the owner's copy can't sync for a lasting
 * reason (a skill waiting to sync is the owner's to share), and only when the public SKILL.md is the same skill.
 * Run daily by catalog-index-background, a slice of the items at a time.
 */

/** The view-only reasons a public version replaces: not recognized as a library skill, only on the Mac, too large. */
export const PUBLIC_FALLBACK_REASONS = ["synced_ambiguous", "synced_unresolved", "synced_local_only", CLOUD_TOO_LARGE] as const;

type Candidate = SyncedPublicSource & {
  itemId: string; groupId: string; syncedSkillId: string; syncedOwnerId: string; reason: string; deviceId: string | null;
};

export type SetPublicLinkResult = {
  checked: number; linked: number; skipped: number; cursor: string | null;
  /** Items not to look up again before the time given (ISO), by item id: carried to the next run. */
  later: Record<string, string>;
};

export type SetPublicLinkDeps = {
  /** The skill's public version, as adding it to a Set now pins it; null when it has none or it can't be read now. */
  resolveRelease: (skill: SyncedPublicSource) => Promise<SyncedPublicRelease | null>;
  /** The owners' saved-skill keys of these synced skills (savedKeysForSetItems); injectable for tests. */
  savedKeys?: (pool: Pool, ownerUserId: string, syncedSkillIds: string[]) => Promise<Map<string, string>>;
  /** Where the last run stopped (item id), so every item gets checked in turn. */
  cursor: string | null;
  /** The last run's `later`. */
  later?: Record<string, string>;
  /** True once the run is out of time: checked before each lookup, so a slow batch stops where it is. */
  shouldStop?: () => boolean;
  now?: () => number;
};

/** Items read per run; the next run carries on after the last one, then starts over. */
const BATCH = 200;
/** Most public versions looked up per run (each costs a few GitHub requests). */
const MAX_LOOKUPS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A Set that already holds the public skill rarely stops holding it: looked at again after a month. */
const DUPLICATE_WAIT_MS = 30 * DAY_MS;
/** No public version found (none, another skill there, or GitHub unavailable): looked up again by the next daily run (a full day would just miss it). */
const NOT_FOUND_WAIT_MS = 20 * 60 * 60 * 1000;
/** Most items remembered; the soonest due are dropped first. */
const MAX_LATER = 5_000;

/**
 * Whether the owner's copy can't sync for a lasting reason (by its own Mac's report) and none is saved: only then does
 * the public version go in.
 */
async function ownersCopyWontSync(client: Pick<PoolClient, "query">, row: Candidate, skillKey: string) {
  if (await hasSavedCloudCopy(client, row.syncedOwnerId, skillKey)) return false;
  return isLastingSkip(await cloudSkipReasonOf(client, row.syncedOwnerId, skillKey, row.deviceId));
}

/** View-only reasons under which the item was hidden from public viewers, its note included. */
const HIDDEN_REASONS: readonly string[] = ["synced_local_only", CLOUD_TOO_LARGE];

export async function linkSyncedSetItemsToPublic(pool: Pool, deps: SetPublicLinkDeps): Promise<SetPublicLinkResult> {
  const now = (deps.now ?? Date.now)();
  const later: Record<string, string> = Object.fromEntries(Object.entries(deps.later ?? {})
    .filter(([, until]) => Date.parse(until) > now));
  const found = await pool.query<Candidate>(
    `
      SELECT item.id AS "itemId", item.group_id AS "groupId", item.synced_skill_id AS "syncedSkillId",
        synced.user_id AS "syncedOwnerId", item.metadata_only_reason AS reason,
        synced.github_url AS "githubUrl", synced.git_relative_path AS "gitRelativePath",
        synced.name, synced.skill_md_sha AS "skillMdSha", synced.device_id AS "deviceId"
      FROM skill_group_items item
      JOIN synced_skills synced ON synced.id = item.synced_skill_id AND synced.is_current = true
      -- Only Sets that take updates automatically (checked again when switching, with the Set locked), and only the
      -- Set owner's own skills: a copied Set's item from someone else's Mac is left alone.
      JOIN skill_groups g ON g.id = item.group_id AND g.update_policy = 'auto' AND g.owner_user_id = synced.user_id
      WHERE item.kind = 'synced' AND item.source_id IS NULL AND item.metadata_only_reason = ANY($3::text[])
        AND synced.github_url IS NOT NULL AND synced.git_relative_path IS NOT NULL
        AND ($1::uuid IS NULL OR item.id > $1::uuid)
      ORDER BY item.id
      LIMIT $2
    `,
    [deps.cursor, BATCH, [...PUBLIC_FALLBACK_REASONS]],
  );
  const rows = found.rows;
  // A full batch: carry on after it next time; a short one: the end was reached, start over.
  const result: SetPublicLinkResult = {
    checked: rows.length, linked: 0, skipped: 0, cursor: rows.length === BATCH ? rows[rows.length - 1].itemId : null, later,
  };
  const due = rows.filter((row) => syncedSkillGithubUrl(row) && !later[row.itemId]);
  const keys = await ownerKeys(pool, due, deps.savedKeys ?? savedKeysForSetItems);
  let lookups = 0;
  for (const [index, row] of due.entries()) {
    const key = keys.get(row.syncedSkillId);
    if (!key || !await ownersCopyWontSync(pool, row, key)) continue;
    if (lookups >= MAX_LOOKUPS || deps.shouldStop?.()) {
      // Stopped early: the next run carries on from the last item handled, not the end of the batch.
      result.cursor = index > 0 ? due[index - 1].itemId : deps.cursor;
      break;
    }
    lookups += 1;
    try {
      const release = await deps.resolveRelease(row);
      const outcome = release ? await switchToPublic(pool, row, key, release) : "not_found";
      if (outcome === "linked") result.linked += 1;
      else result.skipped += 1;
      if (outcome === "duplicate") later[row.itemId] = new Date(now + DUPLICATE_WAIT_MS).toISOString();
      if (outcome === "not_found") later[row.itemId] = new Date(now + NOT_FOUND_WAIT_MS).toISOString();
    } catch {
      // One item that can't switch never stops the rest; it's tried again next time round.
      result.skipped += 1;
    }
  }
  const kept = Object.entries(later).sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_LATER);
  result.later = Object.fromEntries(kept);
  return result;
}

/** The owners' saved-skill keys of these items' synced skills; an owner whose keys can't be worked out now waits. */
async function ownerKeys(pool: Pool, rows: Candidate[],
  savedKeys: NonNullable<SetPublicLinkDeps["savedKeys"]>): Promise<Map<string, string>> {
  const owners = new Map<string, string[]>();
  for (const row of rows) owners.set(row.syncedOwnerId, [...owners.get(row.syncedOwnerId) ?? [], row.syncedSkillId]);
  const keys = new Map<string, string>();
  for (const [ownerUserId, ids] of owners) {
    try {
      for (const [id, key] of await savedKeys(pool, ownerUserId, ids)) keys.set(id, key);
    } catch {
      // Without its key, its saved copy and skip reason can't be checked: its items wait for the next run.
    }
  }
  return keys;
}

/**
 * Puts the public version into one view-only item, with the Set locked: unless the Set no longer updates
 * automatically, the owner's copy was saved (or can sync again) meanwhile, the Set already holds that public skill,
 * or the item changed since it was read. It stays the owner's skill from their Mac (kind synced); one the library has
 * names it, as the Set's manifest checks it by. It shows the public SKILL.md's description; a note written while the
 * public couldn't see the item is cleared.
 */
async function switchToPublic(pool: Pool, row: Candidate, skillKey: string, release: SyncedPublicRelease)
  : Promise<"linked" | "duplicate" | "skipped"> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // As a save takes it: a first save of this key waits, or is seen below. Before any row lock, as saves do.
    await lockCloudKey(client, row.syncedOwnerId, skillKey);
    await lockGroupForMutation(client, row.groupId);
    const automatic = await client.query("SELECT 1 FROM skill_groups WHERE id = $1 AND update_policy = 'auto'", [row.groupId]);
    if (!automatic.rowCount || !await ownersCopyWontSync(client, row, skillKey)) {
      await client.query("ROLLBACK");
      return "skipped";
    }
    if (await setHoldsPublicSource(client, row.groupId, release.source, row.itemId)) {
      await client.query("ROLLBACK");
      return "duplicate";
    }
    const sourceId = await upsertPublicSkillSource(client, release.source);
    const releaseId = await appendSkillRelease(client, { sourceId, ...release.coordinates, createdBy: release.createdBy });
    const catalogSkillId = release.source.kind === "catalog" ? release.source.catalogSkillId : null;
    const moved = await client.query(
      `
        UPDATE skill_group_items
        SET source_id = $3, release_id = $4, metadata_only_reason = NULL, catalog_skill_id = COALESCE($5, catalog_skill_id),
          description = $7, note = CASE WHEN $8 THEN NULL ELSE note END
        WHERE id = $1 AND group_id = $2 AND kind = 'synced' AND source_id IS NULL AND metadata_only_reason = $6
      `,
      [row.itemId, row.groupId, sourceId, releaseId, catalogSkillId, row.reason, release.description ?? null,
        HIDDEN_REASONS.includes(row.reason)],
    );
    if (!moved.rowCount) {
      await client.query("ROLLBACK");
      return "skipped";
    }
    await incrementGroupRevision(client, row.groupId);
    // In the Set's history: the library's version, or its public GitHub folder.
    await recordSetUpdate(client, {
      groupId: row.groupId, itemId: row.itemId, fromReleaseId: null, toReleaseId: releaseId, approvedBy: null,
      linked: release.source.kind === "catalog" ? true : "public",
    });
    await client.query("COMMIT");
    return "linked";
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
