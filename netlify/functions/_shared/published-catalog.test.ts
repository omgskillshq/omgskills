import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createCatalogHintIdentityLoader,
  createLiveSkillIdsLoader,
  createPublishedCatalogIdentityLoader,
  createPublishedSkillsLoader,
  mirroredOriginalId,
  fetchPublishedCatalogIdentity,
  fetchPublishedSkills,
} from "./published-catalog.js";

type FixtureResponse = {
  body: unknown;
  status?: number;
};

function fixtureFetcher(fixtures: Record<string, FixtureResponse>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const fixture = fixtures[url];
    if (!fixture) {
      return new Response("missing fixture", { status: 404 });
    }
    return Response.json(fixture.body, { status: fixture.status ?? 200 });
  }) as typeof fetch;
}

test("loads published skills from the first available track", async () => {
  const manifestUrl = "https://example.test/crawl4/manifest.json";
  const skillsUrl = "https://example.test/crawl4/skills.json";
  const skills = await fetchPublishedSkills({
    tracks: [{ name: "crawl4", manifestUrl }],
    fetcher: fixtureFetcher({
      [manifestUrl]: { body: { skills: { path: "skills.json" } } },
      [skillsUrl]: { body: [{ id: "owner/repo:skill", name: "skill" }] },
    }),
  });

  assert.deepEqual(skills, [{ id: "owner/repo:skill", name: "skill" }]);
});

test("falls back as one unit instead of mixing skills and SHA history across tracks", async () => {
  const crawlManifest = "https://example.test/crawl4/manifest.json";
  const v2Manifest = "https://example.test/v2/manifest.json";
  const calls: string[] = [];
  const identity = await fetchPublishedCatalogIdentity({
    tracks: [
      { name: "crawl4", manifestUrl: crawlManifest },
      { name: "v2", manifestUrl: v2Manifest },
    ],
    fetcher: fixtureFetcher({
      [crawlManifest]: {
        body: {
          skills: { path: "skills.json" },
          shaHistory: { path: "sha-history.json" },
        },
      },
      "https://example.test/crawl4/skills.json": {
        body: [{ id: "crawl/repo:skill" }],
      },
      "https://example.test/crawl4/sha-history.json": {
        body: { error: "unavailable" },
        status: 500,
      },
      [v2Manifest]: {
        body: {
          skills: { path: "skills.json" },
          shaHistory: { path: "sha-history.json" },
        },
      },
      "https://example.test/v2/skills.json": {
        body: [{ id: "v2/repo:skill" }],
      },
      "https://example.test/v2/sha-history.json": {
        body: {
          version: 1,
          shaToSkillIds: { ["a".repeat(40)]: ["v2/repo:skill"] },
        },
      },
    }, calls),
  });

  assert.equal(identity.track, "v2");
  assert.deepEqual([...identity.liveSkillIds], ["v2/repo:skill"]);
  assert.deepEqual(identity.shaHistory?.shaToSkillIds["a".repeat(40)], ["v2/repo:skill"]);
  assert.ok(calls.includes("https://example.test/crawl4/skills.json"));
  assert.ok(calls.includes("https://example.test/v2/sha-history.json"));
});

test("rejects manifest assets that leave the manifest origin", async () => {
  await assert.rejects(
    fetchPublishedCatalogIdentity({
      tracks: [{ name: "crawl4", manifestUrl: "https://example.test/crawl4/manifest.json" }],
      fetcher: fixtureFetcher({
        "https://example.test/crawl4/manifest.json": {
          body: { skills: { path: "https://attacker.test/skills.json" } },
        },
      }),
    }),
    /identity unavailable/,
  );
});

test("briefly caches successful identity loads and retries after expiry", async () => {
  const manifestUrl = "https://example.test/crawl4/manifest.json";
  const calls: string[] = [];
  let now = 1_000;
  const load = createPublishedCatalogIdentityLoader({
    tracks: [{ name: "crawl4", manifestUrl }],
    fetcher: fixtureFetcher({
      [manifestUrl]: {
        body: {
          skills: { path: "skills.json" },
          shaHistory: { path: "sha-history.json" },
        },
      },
      "https://example.test/crawl4/skills.json": {
        body: [{ id: "owner/repo:skill" }],
      },
      "https://example.test/crawl4/sha-history.json": {
        body: { version: 1, shaToSkillIds: {} },
      },
    }, calls),
    now: () => now,
    cacheMs: 100,
  });

  await load();
  await load();
  assert.equal(calls.filter((url) => url === manifestUrl).length, 1);

  now += 101;
  await load();
  assert.equal(calls.filter((url) => url === manifestUrl).length, 2);
});

test("an old catalog is downloaded again only when its manifest changed", async () => {
  const manifestUrl = "https://example.test/crawl4/manifest.json";
  const fixtures: Record<string, FixtureResponse> = {
    [manifestUrl]: { body: { skills: { path: "skills-a.json" } } },
    "https://example.test/crawl4/skills-a.json": { body: [{ id: "owner/repo:a" }] },
    "https://example.test/crawl4/skills-b.json": { body: [{ id: "owner/repo:b" }] },
  };
  const calls: string[] = [];
  let now = 0;
  const load = createPublishedSkillsLoader({
    tracks: [{ name: "crawl4", manifestUrl }], fetcher: fixtureFetcher(fixtures, calls), now: () => now, cacheMs: 100,
  });
  const downloads = () => calls.filter((url) => url.includes("/skills-")).length;

  for (now of [0, 50, 200, 400, 600]) assert.deepEqual(await load(), [{ id: "owner/repo:a" }]);
  assert.equal(downloads(), 1);
  assert.equal(calls.length - downloads(), 4, "one manifest read per load and expiry");

  fixtures[manifestUrl] = { body: { skills: { path: "skills-b.json" } } };
  now = 800;
  assert.deepEqual(await Promise.all([load(), load()]), [[{ id: "owner/repo:b" }], [{ id: "owner/repo:b" }]]);
  assert.equal(downloads(), 2);
});

