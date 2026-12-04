import assert from "node:assert/strict";
import test from "node:test";
import type { ValidatedGithubSkill } from "./github-skill-resolution.js";
import type { PublishedCatalogIdentity } from "./published-catalog.js";
import type { PreparedPublicRelease } from "./public-releases.js";
import {
  cloudSkipReasonOf,
  hasSavedCloudCopy,
  prepareSyncedGroupPublication,
  publicationForSyncedSkill,
  resolveSyncedPublicRelease,
  sameSkill,
  sameSyncedGroupPublicationIdentity,
  syncedSkillGithubUrl,
} from "./synced-group-publication.js";

const base = {
  id: "skill-id",
  catalogSkillId: null,
  skillMdSha: "a".repeat(40),
};

test("keeps unresolved synced identities explicitly metadata-only", async () => {
  assert.deepEqual(
    await prepareSyncedGroupPublication({ ...base, identityStatus: "localOnly" }),
    { kind: "metadata_only", reason: "synced_local_only" },
  );
  assert.deepEqual(
    await prepareSyncedGroupPublication({ ...base, identityStatus: "ambiguous" }),
    { kind: "metadata_only", reason: "synced_ambiguous" },
  );
});

test("resolved synced identity materializes through the catalog without exposing local identity", async () => {
  const publication = await prepareSyncedGroupPublication({
    ...base,
    identityStatus: "resolved",
    catalogSkillId: "owner/repo",
  }, {
    loadSkills: async () => [{
      id: "owner/repo",
      github_url: "https://github.com/owner/repo",
      skill_md_sha: "d".repeat(40),
    }],
    fetcher: (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path === "/repos/owner/repo") {
        return Response.json({ id: 123, full_name: "owner/repo", default_branch: "main" });
      }
      if (path === "/repos/owner/repo/commits/main") {
        return Response.json({
          sha: "b".repeat(40),
          commit: { tree: { sha: "c".repeat(40) } },
        });
      }
      return Response.json({
        sha: "c".repeat(40),
        tree: [{ path: "SKILL.md", mode: "100644", type: "blob", sha: "d".repeat(40) }],
      });
    }) as typeof fetch,
  });

  assert.equal(publication.kind, "release");
  if (publication.kind === "release") {
    assert.deepEqual(publication.source, {
      kind: "catalog",
      normalizedRoot: ".",
      catalogSkillId: "owner/repo",
    });
  }
});

test("detects a synced identity change before publication", () => {
  const first = { ...base, identityStatus: "resolved", catalogSkillId: "owner/repo" };
  assert.equal(sameSyncedGroupPublicationIdentity(first, first), true);
  assert.equal(sameSyncedGroupPublicationIdentity(first, {
    ...first,
    skillMdSha: "f".repeat(40),
  }), false);
});

const githubRelease: PreparedPublicRelease = {
  source: { kind: "public_github", normalizedRoot: "skills/last30days", repositoryId: "9", repositorySlug: "mvanhorn/last30days" },
  coordinates: { commitSha: "1".repeat(40), treeSha: "2".repeat(40), skillMdSha: "3".repeat(40) },
  createdBy: "github:mvanhorn/last30days",
};
const libraryRelease: PreparedPublicRelease = {
  source: { kind: "catalog", normalizedRoot: "skills/last30days", catalogSkillId: "mvanhorn/last30days:last30days" },
  coordinates: { commitSha: "1".repeat(40), treeSha: "2".repeat(40), skillMdSha: "3".repeat(40) },
  createdBy: "catalog:mvanhorn/last30days:last30days",
};
const validated = (url: string): ValidatedGithubSkill => ({
  githubUrl: url, rawSkillUrl: "https://raw.githubusercontent.com/mvanhorn/last30days/HEAD/skills/last30days/SKILL.md",
  name: "last30days", description: "Research", skillMdSha: "3".repeat(40),
});
const identity = (ids: string[]) => ({
  track: "t", liveSkillIds: new Set(ids), shaHistory: { shaToSkillIds: { ["3".repeat(40)]: ids } },
}) as unknown as PublishedCatalogIdentity;

