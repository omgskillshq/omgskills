import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { PublicReleaseResolutionError, type PreparedPublicRelease } from "./public-releases.js";
import { checkLibraryVersions, updateLibraryGroupItemWithClient } from "./set-library-updates.js";
import { readLibraryItemUpdate, type LibraryFileReader } from "./set-item-update.js";

const sha = (c: string) => c.repeat(40);
const s1 = "11111111-1111-4111-8111-111111111111";
const s2 = "22222222-2222-4222-8222-222222222222";
const s3 = "33333333-3333-4333-8333-333333333333";
const r1 = "aaaaaaaa-1111-4111-8111-111111111111";
const r2 = "bbbbbbbb-2222-4222-8222-222222222222";

type Row = { sourceId: string; catalogSkillId: string; currentTree: string | null };

/** A pool whose source listing is `rows`; every release write is recorded. */
function fakePool(rows: Row[], sourceIdFor: (catalogSkillId: string) => string = (id) => rows.find((row) => row.catalogSkillId === id)!.sourceId) {
  const writes: unknown[][] = [];
  const client = {
    async query(text: string, values?: unknown[]) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes("INSERT INTO skill_sources")) return { rows: [{ id: sourceIdFor(values![1] as string), normalized_root: values![0], tombstoned_at: null }] };
      if (text.includes("FROM skill_sources WHERE id")) return { rows: [{ id: values![0], kind: "catalog" }], rowCount: 1 };
      if (text.includes("INSERT INTO skill_releases")) { writes.push(values!); return { rows: [{ id: "new" }], rowCount: 1 }; }
      if (text.includes("INSERT INTO library_current_releases")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query ${text}`);
    },
    release() {},
  };
  const pool = {
    async query(text: string) {
      assert.match(text, /FROM skill_sources source/);
      return { rows };
    },
    async connect() { return client; },
  } as unknown as Pool;
  return { pool, writes };
}

const release = (catalogSkillId: string, tree: string): PreparedPublicRelease => ({
  source: { kind: "catalog", normalizedRoot: "skills/x", catalogSkillId },
  coordinates: { commitSha: sha("c"), treeSha: tree, skillMdSha: sha("d") },
  createdBy: `catalog:${catalogSkillId}`,
});

test("a library skill listed at a version other than its current one is looked up and recorded; the rest aren't", async () => {
  const { pool, writes } = fakePool([
    { sourceId: s1, catalogSkillId: "a/known", currentTree: sha("1") },
    { sourceId: s2, catalogSkillId: "a/changed", currentTree: sha("1") },
    { sourceId: s3, catalogSkillId: "a/seen", currentTree: sha("1") },
  ]);
  const resolved: string[] = [];
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/known", sha("1")], ["a/changed", sha("2")], ["a/seen", sha("3")]]),
    resolveRelease: async (id) => { resolved.push(id); return release(id, sha("2")); },
    cursor: null,
    seen: { [s3]: sha("3") },
  });
  assert.deepEqual(resolved, ["a/changed"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], s2);
  assert.equal(writes[0][2], sha("2"));
  assert.deepEqual({ ...result, seen: undefined }, { checked: 3, resolved: 1, newer: 1, failed: 0, cursor: null, seen: undefined });
  assert.equal(result.seen[s2], sha("2"));
});

test("GitHub not matching the library yet is remembered; a rate limit is tried again next run", async () => {
  const { pool, writes } = fakePool([
    { sourceId: s1, catalogSkillId: "a/ahead", currentTree: sha("1") },
    { sourceId: s2, catalogSkillId: "a/limited", currentTree: sha("1") },
  ]);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/ahead", sha("2")], ["a/limited", sha("2")]]),
    resolveRelease: async (id) => {
      throw new PublicReleaseResolutionError(id === "a/ahead" ? "skill_changed" : "rate_limited", "no");
    },
    cursor: null,
    seen: {},
  });
  assert.equal(writes.length, 0);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.seen, { [s1]: sha("2") });
});

test("a library skill that moved to another folder isn't recorded against the old one", async () => {
  const { pool, writes } = fakePool([{ sourceId: s1, catalogSkillId: "a/moved", currentTree: sha("1") }], () => s2);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/moved", sha("2")]]),
    resolveRelease: async (id) => release(id, sha("2")),
    cursor: null, seen: {},
  });
  assert.equal(writes.length, 0);
  assert.equal(result.failed, 1);
});

test("at most 25 lookups a run; the next run carries on after the last one handled", async () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    sourceId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, catalogSkillId: `a/${index}`, currentTree: sha("1"),
  }));
  const { pool } = fakePool(rows);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async (ids) => new Map(ids.map((id) => [id, sha("2")])),
    resolveRelease: async (id) => release(id, sha("2")),
    cursor: null, seen: {},
  });
  assert.equal(result.resolved, 25);
  assert.equal(result.cursor, rows[24].sourceId);

  // Out of time: stops where it is, even mid-batch, and before the first lookup it stays where it started.
  const run = (cursor: string | null, stopAfter: number) => {
    let looked = 0;
    return checkLibraryVersions(fakePool(rows).pool, {
      listedTrees: async (ids) => new Map(ids.map((id) => [id, sha("2")])),
      resolveRelease: async (id) => { looked += 1; return release(id, sha("2")); },
      cursor, seen: {}, shouldStop: () => looked >= stopAfter,
    });
  };
  const stopped = await run(null, 3);
  assert.deepEqual([stopped.resolved, stopped.cursor], [3, rows[2].sourceId]);
  assert.deepEqual((({ resolved, cursor }) => [resolved, cursor])(await run("before", 0)), [0, "before"]);
});

function fakeClient(row: { sourceId: string; releaseId?: string; newerReleaseId: string | null } | null) {
  const calls: { text: string; values?: unknown[] }[] = [];
  const client = {
    calls,
    async query(text: string, values?: unknown[]) {
      calls.push({ text, values });
      if (text.includes("FOR UPDATE")) return { rows: [{ revision: 1 }], rowCount: 1 };
      if (text.includes("SELECT item.source_id")) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      if (text.startsWith("UPDATE skill_group_items")) return { rows: [], rowCount: 1 };
      if (text.includes("revision = revision + 1")) return { rows: [{ revision: 2 }], rowCount: 1 };
      if (text.includes("INSERT INTO skill_group_history")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query ${text}`);
    },
  };
  return client;
}

