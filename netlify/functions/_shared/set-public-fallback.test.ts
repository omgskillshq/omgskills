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
function addClient(saved: { sourceId: string; releaseId: string; confirmedSecret: boolean } | null, holds = false) {
  const queries: Query[] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("LEFT JOIN skill_sources source ON source.id = item.source_id")) return { rows: holds ? [{}] : [], rowCount: holds ? 1 : 0 };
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
const cloud = (publicFallback?: PreparedPublicRelease & { description?: string | null }) => ({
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

test("pinned to its public version, the item shows the public SKILL.md's description, with the saved-skill key locked first", async () => {
  const add = addClient(null);
  await addGroupItemWithClient(add.client, "group", fromMac, cloud({ ...githubRelease, description: "Public description" }));
  // The Mac copy's own description ("Research") isn't what the Set keeps.
  assert.equal(add.inserted()[6], "Public description");
  const keyLock = add.queries.findIndex(query => query.sql.includes("pg_advisory_xact_lock"));
  const savedLock = add.queries.findIndex(query => query.sql.includes("FROM cloud_saved_skills saved"));
  assert.ok(keyLock === 0 && savedLock > keyLock, "as a save takes it: before any row lock");
  assert.deepEqual(add.queries[keyLock].values, ["owner", "last30days"]);
  // Nothing public to put in: no lock beyond what adding always takes, and the Mac copy's description as before.
  const plain = addClient(null);
  await addGroupItemWithClient(plain.client, "group", fromMac, cloud());
  assert.ok(!plain.queries.some(query => query.sql.includes("pg_advisory_xact_lock")));
  assert.equal(plain.inserted()[6], "Research");
  // The Set already holds it: view-only, keeping the Mac copy's description for the owner.
  const dup = addClient(null, true);
  await addGroupItemWithClient(dup.client, "group", fromMac, cloud({ ...githubRelease, description: "Public description" }));
  assert.equal(dup.inserted()[6], "Research");
});

test("a Set that already holds that public skill keeps the new item view-only, with its truthful reason", async () => {
  const add = addClient(null, true);
  await addGroupItemWithClient(add.client, "group", fromMac, { ...cloud(libraryRelease), fallback: "cloud_too_large" });
  assert.deepEqual(add.inserted().slice(9, 12), [null, null, "cloud_too_large"]);
  assert.equal(add.inserted()[3], null, "no library skill named");
  assert.ok(!add.queries.some(query => query.sql.includes("INSERT INTO skill_sources")));
  // Asked with the Set locked, by library skill or by GitHub folder.
  const lock = add.queries.findIndex(query => query.sql.includes("FOR UPDATE"));
  const check = add.queries.findIndex(query => query.sql.includes("LEFT JOIN skill_sources source ON source.id = item.source_id"));
  assert.ok(lock >= 0 && check > lock);
  assert.deepEqual(add.queries[check].values, ["group", "mvanhorn/last30days:last30days", null, null, "skills/last30days"]);
  const github = addClient(null, true);
  await addGroupItemWithClient(github.client, "group", fromMac, cloud(githubRelease));
  assert.deepEqual(github.queries.find(query => query.sql.includes("LEFT JOIN skill_sources source"))!.values,
    ["group", null, "9", null, "skills/last30days"]);
  assert.deepEqual(github.inserted().slice(9, 12), [null, null, "synced_ambiguous"]);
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

/** A pool for the hourly job: candidate items, the owner's saved copy and skip reason, and one transaction per switch. */
function jobPool(options: {
  candidates: Record<string, unknown>[];
  /** The owner's saved copy, before the switch and (`savedMeanwhile`) once the Set is locked. */
  saved?: boolean; savedMeanwhile?: boolean;
  skip?: string | null; policy?: string; duplicate?: boolean; changed?: boolean;
}) {
  const queries: Query[] = [];
  let locked = false;
  const answer = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    if (sql === "BEGIN") locked = false;
    if (sql.includes("FROM skill_group_items item") && sql.includes("JOIN synced_skills")) return { rows: options.candidates, rowCount: options.candidates.length };
    if (sql.includes("FROM cloud_saved_skills")) {
      const saved = locked ? options.saved || options.savedMeanwhile : options.saved;
      return { rows: saved ? [{}] : [], rowCount: saved ? 1 : 0 };
    }
    if (sql.includes("FROM cloud_skip_reports")) {
      const skip = options.skip === undefined ? "too_large" : options.skip;
      return { rows: skip ? [{ reason: skip }] : [], rowCount: skip ? 1 : 0 };
    }
    if (sql.includes("FOR UPDATE")) { locked = true; return { rows: [{ revision: 1 }], rowCount: 1 }; }
    if (sql.includes("update_policy = 'auto'")) {
      const auto = (options.policy ?? "auto") === "auto";
      return { rows: auto ? [{}] : [], rowCount: auto ? 1 : 0 };
    }
    if (sql.includes("LEFT JOIN skill_sources source ON source.id = item.source_id")) {
      return { rows: options.duplicate ? [{}] : [], rowCount: options.duplicate ? 1 : 0 };
    }
    if (sql.includes("INSERT INTO skill_sources")) return { rows: [{ id: "public-source", normalized_root: "skills/last30days", tombstoned_at: null }], rowCount: 1 };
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
  githubUrl: "https://github.com/mvanhorn/last30days", gitRelativePath: "skills/last30days", name: "last30days", skillMdSha: sha("3"),
  deviceId: "mac-1",
  ...overrides,
});
const keyOf = async () => new Map([["synced-1", "last30days"], ["synced-2", "two"], ["synced-3", "three"]]);
const NOW = Date.parse("2026-12-04T12:00:00Z");

test("hourly: an item added before gets its public version, recorded in the Set's history", async () => {
  const job = jobPool({ candidates: [candidate()] });
  const looked: unknown[] = [];
  const result = await linkSyncedSetItemsToPublic(job.pool, {
    resolveRelease: async (skill) => {
      looked.push([skill.gitRelativePath, skill.name, skill.skillMdSha]);
      return { ...libraryRelease, description: "Public description" };
    },
    savedKeys: keyOf, cursor: null, now: () => NOW,
  });
  assert.deepEqual(result, { checked: 1, linked: 1, skipped: 0, cursor: null, later: {} });
  // The skill's name and SKILL.md go along, so the public SKILL.md is checked to be the same skill.
  assert.deepEqual(looked, [["skills/last30days", "last30days", sha("3")]]);
  const candidates = job.queries[0];
  // Only items that couldn't be installed for want of a source, from a current Mac copy with a GitHub folder, in
  // Sets that update automatically.
  assert.match(candidates.sql, /item\.source_id IS NULL/);
  assert.match(candidates.sql, /synced\.is_current = true/);
  assert.match(candidates.sql, /synced\.git_relative_path IS NOT NULL/);
  assert.match(candidates.sql, /g\.update_policy = 'auto'/);
  // Only the Set owner's own skills: a copied Set's item from someone else's Mac is left alone.
  assert.match(candidates.sql, /g\.owner_user_id = synced\.user_id/);
  assert.deepEqual(candidates.values[2], ["synced_ambiguous", "synced_unresolved", "synced_local_only", "cloud_too_large"]);
  const update = job.queries.find(query => query.sql.includes("UPDATE skill_group_items"))!;
  // It shows the public SKILL.md's description; its note stays (the public could already see this item).
  assert.deepEqual(update.values, ["item-1", "group-1", "public-source", "public-release", "mvanhorn/last30days:last30days",
    "synced_ambiguous", "Public description", false]);
  assert.match(update.sql, /kind = 'synced' AND source_id IS NULL AND metadata_only_reason = \$6/);
  assert.match(update.sql, /description = \$7, note = CASE WHEN \$8 THEN NULL ELSE note END/);
  // The skip that lets it in is its own Mac's.
  assert.ok(job.queries.filter(query => query.sql.includes("FROM cloud_skip_reports")).every(query => query.values[2] === "mac-1"));
  // The saved-skill key is locked (as a save locks it) before the Set, so a first save can't slip in.
  const keyLock = job.queries.findIndex(query => query.sql.includes("pg_advisory_xact_lock"));
  const setLock = job.queries.findIndex(query => query.sql.includes("FOR UPDATE"));
  assert.ok(keyLock >= 0 && keyLock < setLock);
  assert.deepEqual(job.queries[keyLock].values, ["owner", "last30days"]);
  const history = job.queries.find(query => query.sql.includes("INSERT INTO skill_group_history"))!;
  assert.deepEqual(history.values.slice(0, 6), ["group-1", "item-1", "library_linked", null, null, "public-release"]);
  assert.equal(job.queries.at(-1)?.sql, "COMMIT");
  // A GitHub folder reads as now installing from its public GitHub source.
  const github = jobPool({ candidates: [candidate()] });
  await linkSyncedSetItemsToPublic(github.pool, { resolveRelease: async () => githubRelease, savedKeys: keyOf, cursor: null });
  assert.equal(github.queries.find(query => query.sql.includes("INSERT INTO skill_group_history"))!.values[2], "public_linked");
  assert.equal(github.queries.find(query => query.sql.includes("UPDATE skill_group_items"))!.values[4], null);
  // An item the public couldn't see before (only on the Mac, too large): its note goes too.
  for (const reason of ["synced_local_only", "cloud_too_large"]) {
    const hidden = jobPool({ candidates: [candidate({ reason })] });
    await linkSyncedSetItemsToPublic(hidden.pool, { resolveRelease: async () => githubRelease, savedKeys: keyOf, cursor: null });
    assert.deepEqual(hidden.queries.find(query => query.sql.includes("UPDATE skill_group_items"))!.values.slice(5), [reason, null, true]);
  }
});

test("hourly: only while the owner's copy can't sync for a lasting reason, checked again with the Set locked", async () => {
  let looked = 0;
  const resolveRelease = async () => { looked++; return githubRelease; };
  // A saved copy, or one just waiting to sync: the owner's to share; nothing is looked up.
  for (const options of [{ saved: true }, { skip: null }, { skip: "failed" }]) {
    const job = jobPool({ candidates: [candidate()], ...options });
    assert.deepEqual(await linkSyncedSetItemsToPublic(job.pool, { resolveRelease, savedKeys: keyOf, cursor: null }),
      { checked: 1, linked: 0, skipped: 0, cursor: null, later: {} }, JSON.stringify(options));
  }
  assert.equal(looked, 0);
  // A copy whose Mac isn't known has no report of its own to go by (another Mac's doesn't count): it waits.
  const unknownMac = jobPool({ candidates: [candidate({ deviceId: null })] });
  assert.equal((await linkSyncedSetItemsToPublic(unknownMac.pool, { resolveRelease, savedKeys: keyOf, cursor: null })).linked, 0);
  assert.ok(!unknownMac.queries.some(query => query.sql.includes("FROM cloud_skip_reports")));
  assert.equal(looked, 0);
  // No key for it (its Mac's copies can't be worked out): it waits.
  const keyless = jobPool({ candidates: [candidate()] });
  assert.equal((await linkSyncedSetItemsToPublic(keyless.pool, { resolveRelease, savedKeys: async () => { throw new Error("db"); }, cursor: null })).linked, 0);
  assert.equal(looked, 0);
  // Saved while GitHub was being asked: the owner's copy wins.
  const raced = jobPool({ candidates: [candidate()], savedMeanwhile: true });
  assert.deepEqual(await linkSyncedSetItemsToPublic(raced.pool, { resolveRelease, savedKeys: keyOf, cursor: null }),
    { checked: 1, linked: 0, skipped: 1, cursor: null, later: {} });
  assert.equal(raced.queries.at(-1)?.sql, "ROLLBACK");
  for (const skip of ["links", "unreadable"]) {
    const job = jobPool({ candidates: [candidate()], skip });
    assert.equal((await linkSyncedSetItemsToPublic(job.pool, { resolveRelease, savedKeys: keyOf, cursor: null })).linked, 1, skip);
  }
});

test("hourly: a Set no longer automatic, or an item that changed, is left as it is", async () => {
  for (const options of [{ policy: "review" }, { policy: "frozen" }, { changed: true }]) {
    const job = jobPool({ candidates: [candidate()], ...options });
    const result = await linkSyncedSetItemsToPublic(job.pool, { resolveRelease: async () => githubRelease, savedKeys: keyOf, cursor: null });
    assert.deepEqual(result, { checked: 1, linked: 0, skipped: 1, cursor: null, later: {} }, JSON.stringify(options));
    assert.equal(job.queries.at(-1)?.sql, "ROLLBACK");
    assert.ok(!job.queries.some(query => query.sql.includes("skill_group_history")));
  }
});

test("hourly: a Set that already holds the skill, or no public version, isn't looked up again every hour", async () => {
  const dup = jobPool({ candidates: [candidate()], duplicate: true });
  let looked = 0;
  const resolveRelease = async () => { looked++; return githubRelease; };
  const first = await linkSyncedSetItemsToPublic(dup.pool, { resolveRelease, savedKeys: keyOf, cursor: null, now: () => NOW });
  assert.deepEqual(first, { checked: 1, linked: 0, skipped: 1, cursor: null, later: { "item-1": "2027-01-03T12:00:00.000Z" } });
  assert.ok(!dup.queries.some(query => query.sql.includes("INSERT INTO skill_sources")));
  // Remembered: the next runs skip it without asking GitHub, until the wait is over.
  await linkSyncedSetItemsToPublic(dup.pool, { resolveRelease, savedKeys: keyOf, cursor: null, now: () => NOW + 3_600_000, later: first.later });
  assert.equal(looked, 1);
  const due = await linkSyncedSetItemsToPublic(dup.pool,
    { resolveRelease, savedKeys: keyOf, cursor: null, now: () => Date.parse("2027-01-04T00:00:00Z"), later: first.later });
  assert.equal(looked, 2);
  assert.equal(due.later["item-1"], "2027-02-03T00:00:00.000Z");
  // No public version (none, another skill there, GitHub unavailable): asked again the next day.
  const none = jobPool({ candidates: [candidate()] });
  assert.deepEqual(await linkSyncedSetItemsToPublic(none.pool, { resolveRelease: async () => null, savedKeys: keyOf, cursor: null, now: () => NOW }),
    { checked: 1, linked: 0, skipped: 1, cursor: null, later: { "item-1": "2026-12-05T12:00:00.000Z" } });
});

test("hourly: an unusable remote isn't looked up, and a failing item never stops the rest", async () => {
  const job = jobPool({ candidates: [candidate({ itemId: "a", githubUrl: "https://gitlab.com/o/r" }),
    candidate({ itemId: "b", gitRelativePath: null }),
    candidate({ itemId: "c", syncedSkillId: "synced-2" }), candidate({ itemId: "d", syncedSkillId: "synced-3" })] });
  const seen: string[] = [];
  const result = await linkSyncedSetItemsToPublic(job.pool, {
    resolveRelease: async (skill) => {
      seen.push(String(skill.githubUrl));
      if (seen.length === 1) throw new Error("GitHub down");
      return githubRelease;
    },
    savedKeys: keyOf,
    cursor: null,
  });
  // A thrown failure isn't remembered: it's tried again next time round.
  assert.deepEqual(result, { checked: 4, linked: 1, skipped: 1, cursor: null, later: {} });
  assert.equal(seen.length, 2);
});