test("a synced skill's public SKILL.md comes from its git remote and folder, at the default branch", () => {
  assert.equal(syncedSkillGithubUrl({ githubUrl: "https://github.com/mvanhorn/last30days", gitRelativePath: "skills/last30days" }),
    "https://github.com/mvanhorn/last30days/blob/HEAD/skills/last30days/SKILL.md");
  assert.equal(syncedSkillGithubUrl({ githubUrl: "https://github.com/o/r.git", gitRelativePath: "" }), "https://github.com/o/r/blob/HEAD/SKILL.md");
  assert.equal(syncedSkillGithubUrl({ githubUrl: "https://github.com/o/r/", gitRelativePath: "." }), "https://github.com/o/r/blob/HEAD/SKILL.md");
  assert.equal(syncedSkillGithubUrl({ githubUrl: "https://github.com/o/r", gitRelativePath: "my skills/a b" }),
    "https://github.com/o/r/blob/HEAD/my%20skills/a%20b/SKILL.md");
  // Nothing usable: no remote, another host, credentials, a path out of the repository, or no folder reported
  // (unknown, not the repository's root).
  for (const skill of [{}, { githubUrl: null, gitRelativePath: "" }, { githubUrl: "https://gitlab.com/o/r", gitRelativePath: "" },
    { githubUrl: "https://me:token@github.com/o/r", gitRelativePath: "" }, { githubUrl: "http://github.com/o/r", gitRelativePath: "" },
    { githubUrl: "https://github.com/o/r/tree/main", gitRelativePath: "" }, { githubUrl: "not a url", gitRelativePath: "" },
    { githubUrl: "https://github.com/o/r", gitRelativePath: "../x" }, { githubUrl: "https://github.com/o/r", gitRelativePath: "a//b" },
    { githubUrl: "https://github.com/o/r", gitRelativePath: null }, { githubUrl: "https://github.com/o/r" }]) {
    assert.equal(syncedSkillGithubUrl(skill), null, JSON.stringify(skill));
  }
});

test("the public SKILL.md must be the same skill: same name (any case), or the very same SKILL.md", async () => {
  const found = { name: "Last30Days", skillMdSha: "3".repeat(40) };
  assert.equal(sameSkill({ name: "last30days" }, found), true);
  assert.equal(sameSkill({ name: "éclair" }, { ...found, name: "éclair" }), true, "NFC");
  assert.equal(sameSkill({ name: "renamed", skillMdSha: "3".repeat(40) }, found), true);
  assert.equal(sameSkill({ name: "other-skill", skillMdSha: "4".repeat(40) }, found), false);
  assert.equal(sameSkill({ name: "", skillMdSha: null }, { ...found, name: "" }), false);
  // Another skill in that folder: no public version, whatever the library has.
  const other = await resolveSyncedPublicRelease({ githubUrl: "https://github.com/o/r", gitRelativePath: "x", name: "mine", skillMdSha: "4".repeat(40) },
    { validate: async (url) => validated(url), loadIdentity: async () => null, resolveGithub: async () => githubRelease });
  assert.equal(other, null);
});

test("a synced skill's public version is the library skill when the library lists its SKILL.md, else its GitHub folder", async () => {
  const source = { githubUrl: "https://github.com/mvanhorn/last30days", gitRelativePath: "skills/last30days", name: "last30days" };
  const seen: string[] = [];
  const deps = {
    validate: async (url: string) => { seen.push(url); return validated(url); },
    resolveCatalog: async (id: string) => { assert.equal(id, "mvanhorn/last30days:last30days"); return libraryRelease; },
    resolveGithub: async () => githubRelease,
  };
  assert.deepEqual(await resolveSyncedPublicRelease(source,
    { ...deps, loadIdentity: async () => identity(["mvanhorn/last30days:last30days"]) }), { ...libraryRelease, description: "Research" });
  assert.deepEqual(seen, ["https://github.com/mvanhorn/last30days/blob/HEAD/skills/last30days/SKILL.md"]);
  assert.deepEqual(await resolveSyncedPublicRelease(source, { ...deps, loadIdentity: async () => identity([]) }), { ...githubRelease, description: "Research" });
  // The catalog can't be read, or the library's release can't be resolved: its GitHub folder.
  assert.deepEqual(await resolveSyncedPublicRelease(source,
    { ...deps, loadIdentity: async () => { throw new Error("down"); } }), { ...githubRelease, description: "Research" });
  assert.deepEqual(await resolveSyncedPublicRelease(source, { ...deps, loadIdentity: async () => identity(["mvanhorn/last30days:last30days"]),
    resolveCatalog: async () => { throw new Error("skill changed"); } }), { ...githubRelease, description: "Research" });
});

test("a synced skill with no public version, or one that can't be read now, has none (never an error)", async () => {
  const source = { githubUrl: "https://github.com/o/r", gitRelativePath: "x", name: "last30days" };
  let called = false;
  assert.equal(await resolveSyncedPublicRelease({ githubUrl: null },
    { validate: async (url) => { called = true; return validated(url); } }), null);
  assert.equal(called, false);
  assert.equal(await resolveSyncedPublicRelease(source, { validate: async () => { throw new Error("no SKILL.md"); } }), null);
  assert.equal(await resolveSyncedPublicRelease(source, { validate: async (url) => validated(url), loadIdentity: async () => null,
    resolveGithub: async () => { throw new Error("rate limited"); } }), null);
  // Too slow: given up on, so the Set item is still added.
  assert.equal(await resolveSyncedPublicRelease(source, { timeoutMs: 20, validate: () => new Promise(() => {}) }), null);
});

