import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCheapTriggeredRefreshSelection,
  buildWeeklyCheapCheckRepos,
  CHEAP_TRIGGERED_REFRESH_LIMIT,
  markRepoMissingCheapCheck,
  mergePriorShadowRepoTimestamps,
  repoMetaLooksChanged,
  CHEAP_CHECK_EVERY_WEEK,
  CHEAP_CHECK_WEEKS,
  cheapCheckTarget,
} from "./rolling-refresh.js";
import type { ShadowRepoIndex, ShadowRepoIndexEntry } from "./types.js";

function repo(overrides: Partial<ShadowRepoIndexEntry> & Pick<ShadowRepoIndexEntry, "repo" | "stars">): ShadowRepoIndexEntry {
  const { repo: repoName, stars, ...rest } = overrides;
  return {
    repo: repoName,
    repoUrl: `https://github.com/${repoName}`,
    state: "library",
    discoveredSources: ["baseline"],
    skillIds: [`${repoName}:skill`],
    skillCount: 1,
    stars,
    lastSeenAt: "2026-06-02T00:00:00Z",
    lastRefreshedAt: "2026-06-02T00:00:00Z",
    lastCheapCheckedAt: null,
    lastObservedRepoUpdatedAt: null,
    trustSignals: [],
    promotionReasons: [],
    staleOrInvalidState: null,
    isTrustedVendor: false,
    isTrustedCreator: false,
    isGoldBasketRepo: false,
    topSkillId: `${repoName}:skill`,
    topSkillStars: stars,
    ...rest,
  };
}

function repoIndex(repos: ShadowRepoIndexEntry[]): ShadowRepoIndex {
  return {
    generatedAt: "2026-06-02T00:00:00Z",
    repoCount: repos.length,
    repos,
  };
}

test("mergePriorShadowRepoTimestamps preserves prior timestamps when current values are rebuilt defaults", () => {
  const current = repoIndex([
    repo({ repo: "owner/kept", stars: 10, lastSeenAt: "2026-06-10T00:00:00Z", lastRefreshedAt: "2026-06-10T00:00:00Z" }),
    repo({ repo: "owner/overlay", stars: 10, lastSeenAt: "2026-06-05T00:00:00Z", lastRefreshedAt: "2026-06-06T00:00:00Z", lastCheapCheckedAt: "2026-06-07T00:00:00Z", lastObservedRepoUpdatedAt: "2026-06-08T00:00:00Z" }),
    repo({ repo: "owner/new", stars: 10, lastSeenAt: "2026-06-10T00:00:00Z", lastRefreshedAt: "2026-06-10T00:00:00Z" }),
  ]);
  const prior = repoIndex([
    repo({ repo: "owner/kept", stars: 10, lastSeenAt: "2026-05-01T00:00:00Z", lastRefreshedAt: "2026-05-02T00:00:00Z", lastCheapCheckedAt: "2026-05-03T00:00:00Z", lastObservedRepoUpdatedAt: "2026-05-04T00:00:00Z" }),
    repo({ repo: "owner/overlay", stars: 10, lastSeenAt: "2026-05-03T00:00:00Z", lastRefreshedAt: "2026-05-04T00:00:00Z", lastCheapCheckedAt: "2026-05-05T00:00:00Z", lastObservedRepoUpdatedAt: "2026-05-06T00:00:00Z" }),
  ]);

  mergePriorShadowRepoTimestamps(current, prior, "2026-06-10T00:00:00Z");

  assert.equal(current.repos[0]?.lastSeenAt, "2026-05-01T00:00:00Z");
  assert.equal(current.repos[0]?.lastRefreshedAt, "2026-05-02T00:00:00Z");
  assert.equal(current.repos[0]?.lastCheapCheckedAt, "2026-05-03T00:00:00Z");
  assert.equal(current.repos[0]?.lastObservedRepoUpdatedAt, "2026-05-04T00:00:00Z");
  assert.equal(current.repos[1]?.lastCheapCheckedAt, "2026-06-07T00:00:00Z");
  assert.equal(current.repos[1]?.lastObservedRepoUpdatedAt, "2026-06-08T00:00:00Z");
  assert.equal(current.repos[2]?.lastCheapCheckedAt, null);
  assert.equal(current.repos[2]?.lastObservedRepoUpdatedAt, null);
});

