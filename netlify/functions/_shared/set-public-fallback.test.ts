import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { addGroupItemWithClient } from "./group-items.js";
import { buildGroupManifest, groupManifestMetadataOnlyReasons, type GroupManifestInput } from "./group-manifest.js";
import { portalGroupItem, type PortalGroupItemRow } from "./portal-group-item.js";
import type { PreparedPublicRelease } from "./public-releases.js";
import { setItemViewOnly } from "./set-item-view-only.js";
import { linkSyncedSetItemsToPublic } from "./set-public-links.js";

/*
 * A skill added to a Set from the owner's Mac that never synced (too large) but lives in a public GitHub repo:
 * people in the Set install its public version; with none, the Set says truthfully why it can't be installed.
 */

const sha = (digit: string) => digit.repeat(40);
const libraryRelease: PreparedPublicRelease = {
  source: { kind: "catalog", normalizedRoot: "skills/last30days", catalogSkillId: "mvanhorn/last30days:last30days" },
  coordinates: { commitSha: sha("1"), treeSha: sha("2"), skillMdSha: sha("3") },
  createdBy: "catalog:mvanhorn/last30days:last30days",
};
const githubRelease: PreparedPublicRelease = {
  source: { kind: "public_github", normalizedRoot: "skills/last30days", repositoryId: "9", repositorySlug: "mvanhorn/last30days" },
  coordinates: { commitSha: sha("1"), treeSha: sha("2"), skillMdSha: sha("3") },
  createdBy: "github:mvanhorn/last30days",
};

type Query = { sql: string; values: unknown[] };