test("Update in Set moves a library skill to the newer version the owner reviewed, and bumps the Set", async () => {
  const client = fakeClient({ sourceId: s1, releaseId: r1, newerReleaseId: r2 });
  const updated = await updateLibraryGroupItemWithClient(client as unknown as PoolClient, "g", "i", { reviewedReleaseId: r2, approvedBy: "owner" });
  assert.deepEqual(updated, { itemId: "i", releaseId: r2, updated: true });
  assert.ok(client.calls.some((call) => call.text.includes("revision = revision + 1")));
  // Who approved it, from which version to which, goes in the Set's history.
  const logged = client.calls.find((call) => call.text.includes("INSERT INTO skill_group_history"));
  assert.deepEqual(logged?.values, ["g", "i", "update_approved", "owner", r1, r2]);
});

test("a newer library version than the one reviewed, or none at all, is refused", async () => {
  await assert.rejects(updateLibraryGroupItemWithClient(fakeClient({ sourceId: s1, newerReleaseId: r2 }) as unknown as PoolClient, "g", "i", { reviewedReleaseId: r1, approvedBy: "owner" }),
    (error: Response) => error.status === 409);
  await assert.rejects(updateLibraryGroupItemWithClient(fakeClient({ sourceId: s1, newerReleaseId: null }) as unknown as PoolClient, "g", "i", { reviewedReleaseId: r2, approvedBy: "owner" }),
    (error: Response) => error.status === 409);
  await assert.rejects(updateLibraryGroupItemWithClient(fakeClient(null) as unknown as PoolClient, "g", "i", { approvedBy: "owner" }),
    (error: Response) => error.status === 404);
});

const gitBlob = (text: string) => new TextEncoder().encode(text);

