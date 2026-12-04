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
  // Nothing usable: no remote, another host, credentials, a path out of the repository.
  for (const skill of [{}, { githubUrl: null }, { githubUrl: "https://gitlab.com/o/r" }, { githubUrl: "https://me:token@github.com/o/r" },
    { githubUrl: "http://github.com/o/r" }, { githubUrl: "https://github.com/o/r/tree/main" }, { githubUrl: "not a url" },
    { githubUrl: "https://github.com/o/r", gitRelativePath: "../x" }, { githubUrl: "https://github.com/o/r", gitRelativePath: "a//b" }]) {
    assert.equal(syncedSkillGithubUrl(skill), null, JSON.stringify(skill));
  }
});

test("a synced skill's public version is the library skill when the library lists its SKILL.md, else its GitHub folder", async () => {
  const source = { githubUrl: "https://github.com/mvanhorn/last30days", gitRelativePath: "skills/last30days" };
  const seen: string[] = [];
  const deps = {
    validate: async (url: string) => { seen.push(url); return validated(url); },
    resolveCatalog: async (id: string) => { assert.equal(id, "mvanhorn/last30days:last30days"); return libraryRelease; },
    resolveGithub: async () => githubRelease,
  };
  assert.deepEqual(await resolveSyncedPublicRelease(source,
    { ...deps, loadIdentity: async () => identity(["mvanhorn/last30days:last30days"]) }), libraryRelease);
  assert.deepEqual(seen, ["https://github.com/mvanhorn/last30days/blob/HEAD/skills/last30days/SKILL.md"]);
  assert.deepEqual(await resolveSyncedPublicRelease(source, { ...deps, loadIdentity: async () => identity([]) }), githubRelease);
  // The catalog can't be read, or the library's release can't be resolved: its GitHub folder.
  assert.deepEqual(await resolveSyncedPublicRelease(source,
    { ...deps, loadIdentity: async () => { throw new Error("down"); } }), githubRelease);
  assert.deepEqual(await resolveSyncedPublicRelease(source, { ...deps, loadIdentity: async () => identity(["mvanhorn/last30days:last30days"]),
    resolveCatalog: async () => { throw new Error("skill changed"); } }), githubRelease);
});

test("a synced skill with no public version, or one that can't be read now, has none (never an error)", async () => {
  const source = { githubUrl: "https://github.com/o/r", gitRelativePath: "x" };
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

test("adding a synced skill: library release, else the owner's saved copy, else its public version, else a truthful reason", async () => {
  const unresolved = { kind: "metadata_only" as const, reason: "synced_ambiguous" };
  const calls: string[] = [];
  const input = (over: Partial<Parameters<typeof publicationForSyncedSkill>[0]> = {}) => ({
    prepared: unresolved, ownerUserId: "owner", cloudKey: "last30days" as string | null,
    hasSavedCopy: async (key: string) => { calls.push(`saved:${key}`); return false; },
    skipReason: async (key: string): Promise<string | null> => { calls.push(`skip:${key}`); return null; },
    publicRelease: async (): Promise<PreparedPublicRelease | null> => { calls.push("public"); return githubRelease; },
    ...over,
  });
  const resolved = { kind: "release" as const, ...libraryRelease };
  assert.deepEqual(await publicationForSyncedSkill(input({ prepared: resolved })), resolved);
  assert.equal(calls.length, 0);
  // The owner's synced copy comes first; no public lookup.
  assert.deepEqual(await publicationForSyncedSkill(input({ hasSavedCopy: async () => true })),
    { kind: "cloud", ownerUserId: "owner", skillKey: "last30days", fallback: "synced_ambiguous" });
  assert.ok(!calls.includes("public"));
  assert.deepEqual(await publicationForSyncedSkill(input()),
    { kind: "cloud", ownerUserId: "owner", skillKey: "last30days", fallback: "synced_ambiguous", publicFallback: githubRelease });
  assert.deepEqual(await publicationForSyncedSkill(input({ cloudKey: null })), { kind: "release", ...githubRelease });
  assert.deepEqual(await publicationForSyncedSkill(input({ cloudKey: null, publicRelease: async () => null })), unresolved);
  // No public version: too large to sync when its Mac said so, else the reason it had.
  assert.deepEqual(await publicationForSyncedSkill(input({ publicRelease: async () => null, skipReason: async () => "too_large" })),
    { kind: "cloud", ownerUserId: "owner", skillKey: "last30days", fallback: "cloud_too_large" });
  assert.deepEqual(await publicationForSyncedSkill(input({ publicRelease: async () => null, skipReason: async () => "links" })),
    { kind: "cloud", ownerUserId: "owner", skillKey: "last30days", fallback: "synced_ambiguous" });
  assert.deepEqual(await publicationForSyncedSkill(input({ publicRelease: async () => null, skipReason: async () => { throw new Error("db"); } })),
    { kind: "cloud", ownerUserId: "owner", skillKey: "last30days", fallback: "synced_ambiguous" });
});

test("the saved-copy and skip-reason reads ask about one key of one account", async () => {
  const queries: { sql: string; values?: unknown[] }[] = [];
  const db = (rows: unknown[]) => ({ query: async (sql: string, values?: unknown[]) => { queries.push({ sql, values }); return { rows }; } }) as never;
  assert.equal(await hasSavedCloudCopy(db([{}]), "u", "k"), true);
  assert.equal(await hasSavedCloudCopy(db([]), "u", "k"), false);
  assert.equal(await cloudSkipReasonOf(db([{ reason: "too_large" }]), "u", "k"), "too_large");
  assert.equal(await cloudSkipReasonOf(db([]), "u", "k"), null);
  assert.ok(queries.every(q => JSON.stringify(q.values) === '["u","k"]'));
  // A disconnected Mac's report doesn't count, and the newest report wins.
  assert.match(queries[2].sql, /revoked_at IS NULL/);
  assert.match(queries[2].sql, /ORDER BY report\.reported_at DESC/);
});