/** A transaction client that answers the queries adding an item makes; `saved`: the owner's saved copy, if any. */
function addClient(saved: { sourceId: string; releaseId: string; confirmedSecret: boolean } | null) {
  const queries: Query[] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("FROM cloud_saved_skills saved")) return { rows: saved ? [saved] : [], rowCount: saved ? 1 : 0 };
      if (sql.includes("FROM skill_groups WHERE id = $1 FOR UPDATE")) return { rows: [{ revision: 1 }], rowCount: 1 };
      if (sql.includes("SELECT name, description FROM synced_skills")) return { rows: [{ name: "last30days", description: "Research" }], rowCount: 1 };
      if (sql.includes("next_position")) return { rows: [{ next_position: 0 }], rowCount: 1 };
      if (sql.includes("INSERT INTO skill_sources")) return { rows: [{ id: "public-source", normalized_root: "skills/last30days", tombstoned_at: null }], rowCount: 1 };
      if (sql.includes("SELECT id, kind FROM skill_sources")) return { rows: [{ id: "public-source", kind: "catalog" }], rowCount: 1 };
      if (sql.includes("INSERT INTO skill_releases")) return { rows: [{ id: "public-release" }], rowCount: 1 };
      if (sql.includes("INSERT INTO skill_group_items")) return { rows: [{ id: "item" }], rowCount: 1 };
      if (sql.includes("UPDATE skill_groups")) return { rows: [{ revision: 2 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;
  const inserted = () => queries.find(query => query.sql.includes("INSERT INTO skill_group_items"))!.values;
  return { client, queries, inserted };
}

const fromMac = { kind: "synced" as const, syncedSkillId: "synced-1" };
const cloud = (publicFallback?: PreparedPublicRelease) => ({
  kind: "cloud" as const, ownerUserId: "owner", skillKey: "last30days", fallback: "synced_ambiguous",
  ...(publicFallback ? { publicFallback } : {}),
});

test("with no saved copy, a skill from a Mac goes in by its public version and names the library skill it is", async () => {
  const add = addClient(null);
  await addGroupItemWithClient(add.client, "group", fromMac, cloud(libraryRelease));
  const [, kind, syncedSkillId, catalogSkillId, , , , , , sourceId, releaseId, reason] = add.inserted();
  assert.deepEqual({ kind, syncedSkillId, catalogSkillId, sourceId, releaseId, reason }, {
    kind: "synced", syncedSkillId: "synced-1", catalogSkillId: "mvanhorn/last30days:last30days",
    sourceId: "public-source", releaseId: "public-release", reason: null,
  });
  // A GitHub folder the library doesn't list: no library skill named.
  const github = addClient(null);
  await addGroupItemWithClient(github.client, "group", fromMac, cloud(githubRelease));
  assert.equal(github.inserted()[3], null);
  assert.equal(github.inserted()[9], "public-source");
});

test("the owner's saved copy beats the public version, and a confirmed key keeps it view-only, as before", async () => {
  const synced = addClient({ sourceId: "saved-source", releaseId: "saved-release", confirmedSecret: false });
  await addGroupItemWithClient(synced.client, "group", fromMac, cloud(githubRelease));
  assert.deepEqual(synced.inserted().slice(9, 12), ["saved-source", "saved-release", null]);
  assert.ok(!synced.queries.some(query => query.sql.includes("INSERT INTO skill_sources")));
  const keyed = addClient({ sourceId: "saved-source", releaseId: "saved-release", confirmedSecret: true });
  await addGroupItemWithClient(keyed.client, "group", fromMac, cloud(githubRelease));
  assert.deepEqual(keyed.inserted().slice(9, 12), [null, null, "cloud_confirmed_secret"]);
  // No saved copy and no public version: the reason it was given.
  const none = addClient(null);
  await addGroupItemWithClient(none.client, "group", fromMac, { ...cloud(), fallback: "cloud_too_large" });
  assert.deepEqual(none.inserted().slice(9, 12), [null, null, "cloud_too_large"]);
});

test("too large to sync is its own reason on the web, and the public only learns it can't be installed", () => {
  assert.equal(setItemViewOnly("cloud_too_large"), "too_large");
  assert.equal(setItemViewOnly("synced_ambiguous"), "unavailable");
  const row: PortalGroupItemRow = {
    id: "item", kind: "synced", syncedSkillId: "synced-1", catalogSkillId: null, itemGithubUrl: null, snapshotName: "last30days",
    snapshotDescription: null, note: null, position: 0, skillName: null, skillDescription: "Research", githubUrl: null, source: "claude",
    metadataOnlyReason: "cloud_too_large",
  };
  assert.equal(portalGroupItem(row, "owner").viewOnly, "too_large");
  assert.equal(portalGroupItem(row, "invited").viewOnly, "too_large");
  assert.equal(portalGroupItem(row, "public").viewOnly, "unavailable");
});

const group = { id: "g", name: "Team", slug: "team", revision: 3 };
const manifestItem = (overrides: Partial<GroupManifestInput["items"][number]>): GroupManifestInput["items"][number] => ({
  id: "item", kind: "synced", position: 0, name: "last30days",
  syncedIdentity: { identityStatus: "ambiguous", catalogSkillId: null, isCurrent: true }, ...overrides,
});

test("Macs install a skill from a Mac by its public version, library or GitHub", () => {
  const release = { id: "r", sourceId: "s", commitSha: sha("1"), treeSha: sha("2"), skillMdSha: sha("3") };
  const library = buildGroupManifest({ group, items: [manifestItem({
    catalogSkillId: "mvanhorn/last30days:last30days", release,
    source: { id: "s", kind: "catalog", catalogSkillId: "mvanhorn/last30days:last30days", normalizedRoot: "skills/last30days" },
  })] }).items[0].installability;
  assert.equal(library.status, "installable");
  assert.equal(library.status === "installable" && library.source.kind, "catalog");
  // The library skill it was pinned to is what counts; a different one is still refused.
  const other = buildGroupManifest({ group, items: [manifestItem({
    catalogSkillId: "someone/else:skill", release,
    source: { id: "s", kind: "catalog", catalogSkillId: "mvanhorn/last30days:last30days", normalizedRoot: "skills/last30days" },
  })] }).items[0].installability;
  assert.deepEqual(other, { status: "metadata_only", reason: "source_mismatch" });
  const github = buildGroupManifest({ group, items: [manifestItem({
    release, source: { id: "s", kind: "public_github", repositoryId: "9", repositorySlug: "mvanhorn/last30days", normalizedRoot: "skills/last30days" },
  })] }).items[0].installability;
  assert.equal(github.status === "installable" && github.source.kind, "public_github");
});

test("older Macs never see the new reason: it reads as one they know", () => {
  const installability = buildGroupManifest({ group, items: [manifestItem({ metadataOnlyReason: "cloud_too_large" })] }).items[0].installability;
  assert.equal(installability.status, "metadata_only");
  assert.ok(installability.status === "metadata_only"
    && (groupManifestMetadataOnlyReasons as readonly string[]).includes(installability.reason));
});

/** A pool for the hourly job: candidate items, the owners' saved copies, and one transaction per switch. */
function jobPool(options: {
  candidates: Record<string, unknown>[]; savedKeys?: string[]; frozen?: boolean; duplicate?: boolean; changed?: boolean;
}) {
  const queries: Query[] = [];
  const answer = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    if (sql.includes("FROM skill_group_items item") && sql.includes("JOIN synced_skills")) return { rows: options.candidates, rowCount: options.candidates.length };
    if (sql.includes("FROM cloud_saved_skills WHERE user_id = $1 AND skill_key = ANY")) {
      const rows = (options.savedKeys ?? []).map(key => ({ key }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FOR UPDATE")) return { rows: [{ revision: 1 }], rowCount: 1 };
    if (sql.includes("update_policy = 'frozen'")) return { rows: [], rowCount: options.frozen ? 1 : 0 };
    if (sql.includes("INSERT INTO skill_sources")) return { rows: [{ id: "public-source", normalized_root: "skills/last30days", tombstoned_at: null }], rowCount: 1 };
    if (sql.includes("AND (source_id = $3")) return { rows: [], rowCount: options.duplicate ? 1 : 0 };
    if (sql.includes("SELECT id, kind FROM skill_sources")) return { rows: [{ id: "public-source", kind: "catalog" }], rowCount: 1 };
    if (sql.includes("INSERT INTO skill_releases")) return { rows: [{ id: "public-release" }], rowCount: 1 };
    if (sql.includes("UPDATE skill_group_items")) return { rows: [], rowCount: options.changed ? 0 : 1 };
    if (sql.includes("UPDATE skill_groups")) return { rows: [{ revision: 2 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const pool = { query: answer, connect: async () => ({ query: answer, release() {} }) } as unknown as Pool;
  return { pool, queries };
}

const candidate = (overrides: Record<string, unknown> = {}) => ({
  itemId: "item-1", groupId: "group-1", syncedSkillId: "synced-1", syncedOwnerId: "owner", reason: "synced_ambiguous",
  githubUrl: "https://github.com/mvanhorn/last30days", gitRelativePath: "skills/last30days", ...overrides,
});

test("hourly: an item added before gets its public version, recorded in the Set's history", async () => {
  const job = jobPool({ candidates: [candidate()] });
  const looked: unknown[] = [];
  const result = await linkSyncedSetItemsToPublic(job.pool, {
    resolveRelease: async (skill) => { looked.push(skill.gitRelativePath); return libraryRelease; },
    savedKeys: async () => new Map([["synced-1", "last30days"]]),
    cursor: null,
  });
  assert.deepEqual(result, { checked: 1, linked: 1, skipped: 0, cursor: null });
  assert.deepEqual(looked, ["skills/last30days"]);
  const candidates = job.queries[0];
  // Only items that couldn't be installed for want of a source, outside frozen Sets, with a GitHub source.
  assert.match(candidates.sql, /item\.source_id IS NULL/);
  assert.match(candidates.sql, /update_policy <> 'frozen'/);
  assert.deepEqual(candidates.values[2], ["synced_ambiguous", "synced_unresolved", "cloud_too_large"]);
  const update = job.queries.find(query => query.sql.includes("UPDATE skill_group_items"))!;
  assert.deepEqual(update.values, ["item-1", "group-1", "public-source", "public-release", "mvanhorn/last30days:last30days", "synced_ambiguous"]);
  assert.match(update.sql, /kind = 'synced' AND source_id IS NULL AND metadata_only_reason = \$6/);
  const history = job.queries.find(query => query.sql.includes("INSERT INTO skill_group_history"))!;
  assert.deepEqual(history.values.slice(0, 6), ["group-1", "item-1", "library_linked", null, null, "public-release"]);
  assert.equal(job.queries.at(-1)?.sql, "COMMIT");
});

test("hourly: the owner's synced copy, a frozen Set, a Set that has the skill, or no public version leave the item", async () => {
  const resolve = async () => githubRelease;
  // The owner has a saved copy now: theirs to share, so nothing is looked up.
  let looked = 0;
  const synced = jobPool({ candidates: [candidate()], savedKeys: ["last30days"] });
  assert.equal((await linkSyncedSetItemsToPublic(synced.pool, { resolveRelease: async () => { looked++; return githubRelease; },
    savedKeys: async () => new Map([["synced-1", "last30days"]]), cursor: null })).linked, 0);
  assert.equal(looked, 0);
  for (const options of [{ frozen: true }, { duplicate: true }, { changed: true }]) {
    const job = jobPool({ candidates: [candidate()], ...options });
    const result = await linkSyncedSetItemsToPublic(job.pool, { resolveRelease: resolve, savedKeys: async () => new Map(), cursor: null });
    assert.deepEqual(result, { checked: 1, linked: 0, skipped: 1, cursor: null }, JSON.stringify(options));
    assert.equal(job.queries.at(-1)?.sql, "ROLLBACK");
    assert.ok(!job.queries.some(query => query.sql.includes("skill_group_history")));
  }
  const none = jobPool({ candidates: [candidate()] });
  assert.deepEqual(await linkSyncedSetItemsToPublic(none.pool, { resolveRelease: async () => null, savedKeys: async () => new Map(), cursor: null }),
    { checked: 1, linked: 0, skipped: 1, cursor: null });
  // A GitHub version is put in as an automatic update (not "the library's version").
  const github = jobPool({ candidates: [candidate()] });
  await linkSyncedSetItemsToPublic(github.pool, { resolveRelease: resolve, savedKeys: async () => new Map(), cursor: null });
  assert.equal(github.queries.find(query => query.sql.includes("INSERT INTO skill_group_history"))!.values[2], "update_auto");
  assert.equal(github.queries.find(query => query.sql.includes("UPDATE skill_group_items"))!.values[4], null);
});

test("hourly: an unusable remote isn't looked up, and a failing item never stops the rest", async () => {
  const job = jobPool({ candidates: [candidate({ itemId: "a", githubUrl: "https://gitlab.com/o/r" }),
    candidate({ itemId: "b", syncedSkillId: "synced-2" }), candidate({ itemId: "c", syncedSkillId: "synced-3" })] });
  const seen: string[] = [];
  const result = await linkSyncedSetItemsToPublic(job.pool, {
    resolveRelease: async (skill) => {
      seen.push(String(skill.githubUrl));
      if (seen.length === 1) throw new Error("GitHub down");
      return githubRelease;
    },
    savedKeys: async () => { throw new Error("keys unavailable"); },
    cursor: null,
  });
  // The owner's keys couldn't be read: their items wait rather than risk passing over a synced copy.
  assert.deepEqual(result, { checked: 3, linked: 0, skipped: 0, cursor: null });
  assert.equal(seen.length, 0);
  const ok = jobPool({ candidates: [candidate({ itemId: "a", githubUrl: "https://gitlab.com/o/r" }),
    candidate({ itemId: "b", syncedSkillId: "synced-2" }), candidate({ itemId: "c", syncedSkillId: "synced-3" })] });
  const later = await linkSyncedSetItemsToPublic(ok.pool, {
    resolveRelease: async (skill) => {
      seen.push(String(skill.githubUrl));
      if (seen.length === 1) throw new Error("GitHub down");
      return githubRelease;
    },
    savedKeys: async () => new Map(),
    cursor: null,
  });
  assert.deepEqual(later, { checked: 3, linked: 1, skipped: 1, cursor: null });
  assert.equal(seen.length, 2);
});