test("a library skill's review shows its SKILL.md and file changes from GitHub", async () => {
  const db = {
    async query<T>() {
      return { rows: [{
        name: "notes", catalogSkillId: "a/notes", currentReleaseId: r1, newestReleaseId: r2,
        currentSavedAt: "2026-11-20T10:00:00.000Z", newestSavedAt: "2026-11-28T10:00:00.000Z",
        currentTree: sha("1"), newestTree: sha("2"), newestScan: null,
      }] as T[] };
    },
  };
  const library: LibraryFileReader = {
    repoSlug: async () => "a/notes",
    tree: async (_slug, tree) => tree === sha("1")
      ? [{ path: "SKILL.md", blobSha: sha("a") }, { path: "old.sh", blobSha: sha("b") }]
      : [{ path: "SKILL.md", blobSha: sha("c") }, { path: "new.py", blobSha: sha("e") }],
    blob: async (_slug, blob) => gitBlob(blob === sha("a") ? "# Notes\nold" : "# Notes\nnew"),
  };
  const update = await readLibraryItemUpdate(db, library, { groupId: "g", itemId: "i" });
  assert.equal(update?.source, "library");
  assert.equal(update?.newest.shareable, true);
  assert.deepEqual(update?.files, [
    { path: "SKILL.md", change: "changed" }, { path: "new.py", change: "added" }, { path: "old.sh", change: "removed" },
  ]);
  assert.deepEqual(update?.skillMd?.lines, [
    { kind: "same", text: "# Notes" }, { kind: "removed", text: "old" }, { kind: "added", text: "new" },
  ]);
});

test("a library skill the library no longer lists can't be reviewed; no newer version means nothing to review", async () => {
  const row = {
    name: "notes", catalogSkillId: "a/notes", currentReleaseId: r1, newestReleaseId: r2,
    currentSavedAt: "", newestSavedAt: "", currentTree: sha("1"), newestTree: sha("2"), newestScan: null,
  };
  const reader: LibraryFileReader = { repoSlug: async () => null, tree: async () => [], blob: async () => null };
  await assert.rejects(readLibraryItemUpdate({ query: async <T>() => ({ rows: [row] as T[] }) }, reader, { groupId: "g", itemId: "i" }),
    (error: Response) => error.status === 409);
  assert.equal(await readLibraryItemUpdate({ query: async <T>() => ({ rows: [] as T[] }) }, reader, { groupId: "g", itemId: "i" }), null);
});

test("a library that went back to an earlier version is looked up again", async () => {
  const { pool, writes } = fakePool([{ sourceId: s1, catalogSkillId: "a/reverted", currentTree: sha("2") }]);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/reverted", sha("1")]]),
    resolveRelease: async (id) => release(id, sha("1")),
    cursor: null, seen: {},
  });
  assert.equal(writes.length, 1);
  assert.equal(result.newer, 1);
});

test("a repository or folder that's gone isn't looked up again until the library's listing changes", async () => {
  const { pool } = fakePool([{ sourceId: s1, catalogSkillId: "a/gone", currentTree: sha("1") }]);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/gone", sha("2")]]),
    resolveRelease: async () => { throw new PublicReleaseResolutionError("repository_unavailable", "gone"); },
    cursor: null, seen: {},
  });
  assert.deepEqual(result.seen, { [s1]: sha("2") });
});

test("the full catalog not loading is tried again next run", async () => {
  const { pool } = fakePool([{ sourceId: s1, catalogSkillId: "a/x", currentTree: sha("1") }]);
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/x", sha("2")]]),
    resolveRelease: async () => { throw new PublicReleaseResolutionError("catalog_unavailable", "no"); },
    cursor: null, seen: {},
  });
  assert.deepEqual(result.seen, {});
});

test("a database hiccup while recording is tried again next run", async () => {
  const { pool } = fakePool([{ sourceId: s1, catalogSkillId: "a/x", currentTree: sha("1") }]);
  (pool as unknown as { connect: () => Promise<never> }).connect = async () => { throw new Error("connection reset"); };
  const result = await checkLibraryVersions(pool, {
    listedTrees: async () => new Map([["a/x", sha("2")]]),
    resolveRelease: async (id) => release(id, sha("2")),
    cursor: null, seen: {},
  });
  assert.equal(result.failed, 1);
  assert.deepEqual(result.seen, {});
});
