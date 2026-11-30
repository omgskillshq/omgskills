import type { Pool, PoolClient } from "pg";
import { scanSummarySql } from "./cloud-save.js";
import { updateCloudGroupItemWithClient } from "./group-items.js";
import { newerLibraryReleaseSql, updateLibraryGroupItemWithClient } from "./set-library-updates.js";
import { takesSourceUpdatesSql } from "./set-contributors.js";

/*
 * How a Set takes new versions of its skills (the owner's saved skills and library skills):
 * - auto ("Automatic", what new Sets get): newer versions go in on their own: library skills as soon as the library has them, the owner's saved
 *   skills once the background scan of that version came back clean. A version the scan flagged, or couldn't fully
 *   read, waits for the owner, as in review.
 * - review ("Ask me first"; Favorites always, and the column's default): the owner sees each newer version and decides.
 * - frozen ("Keep current versions"): the Set stays at the versions it has; no updates are offered.
 * Members' Macs follow whatever the Set holds, so this decides what reaches them.
 */

/** SQL for the background scan's verdict ('clean', 'flagged', 'incomplete') on a version's files; NULL before any. */
export function scanStatusSql(treeSha: string) {
  return `((${scanSummarySql(treeSha)})->>'status')`;
}

/**
 * SQL condition: the owner is shown a pending update under the Set's policy. `policy` is the Set's update_policy
 * column; `savedScanStatus` is the scan verdict of the newer saved version (library skills pass null). Under auto,
 * only what auto won't put in by itself shows: a saved version the scan flagged, or one it couldn't fully read (too
 * big, or it kept failing), which isn't scanned again. Not scanned yet stays hidden: it goes in once it's clean.
 */
export function shownUpdateSql(policy: string, savedScanStatus: string | null) {
  return savedScanStatus === null
    ? `(${policy} = 'review')`
    : `(${policy} = 'review' OR (${policy} = 'auto' AND ${savedScanStatus} IN ('flagged', 'incomplete')))`;
}

/** Refuses moving a skill to a newer version in a frozen Set. Call it after the move, while the Set is locked. */
export async function assertSetTakesUpdates(client: Pick<PoolClient, "query">, groupId: string) {
  const found = await client.query<{ policy: string }>("SELECT update_policy AS policy FROM skill_groups WHERE id = $1", [groupId]);
  if (found.rows[0]?.policy === "frozen") {
    throw new Response("This Set is frozen at its current versions. Change its updates setting to update it.", { status: 409 });
  }
}

type AutoUpdate = { groupId: string; itemId: string; kind: "cloud" | "catalog"; releaseId: string };

export type AutoUpdateResult = { found: number; updated: number; skipped: number; failed: number };

/** Most updates applied per run; the rest go in next run. */
const MAX_PER_RUN = 100;

/**
 * Puts newer versions into auto Sets: the Set's library skills the library has a newer version of, and the owner's
 * saved skills whose newest version is shareable and scanned clean. Each item moves on its own, exactly as the
 * owner's "Update in Set" would; one that changed meanwhile is left for the next run.
 */
export async function applyAutoUpdates(pool: Pool, options: { groupId?: string } = {}): Promise<AutoUpdateResult> {
  const found = await pool.query<AutoUpdate>(
    `
      SELECT * FROM (
        SELECT item.group_id AS "groupId", item.id AS "itemId", src.kind,
          CASE
            WHEN src.kind = 'catalog' AND item.release_id IS NOT NULL
              THEN ${newerLibraryReleaseSql("item.source_id", "item.release_id")}
            -- The owner's own saved skill, or one a contributor added while they still are (not one copied from another
            -- person's Set), same rule as its update flag.
            WHEN src.kind = 'cloud' AND ${takesSourceUpdatesSql("src", "item", "g")} AND item.metadata_only_reason IS NULL
              AND saved.current_release_id IS DISTINCT FROM item.release_id
              AND NOT COALESCE('confirmed_secret' = ANY(newest_cloud.labels), false)
              AND ${scanStatusSql("newest_saved.tree_sha")} = 'clean'
            THEN saved.current_release_id
          END AS "releaseId"
        FROM skill_groups g
        JOIN skill_group_items item ON item.group_id = g.id
        JOIN skill_sources src ON src.id = item.source_id AND src.kind IN ('cloud', 'catalog')
        LEFT JOIN cloud_saved_skills saved ON saved.source_id = item.source_id AND src.kind = 'cloud'
        LEFT JOIN cloud_releases newest_cloud ON newest_cloud.release_id = saved.current_release_id
        LEFT JOIN skill_releases newest_saved ON newest_saved.id = saved.current_release_id
        WHERE g.update_policy = 'auto' AND g.disabled_at IS NULL AND NOT g.is_favorites
          AND ($1::uuid IS NULL OR g.id = $1::uuid)
      ) due
      WHERE due."releaseId" IS NOT NULL
      ORDER BY due."groupId", due."itemId"
      LIMIT $2
    `,
    [options.groupId ?? null, MAX_PER_RUN],
  );
  const result: AutoUpdateResult = { found: found.rows.length, updated: 0, skipped: 0, failed: 0 };
  for (const due of found.rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const moved = due.kind === "catalog"
        ? await updateLibraryGroupItemWithClient(client, due.groupId, due.itemId, { reviewedReleaseId: due.releaseId, approvedBy: null })
        : await updateCloudGroupItemWithClient(client, due.groupId, due.itemId, { reviewedReleaseId: due.releaseId, approvedBy: null });
      // The owner may have changed the setting since this run looked. Read now, with the Set locked by the move, so a
      // change made meanwhile is seen (locking the Set first would reverse the owner's update order).
      const still = await client.query("SELECT 1 FROM skill_groups WHERE id = $1 AND update_policy = 'auto' AND disabled_at IS NULL", [due.groupId]);
      if (!still.rowCount) {
        await client.query("ROLLBACK");
        result.skipped += 1;
        continue;
      }
      await client.query("COMMIT");
      if (moved.updated) result.updated += 1;
      else result.skipped += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      // A newer version came in, or the skill left the Set, since this run looked: the next run sees it as it is now.
      if (error instanceof Response) result.skipped += 1;
      else {
        result.failed += 1;
        console.error("Set auto update failed", { groupId: due.groupId, itemId: due.itemId, error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      client.release();
    }
  }
  return result;
}
