// A Set owner's review of a newer saved version before it goes into the Set: what changed, and what its scan found.
import { scanSummarySql, type CloudScanSummary } from "./cloud-save.js";
import { cloudBlobKey, type CloudObjectStore } from "./cloud-store.js";

type Queryable = { query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }> };

/** One line of a SKILL.md comparison; a "gap" stands for unchanged lines left out between changes. */
export type DiffLine =
  | { kind: "same" | "added" | "removed"; text: string }
  | { kind: "gap"; count: number };

export type FileChange = { path: string; change: "added" | "changed" | "removed" };

export type SetItemUpdate = {
  itemId: string;
  name: string;
  /** The version the Set has now. */
  current: { releaseId: string; savedAt: string };
  /** The owner's newest saved version, which the Set would move to. */
  newest: {
    releaseId: string; savedAt: string;
    /** Its background scan; null before the first one. */
    scan: CloudScanSummary | null;
    /** False when the owner confirmed it holds a key or password, so it can't be shared. */
    shareable: boolean;
  };
  files: FileChange[];
  /**
   * SKILL.md line by line, when it changed. `tooLong`: too big to compare here; `unreadable`: it couldn't be read as
   * text right now. Either way it did change.
   */
  skillMd: { lines: DiffLine[]; tooLong: boolean; unreadable?: boolean } | null;
};

const MAX_DIFF_LINES = 2_000;
const MAX_SKILL_MD_BYTES = 200_000;

/** Lines that differ, with `context` unchanged lines around each change; longer unchanged runs become a gap. */
export function lineDiff(before: string, after: string, context = 3): DiffLine[] {
  // An empty file has no lines (not one empty line), so a new file shows only what was added.
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  // Longest common subsequence, from the end, so the walk below goes forward.
  const lengths: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const all: { kind: "same" | "added" | "removed"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { all.push({ kind: "same", text: a[i] }); i++; j++; }
    // A replaced line reads as the old one, then the new one.
    else if (i < a.length && (j >= b.length || lengths[i + 1][j] >= lengths[i][j + 1])) { all.push({ kind: "removed", text: a[i] }); i++; }
    else { all.push({ kind: "added", text: b[j] }); j++; }
  }
  const near = all.map(() => false);
  all.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, index - context); k <= Math.min(all.length - 1, index + context); k++) near[k] = true;
  });
  const out: DiffLine[] = [];
  for (let index = 0; index < all.length; index++) {
    if (near[index]) { out.push(all[index]); continue; }
    let end = index;
    while (end < all.length && !near[end]) end++;
    out.push({ kind: "gap", count: end - index });
    index = end - 1;
  }
  return out;
}

/** Which files were added, changed or removed between two versions, by path, in path order. */
export function fileChanges(before: { path: string; blobSha: string }[], after: { path: string; blobSha: string }[]): FileChange[] {
  const old = new Map(before.map(file => [file.path, file.blobSha]));
  const now = new Map(after.map(file => [file.path, file.blobSha]));
  const paths = [...new Set([...old.keys(), ...now.keys()])].sort();
  return paths.flatMap((path): FileChange[] => {
    if (!old.has(path)) return [{ path, change: "added" }];
    if (!now.has(path)) return [{ path, change: "removed" }];
    return old.get(path) === now.get(path) ? [] : [{ path, change: "changed" }];
  });
}

type ItemRow = {
  name: string; ownerUserId: string; currentReleaseId: string; newestReleaseId: string;
  currentSavedAt: string; newestSavedAt: string; newestScan: CloudScanSummary | null; newestSecret: boolean;
};
type FileRow = { releaseId: string; path: string; blobSha: string; byteSize: string | number; storageKey: string | null };

const savedAt = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * The owner's review of a Set item's newer saved version, or null when the item isn't the owner's own saved skill
 * or the Set already has the newest version. The caller has checked that the user may manage the Set.
 */
