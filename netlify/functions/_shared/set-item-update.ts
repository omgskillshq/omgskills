// A Set owner's review of a newer saved version before it goes into the Set: what changed, and what its scan found.
import { takesSourceUpdatesSql } from "./set-contributors.js";
import { scanSummarySql, type CloudScanSummary } from "./cloud-save.js";
import { cloudBlobKey, type CloudObjectStore } from "./cloud-store.js";
import { newerLibraryReleaseSql } from "./set-library-updates.js";

type Queryable = { query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }> };

/** One line of a SKILL.md comparison; a "gap" stands for unchanged lines left out between changes. */
export type DiffLine =
  | { kind: "same" | "added" | "removed"; text: string }
  | { kind: "gap"; count: number };

export type FileChange = { path: string; change: "added" | "changed" | "removed" };

export type SetItemUpdate = {
  itemId: string;
  name: string;
  /** Where the newer version comes from: the owner's own saves, or the library (its GitHub folder). */
  source: "saved" | "library";
  /** The version the Set has now. */
  current: { releaseId: string; savedAt: string };
  /** The newest version, which the Set would move to: saved by the owner, or first seen in the library. */
  newest: {
    releaseId: string; savedAt: string;
    /** Its background scan; null before the first one. */
    scan: CloudScanSummary | null;
    /** False when the skill's owner confirmed it holds a key or password, so it can't be shared. */
    shareable: boolean;
  };
  /** A contributor's skill, not the Set owner's own. */
  byContributor?: boolean;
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
 * The owner's review of a Set item's newer saved version, or null when the item isn't the owner's own saved skill (or
 * one a contributor added while they still are) or the Set already has the newest version. The caller has checked that the user may manage the Set.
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
      -- The owner's own saved skill, or one a contributor added while they still are.
      JOIN skill_sources source ON source.id = item.source_id AND source.kind = 'cloud' AND ${takesSourceUpdatesSql("source", "item", "g")}
      JOIN cloud_saved_skills saved ON saved.source_id = item.source_id AND saved.user_id = source.owner_user_id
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
    [row.currentReleaseId, row.newestReleaseId, row.ownerUserId]
  );
  const before = files.rows.filter(file => file.releaseId === row.currentReleaseId);
  const after = files.rows.filter(file => file.releaseId === row.newestReleaseId);
  // A version with a key or password its owner confirmed is never shared, so what's in it isn't shown either (the
  // Set's owner may not be the skill's owner: a contributor's skill).
  const changes = row.newestSecret ? [] : fileChanges(before, after);
  return {
    itemId: input.itemId,
    name: row.name,
    source: "saved",
    current: { releaseId: row.currentReleaseId, savedAt: row.currentSavedAt },
    newest: { releaseId: row.newestReleaseId, savedAt: row.newestSavedAt, scan: row.newestScan ?? null, shareable: !row.newestSecret },
    files: changes,
    skillMd: changes.some(change => change.path === "SKILL.md")
      ? await skillMdDiff(store, row.ownerUserId, before, after) : null,
    // A contributor's skill: the Set's owner didn't save (or confirm anything in) it.
    ...(row.ownerUserId !== input.ownerUserId ? { byContributor: true } : {}),
  };
}

type Text = { text: string } | { problem: "tooLong" | "unreadable" };

async function readText(store: Pick<CloudObjectStore, "get">, userId: string, file: FileRow | undefined): Promise<Text> {
  if (!file) return { text: "" };
  if (Number(file.byteSize) > MAX_SKILL_MD_BYTES) return { problem: "tooLong" };
  try {
    return decodeText(await store.get(file.storageKey ?? cloudBlobKey(userId, file.blobSha)));
  } catch {
    return { problem: "unreadable" };
  }
}

/** UTF-8 text with plain line ends; throws when it isn't text. */
function decodeText(bytes: Uint8Array): Text {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return text.split("\n").length > MAX_DIFF_LINES ? { problem: "tooLong" } : { text: text.replace(/\r\n/g, "\n") };
}

async function skillMdDiff(store: Pick<CloudObjectStore, "get">, userId: string, before: FileRow[], after: FileRow[]) {
  const [old, now] = await Promise.all([
    readText(store, userId, before.find(file => file.path === "SKILL.md")),
    readText(store, userId, after.find(file => file.path === "SKILL.md")),
  ]);
  return compareTexts(old, now);
}