test("a catalog from a fallback track is replaced once the first track works again", async () => {
  const first = "https://example.test/crawl4/manifest.json";
  const second = "https://example.test/v2/manifest.json";
  const fixtures: Record<string, FixtureResponse> = {
    [first]: { body: { skills: { path: "skills.json" } } },
    [second]: { body: { skills: { path: "skills.json" } } },
    "https://example.test/v2/skills.json": { body: [{ id: "v2/repo" }] },
  };
  let now = 0;
  const load = createPublishedSkillsLoader({
    tracks: [{ name: "crawl4", manifestUrl: first }, { name: "v2", manifestUrl: second }],
    fetcher: fixtureFetcher(fixtures), now: () => now, cacheMs: 100,
  });
  assert.deepEqual(await load(), [{ id: "v2/repo" }]);
  // The first track's manifest is the same as before, but its skills can now be read.
  fixtures["https://example.test/crawl4/skills.json"] = { body: [{ id: "crawl/repo" }] };
  now = 200;
  assert.deepEqual(await load(), [{ id: "crawl/repo" }]);
  // A first manifest that can't be read keeps the good catalog instead of falling back.
  const firstManifest = fixtures[first];
  fixtures[first] = { body: null, status: 500 };
  now = 400;
  assert.deepEqual(await load(), [{ id: "crawl/repo" }]);
  // Once it can be read again, a new publish is picked up.
  fixtures[first] = { body: { ...(firstManifest.body as object), generatedAt: "later" } };
  fixtures["https://example.test/crawl4/skills.json"] = { body: [{ id: "crawl/new" }] };
  now = 600;
  assert.deepEqual(await load(), [{ id: "crawl/new" }]);
});

test("hint identity checks only the detail shards holding the hints, never the full skills asset", async () => {
  const manifestUrl = "https://example.test/crawl4/manifest.json";
  const live = "owner/repo:live";
  const bucket = (id: string) => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 2);
  const calls: string[] = [];
  const load = createCatalogHintIdentityLoader({
    tracks: [{ name: "crawl4", manifestUrl }],
    fetcher: fixtureFetcher({
      [manifestUrl]: { body: {
        skills: { path: "skills.json" },
        shaHistory: { path: "sha-history.json" },
        searchCatalog: { path: "search-catalog.json" },
      } },
      "https://example.test/crawl4/sha-history.json": { body: { version: 1, shaToSkillIds: { ["a".repeat(40)]: [live] } } },
      "https://example.test/crawl4/search-catalog.json": { body: { details: { path: "detail-index.json" } } },
      "https://example.test/crawl4/detail-index.json": { body: {
        partition: "sha256-first-byte",
        shards: { [bucket(live)]: { path: "details-live.json" } },
      } },
      "https://example.test/crawl4/details-live.json": { body: [{ id: live }] },
    }, calls),
  });

  const identity = await load([live, live, "owner/repo:removed"]);
  assert.deepEqual([...identity.liveSkillIds], [live]);
  assert.deepEqual(identity.shaHistory?.shaToSkillIds, { ["a".repeat(40)]: [live] });
  await load([live]);
  assert.equal(calls.filter((url) => url.endsWith("details-live.json")).length, 1, "shards are cached");
  assert.ok(!calls.some((url) => url.endsWith("skills.json")));
});

test("live skill IDs come from the detail shards alone, without SHA history or the skills asset", async () => {
  const manifestUrl = "https://example.test/crawl4/manifest.json";
  const live = "owner/repo:live";
  const bucket = (id: string) => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 2);
  const calls: string[] = [];
  const load = createLiveSkillIdsLoader({
    tracks: [{ name: "crawl4", manifestUrl }],
    fetcher: fixtureFetcher({
      [manifestUrl]: { body: {
        skills: { path: "skills.json" },
        shaHistory: { path: "sha-history.json" },
        searchCatalog: { path: "search-catalog.json" },
      } },
      "https://example.test/crawl4/search-catalog.json": { body: { details: { path: "detail-index.json" } } },
      "https://example.test/crawl4/detail-index.json": { body: {
        partition: "sha256-first-byte",
        shards: { [bucket(live)]: { path: "details-live.json" } },
      } },
      "https://example.test/crawl4/details-live.json": { body: [{ id: live }] },
    }, calls),
  });

  assert.deepEqual([...await load([live, live, "owner/repo:removed"])], [live]);
  assert.ok(!calls.some((url) => url.endsWith("sha-history.json") || url.endsWith("skills.json")));
});

test("a mirror's original is read from where the mirror keeps it", () => {
  assert.equal(mirroredOriginalId({ provenance_type: "mirrored", skill_md_path: "mirrors/repos/garrytan@gstack/plan-devex-review/SKILL.md" }), "garrytan/gstack:plan-devex-review");
  assert.equal(mirroredOriginalId({ provenance_type: "mirrored", skill_md_path: "repos/blader@humanizer/SKILL.md" }), "blader/humanizer");
  assert.equal(mirroredOriginalId({ provenance_type: "mirrored", skill_md_path: "skills/x/SKILL.md" }), null);
  assert.equal(mirroredOriginalId({ provenance_type: "original", skill_md_path: "mirrors/repos/a@b/x/SKILL.md" }), null);
});