test("adding a synced skill: library release, else the owner's copy, else (only when it can't sync) its public version", async () => {
  const unresolved = { kind: "metadata_only" as const, reason: "synced_ambiguous" };
  let lookups = 0;
  const input = (over: Partial<Parameters<typeof publicationForSyncedSkill>[0]> = {}) => ({
    prepared: unresolved, ownerUserId: "owner", cloudKey: "last30days" as string | null,
    hasSavedCopy: async () => false,
    skipReason: async (): Promise<string | null> => "too_large",
    publicRelease: async (): Promise<PreparedPublicRelease | null> => { lookups++; return githubRelease; },
    ...over,
  });
  const shared = { kind: "cloud", ownerUserId: "owner", skillKey: "last30days" };
  const resolved = { kind: "release" as const, ...libraryRelease };
  assert.deepEqual(await publicationForSyncedSkill(input({ prepared: resolved })), resolved);
  // The owner's synced copy comes first.
  assert.deepEqual(await publicationForSyncedSkill(input({ hasSavedCopy: async () => true })), { ...shared, fallback: "synced_ambiguous" });
  // Just waiting to sync (no lasting reason it can't): as before, view-only until the owner shares their copy.
  for (const skip of [null, "failed", "library", async () => { throw new Error("db"); }] as const) {
    const skipReason = typeof skip === "function" ? skip : async () => skip;
    assert.deepEqual(await publicationForSyncedSkill(input({ skipReason })), { ...shared, fallback: "synced_ambiguous" }, String(skip));
  }
  // No cloud key: nothing says it can't sync, so as before.
  assert.deepEqual(await publicationForSyncedSkill(input({ cloudKey: null })), unresolved);
  assert.equal(lookups, 0);
  // Can't sync for a lasting reason: its public version, with the truthful reason should it stay view-only.
  assert.deepEqual(await publicationForSyncedSkill(input()), { ...shared, fallback: "cloud_too_large", publicFallback: githubRelease });
  assert.deepEqual(await publicationForSyncedSkill(input({ skipReason: async () => "links" })),
    { ...shared, fallback: "synced_ambiguous", publicFallback: githubRelease });
  assert.deepEqual(await publicationForSyncedSkill(input({ skipReason: async () => "unreadable" })),
    { ...shared, fallback: "synced_ambiguous", publicFallback: githubRelease });
  assert.equal(lookups, 3);
  // No public version: too large to sync says so.
  assert.deepEqual(await publicationForSyncedSkill(input({ publicRelease: async () => null })), { ...shared, fallback: "cloud_too_large" });
  assert.deepEqual(await publicationForSyncedSkill(input({ publicRelease: async () => null, skipReason: async () => "links" })),
    { ...shared, fallback: "synced_ambiguous" });
});

test("the saved-copy and skip-reason reads ask about one key of one account", async () => {
  const queries: { sql: string; values?: unknown[] }[] = [];
  const db = (rows: unknown[]) => ({ query: async (sql: string, values?: unknown[]) => { queries.push({ sql, values }); return { rows }; } }) as never;
  assert.equal(await hasSavedCloudCopy(db([{}]), "u", "k"), true);
  assert.equal(await hasSavedCloudCopy(db([]), "u", "k"), false);
  assert.ok(queries.every(q => JSON.stringify(q.values) === '["u","k"]'));
  // The skill's own Mac's report decides: only that Mac's, and only while it's connected.
  assert.equal(await cloudSkipReasonOf(db([{ reason: "too_large" }]), "u", "k", "mac-1"), "too_large");
  assert.deepEqual(queries[2].values, ["u", "k", "mac-1"]);
  assert.match(queries[2].sql, /report\.device_id = \$3::uuid/);
  assert.match(queries[2].sql, /revoked_at IS NULL/);
  // That Mac's report doesn't list the key, or it sent none: not a lasting skip.
  assert.equal(await cloudSkipReasonOf(db([{ reason: null }]), "u", "k", "mac-1"), null);
  assert.equal(await cloudSkipReasonOf(db([]), "u", "k", "mac-1"), null);
  // A copy from a Mac too old to say which it is: no report to go by, so nothing is asked.
  const before = queries.length;
  assert.equal(await cloudSkipReasonOf(db([{ reason: "too_large" }]), "u", "k", null), null);
  assert.equal(queries.length, before);
});