function compareTexts(old: Text, now: Text): NonNullable<SetItemUpdate["skillMd"]> {
  if ("problem" in old || "problem" in now) {
    const unreadable = ("problem" in old && old.problem === "unreadable") || ("problem" in now && now.problem === "unreadable");
    return unreadable ? { lines: [], tooLong: false, unreadable: true } : { lines: [], tooLong: true };
  }
  return { lines: lineDiff(old.text, now.text), tooLong: false };
}

/** Reads a library skill's files on GitHub, by version. */
export type LibraryFileReader = {
  /** "owner/repo" for the library skill, or null when the library no longer lists it. */
  repoSlug(catalogSkillId: string): Promise<string | null>;
  tree(repoSlug: string, treeSha: string): Promise<{ path: string; blobSha: string }[]>;
  /** The file's bytes, or null when it's bigger than `maxBytes`. */
  blob(repoSlug: string, blobSha: string, maxBytes: number): Promise<Uint8Array | null>;
};

type LibraryRow = {
  name: string; catalogSkillId: string; currentReleaseId: string; newestReleaseId: string;
  currentSavedAt: string; newestSavedAt: string; currentTree: string; newestTree: string;
  newestScan: CloudScanSummary | null;
};

/**
 * The owner's review of a library skill's newer version, or null when the Set has the newest one. Its files are read
 * from GitHub at both versions. The caller has checked that the user may manage the Set.
 */
export async function readLibraryItemUpdate(
  db: Queryable,
  library: LibraryFileReader,
  input: { groupId: string; itemId: string },
): Promise<SetItemUpdate | null> {
  const found = await db.query<LibraryRow>(
    `
      SELECT COALESCE(NULLIF(btrim(item.name), ''), synced.name, source.catalog_skill_id) AS name,
        source.catalog_skill_id AS "catalogSkillId",
        item.release_id AS "currentReleaseId", newest_release.id AS "newestReleaseId",
        ${savedAt("current_release.created_at")} AS "currentSavedAt", ${savedAt("newest_release.created_at")} AS "newestSavedAt",
        current_release.tree_sha AS "currentTree", newest_release.tree_sha AS "newestTree",
        ${scanSummarySql("newest_release.tree_sha")} AS "newestScan"
      FROM skill_group_items item
      -- A library skill added from a Mac (kind synced) holds the library's release too: the source decides.
      JOIN skill_sources source ON source.id = item.source_id AND source.kind = 'catalog'
      LEFT JOIN synced_skills synced ON synced.id = item.synced_skill_id
      JOIN skill_releases current_release ON current_release.id = item.release_id
      JOIN skill_releases newest_release ON newest_release.id = ${newerLibraryReleaseSql("item.source_id", "item.release_id")}
      WHERE item.id = $1 AND item.group_id = $2
    `,
    [input.itemId, input.groupId]
  );
  const row = found.rows[0];
  if (!row) return null;
  const slug = await library.repoSlug(row.catalogSkillId);
  if (!slug) throw new Response("The library no longer lists this skill, so its changes can't be shown", { status: 409 });
  const [before, after] = await Promise.all([library.tree(slug, row.currentTree), library.tree(slug, row.newestTree)]);
  const changes = fileChanges(before, after);
  const readMd = async (files: { path: string; blobSha: string }[]): Promise<Text> => {
    const file = files.find(entry => entry.path === "SKILL.md");
    if (!file) return { text: "" };
    try {
      const bytes = await library.blob(slug, file.blobSha, MAX_SKILL_MD_BYTES);
      return bytes ? decodeText(bytes) : { problem: "tooLong" };
    } catch {
      return { problem: "unreadable" };
    }
  };
  return {
    itemId: input.itemId,
    name: row.name,
    source: "library",
    current: { releaseId: row.currentReleaseId, savedAt: row.currentSavedAt },
    newest: { releaseId: row.newestReleaseId, savedAt: row.newestSavedAt, scan: row.newestScan ?? null, shareable: true },
    files: changes,
    skillMd: changes.some(change => change.path === "SKILL.md")
      ? compareTexts(...await Promise.all([readMd(before), readMd(after)])) : null,
  };
}