const SUNDAY = Date.parse("2027-01-03T06:17:00Z");
const WEEK = 7 * 24 * 60 * 60 * 1000;

test("the top repos are checked every week and the rest take turns, wherever in its start window a run begins", () => {
  const daily = [repo({ repo: "owner/daily", stars: 100_000, state: "core" })];
  const index = repoIndex([
    daily[0],
    ...Array.from({ length: CHEAP_CHECK_EVERY_WEEK + 1000 }, (_, i) => repo({ repo: `owner${i}/repo-${i}`, stars: 50_000 - i })),
  ]);
  const top = index.repos.slice(1, CHEAP_CHECK_EVERY_WEEK + 1).map((entry) => entry.repo);
  const turns = new Map<string, number>();
  for (let week = 0; week < CHEAP_CHECK_WEEKS; week++) {
    const lateStart = (week % 8) * 60 * 60 * 1000;
    const selected = buildWeeklyCheapCheckRepos("combined", index, daily, SUNDAY + week * WEEK + lateStart).map((entry) => entry.repo);
    assert.deepEqual(selected.slice(0, CHEAP_CHECK_EVERY_WEEK), top);
    assert.equal(selected.includes("owner/daily"), false);
    assert.ok(Math.abs(selected.length - cheapCheckTarget(index.repos.length - 1)) < 40, String(selected.length));
    for (const name of selected.slice(CHEAP_CHECK_EVERY_WEEK)) turns.set(name, (turns.get(name) ?? 0) + 1);
  }
  assert.equal(turns.size, 1000);
  assert.ok([...turns.values()].every((count) => count === 1));
  assert.deepEqual(buildWeeklyCheapCheckRepos("fast", index, daily, SUNDAY), []);
});

test("cheapCheckTarget counts every top repo and a tenth of the rest", () => {
  assert.equal(cheapCheckTarget(0), 0);
  assert.equal(cheapCheckTarget(CHEAP_CHECK_EVERY_WEEK), CHEAP_CHECK_EVERY_WEEK);
  assert.equal(cheapCheckTarget(CHEAP_CHECK_EVERY_WEEK + 1001), CHEAP_CHECK_EVERY_WEEK + 101);
});

test("buildWeeklyCheapCheckRepos sorts by state, stars, repo, whatever check dates are saved", () => {
  const index = repoIndex([
    repo({ repo: "owner/library", stars: 200, state: "library" }),
    repo({ repo: "owner/core-b", stars: 60, state: "core", lastCheapCheckedAt: "2026-05-02T00:00:00Z" }),
    repo({ repo: "owner/core-a", stars: 60, state: "core" }),
    repo({ repo: "owner/rising", stars: 90, state: "rising", lastCheapCheckedAt: "2026-05-01T00:00:00Z" }),
    repo({ repo: "owner/core-top", stars: 100, state: "core" }),
  ]);
  assert.deepEqual(buildWeeklyCheapCheckRepos("combined", index, [], SUNDAY).map((entry) => entry.repo),
    ["owner/core-top", "owner/core-a", "owner/core-b", "owner/rising", "owner/library"]);
});

test("buildWeeklyCheapCheckRepos skips repos without persisted refreshable skills", () => {
  const index = repoIndex([
    repo({ repo: "owner/no-skill", stars: 10, skillIds: [], topSkillId: null }),
    repo({ repo: "owner/has-skill", stars: 9 }),
    repo({ repo: "owner/has-skill-2", stars: 8 }),
    repo({ repo: "owner/has-skill-3", stars: 7 }),
    repo({ repo: "owner/has-skill-4", stars: 6 }),
    repo({ repo: "owner/has-skill-5", stars: 5 }),
  ]);

  const selected = buildWeeklyCheapCheckRepos("combined", index, [], SUNDAY);
  assert.equal(selected.some((entry) => entry.repo === "owner/no-skill"), false);
  assert.equal(selected.length, 5);
});

