import type { Pool } from "pg";
import { cloudBlobKey, CloudStoreError, type CloudObjectStore } from "./cloud-store.js";
import { skillMdHeader } from "./github-skill-import.js";
import { withTimeout } from "./http.js";

/*
 * A saved skill's description comes from its SKILL.md, read the way the Mac reads it. A Mac's save sends only
 * files, so the server reads it from the stored SKILL.md: after each save, and hourly for saves made before this.
 * "" means checked with nothing to show (no readable description), so it isn't read again.
 */

const MAX_DESCRIPTION = 2000;
/** Saved skills filled in per hourly run. */
const BACKFILL_BATCH = 200;

type Db = Pick<Pool, "query">;
type Store = Pick<CloudObjectStore, "get">;

export function savedSkillMdDescription(markdown: string): string {
  try { return skillMdHeader(markdown).description.slice(0, MAX_DESCRIPTION); } catch { return ""; }
}

type Row = { sourceId: string; userId: string; releaseId: string; blobSha: string | null; storageKey: string | null };

const ROW_SQL = `
  SELECT saved.source_id AS "sourceId", saved.user_id AS "userId", saved.current_release_id AS "releaseId",
    file.blob_sha AS "blobSha", blob.storage_key AS "storageKey"
  FROM cloud_saved_skills saved
  LEFT JOIN cloud_release_files file ON file.release_id = saved.current_release_id AND file.path = 'SKILL.md'
  LEFT JOIN cloud_blobs blob ON blob.user_id = saved.user_id AND blob.blob_sha = file.blob_sha`;

/** Reads and stores one saved skill's description, unless a newer version was saved meanwhile. */
async function fill(db: Db, store: Store, row: Row): Promise<void> {
  let description = "";
  if (row.blobSha) {
    try {
      description = savedSkillMdDescription(new TextDecoder().decode(await store.get(row.storageKey ?? cloudBlobKey(row.userId, row.blobSha))));
    } catch (error) {
      // A file that's gone stays gone: nothing to show. Storage being down is tried again later.
      if (!(error instanceof CloudStoreError && error.code === "not_found")) throw error;
    }
  }
  await db.query(
    `UPDATE cloud_saved_skills SET skill_description = $3 WHERE source_id = $1 AND current_release_id = $2`,
    [row.sourceId, row.releaseId, description]
  );
}

/** After a Mac's save: the description of the version now saved. Kept short so a slow store never holds up the
 * save's answer; anything not done in time is left for the hourly run. */
export async function fillSavedSkillDescription(db: Db, store: () => Store, input: { userId: string; skillKey: string },
  timeoutMs = 1_500): Promise<void> {
  try {
    await withTimeout((async () => {
      const row = (await db.query<Row>(`${ROW_SQL} WHERE saved.user_id = $1 AND saved.skill_key = $2 AND saved.skill_description IS NULL`,
        [input.userId, input.skillKey])).rows[0];
      if (row) await fill(db, store(), row);
    })(), timeoutMs);
  } catch (error) {
    console.error("saved skill description failed", error instanceof Error ? error.message : error);
  }
}

/** Hourly: saved skills with no description read yet. If storage can't be read, the run stops and the next one goes on. */
export async function backfillSavedSkillDescriptions(db: Db, store: Store, options: { deadline: number; batch?: number }) {
  const rows = (await db.query<Row>(`${ROW_SQL} WHERE saved.skill_description IS NULL ORDER BY saved.source_id LIMIT $1`,
    [options.batch ?? BACKFILL_BATCH])).rows;
  let filled = 0;
  for (const row of rows) {
    const left = options.deadline - Date.now();
    if (left <= 0) break;
    // A slow read stops the run at the deadline too, so the storage sweep after it gets its time.
    await withTimeout(fill(db, store, row), left);
    filled++;
  }
  return { checked: rows.length, filled };
}