export async function readSetItemUpdate(
  db: Queryable,
  store: Pick<CloudObjectStore, "get">,
  input: { groupId: string; itemId: string; ownerUserId: string }
): Promise<SetItemUpdate | null> {
  const found = await db.query<ItemRow>(
    `
      SELECT COALESCE(saved.skill_name, item.name, saved.skill_key) AS name, source.owner_user_id AS "ownerUserId",
        item.release_id AS "currentReleaseId", saved.current_release_id AS "newestReleaseId",
        ${savedAt("current_release.created_at")} AS "currentSavedAt", ${savedAt("newest_release.created_at")} AS "newestSavedAt",
        ${scanSummarySql("newest_release.tree_sha")} AS "newestScan",
        COALESCE('confirmed_secret' = ANY(newest_cloud.labels), false) AS "newestSecret"
      FROM skill_group_items item
      JOIN skill_groups g ON g.id = item.group_id
      JOIN skill_sources source ON source.id = item.source_id AND source.kind = 'cloud' AND source.owner_user_id = g.owner_user_id
      JOIN cloud_saved_skills saved ON saved.source_id = item.source_id AND saved.user_id = $3
      JOIN skill_releases current_release ON current_release.id = item.release_id
      JOIN skill_releases newest_release ON newest_release.id = saved.current_release_id
      JOIN cloud_releases newest_cloud ON newest_cloud.release_id = saved.current_release_id
      WHERE item.id = $1 AND item.group_id = $2 AND g.owner_user_id = $3 AND item.metadata_only_reason IS NULL
    `,
    [input.itemId, input.groupId, input.ownerUserId]
  );
  const row = found.rows[0];
  if (!row || row.currentReleaseId === row.newestReleaseId) return null;
  const files = await db.query<FileRow>(
    `
      SELECT file.release_id AS "releaseId", file.path, file.blob_sha AS "blobSha", file.byte_size AS "byteSize",
        blob.storage_key AS "storageKey"
      FROM cloud_release_files file
      LEFT JOIN cloud_blobs blob ON blob.user_id = $3 AND blob.blob_sha = file.blob_sha
      WHERE file.release_id IN ($1, $2)
      ORDER BY file.path COLLATE "C"
    `,
    [row.currentReleaseId, row.newestReleaseId, input.ownerUserId]
  );
  const before = files.rows.filter(file => file.releaseId === row.currentReleaseId);
  const after = files.rows.filter(file => file.releaseId === row.newestReleaseId);
  const changes = fileChanges(before, after);
  return {
    itemId: input.itemId,
    name: row.name,
    current: { releaseId: row.currentReleaseId, savedAt: row.currentSavedAt },
    newest: { releaseId: row.newestReleaseId, savedAt: row.newestSavedAt, scan: row.newestScan ?? null, shareable: !row.newestSecret },
    files: changes,
    skillMd: changes.some(change => change.path === "SKILL.md")
      ? await skillMdDiff(store, input.ownerUserId, before, after) : null,
  };
}

type Text = { text: string } | { problem: "tooLong" | "unreadable" };

async function readText(store: Pick<CloudObjectStore, "get">, userId: string, file: FileRow | undefined): Promise<Text> {
  if (!file) return { text: "" };
  if (Number(file.byteSize) > MAX_SKILL_MD_BYTES) return { problem: "tooLong" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await store.get(file.storageKey ?? cloudBlobKey(userId, file.blobSha)));
    return text.split("\n").length > MAX_DIFF_LINES ? { problem: "tooLong" } : { text: text.replace(/\r\n/g, "\n") };
  } catch {
    return { problem: "unreadable" };
  }
}

async function skillMdDiff(store: Pick<CloudObjectStore, "get">, userId: string, before: FileRow[], after: FileRow[]) {
  const [old, now] = await Promise.all([
    readText(store, userId, before.find(file => file.path === "SKILL.md")),
    readText(store, userId, after.find(file => file.path === "SKILL.md")),
  ]);
  if ("problem" in old || "problem" in now) {
    const unreadable = ("problem" in old && old.problem === "unreadable") || ("problem" in now && now.problem === "unreadable");
    return unreadable ? { lines: [], tooLong: false, unreadable: true } : { lines: [], tooLong: true };
  }
  return { lines: lineDiff(old.text, now.text), tooLong: false };
}