test("buildWeeklyCheapCheckRepos excludes repo-missing quarantined repos from weekly coverage", () => {
  const index = repoIndex([
    repo({
      repo: "owner/repo-missing",
      stars: 100,
      staleOrInvalidState: { reason: "repoMissing", observedRepoUpdatedAt: "" },
    }),
    repo({
      repo: "owner/skill-file-missing",
      stars: 90,
      staleOrInvalidState: { reason: "skillFileMissing", observedRepoUpdatedAt: "2026-06-04T00:00:00Z" },
    }),
    ...Array.from({ length: 4 }, (_, i) => repo({ repo: `owner/eligible-${i}`, stars: 50 - i })),
  ]);

  const selected = buildWeeklyCheapCheckRepos("combined", index, [], SUNDAY);
  assert.equal(selected.some((entry) => entry.repo === "owner/repo-missing"), false);
  assert.equal(selected.length, 5);
  assert.equal(selected[0]?.repo, "owner/skill-file-missing");
});

test("markRepoMissingCheapCheck stores minimal quarantine state", () => {
  const entry = repo({ repo: "owner/missing", stars: 10 });

  markRepoMissingCheapCheck(entry, "2026-06-04T12:00:00Z");

  assert.equal(entry.lastCheapCheckedAt, "2026-06-04T12:00:00Z");
  assert.deepEqual(entry.staleOrInvalidState, {
    reason: "repoMissing",
    observedRepoUpdatedAt: "",
  });
  assert.equal(entry.lastObservedRepoUpdatedAt, null);
});

test("repoMetaLooksChanged compares repo lastUpdated against persisted skill last_updated", () => {
  assert.equal(repoMetaLooksChanged("2026-06-03T00:00:00Z", "2026-06-02T00:00:00Z"), true);
  assert.equal(repoMetaLooksChanged("2026-06-02T00:00:00Z", "2026-06-02T00:00:00Z"), false);
  assert.equal(repoMetaLooksChanged("bad", "2026-06-02T00:00:00Z"), false);
});

test("buildCheapTriggeredRefreshSelection caps changed repos", () => {
  const changed = Array.from({ length: CHEAP_TRIGGERED_REFRESH_LIMIT + 5 }, (_, i) =>
    repo({ repo: `owner/repo-${String(i).padStart(3, "0")}`, stars: i }),
  );

  const selection = buildCheapTriggeredRefreshSelection(changed);

  assert.equal(selection.selected.length, CHEAP_TRIGGERED_REFRESH_LIMIT);
  assert.equal(selection.deferred.length, 5);
});

test("buildCheapTriggeredRefreshSelection orders by state, stars, oldest refresh, repo", () => {
  const selection = buildCheapTriggeredRefreshSelection(
    [
      repo({ repo: "owner/library-high", stars: 1000, state: "library", lastRefreshedAt: "2026-06-01T00:00:00Z" }),
      repo({ repo: "owner/rising-low", stars: 1, state: "rising", lastRefreshedAt: "2026-06-01T00:00:00Z" }),
      repo({ repo: "owner/core-new", stars: 50, state: "core", lastRefreshedAt: "2026-06-02T00:00:00Z" }),
      repo({ repo: "owner/core-old-b", stars: 50, state: "core", lastRefreshedAt: "2026-06-01T00:00:00Z" }),
      repo({ repo: "owner/core-old-a", stars: 50, state: "core", lastRefreshedAt: "2026-06-01T00:00:00Z" }),
      repo({ repo: "owner/core-high", stars: 100, state: "core", lastRefreshedAt: "2026-06-03T00:00:00Z" }),
    ],
    10,
  );

  assert.deepEqual(selection.selected.map((entry) => entry.repo), [
    "owner/core-high",
    "owner/core-old-a",
    "owner/core-old-b",
    "owner/core-new",
    "owner/rising-low",
    "owner/library-high",
  ]);
});

test("deferred changed repos can retain prior observed update while selected repos advance", () => {
  const selected = repo({
    repo: "owner/selected",
    stars: 100,
    lastObservedRepoUpdatedAt: "2026-06-01T00:00:00Z",
  });
  const deferred = repo({
    repo: "owner/deferred",
    stars: 1,
    lastObservedRepoUpdatedAt: "2026-06-01T00:00:00Z",
  });

  const selection = buildCheapTriggeredRefreshSelection([deferred, selected], 1);
  selection.selected[0]!.lastObservedRepoUpdatedAt = "2026-06-03T00:00:00Z";

  assert.equal(selection.selected[0]?.repo, "owner/selected");
  assert.equal(selected.lastObservedRepoUpdatedAt, "2026-06-03T00:00:00Z");
  assert.equal(deferred.lastObservedRepoUpdatedAt, "2026-06-01T00:00:00Z");
});
