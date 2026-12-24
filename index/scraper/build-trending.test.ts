import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshSourceTrending } from "./build-source-trending.js";
import {
  isGitHubLookupFailure,
  isUnsafeTrendingShrink,
  refreshOptionalSourceSnapshot,
  spreadTrendingByRepo,
} from "./build-trending.js";

test("invalid optional source snapshot keeps its last-good bytes without blocking legacy trending", async t => {
  const dir = mkdtempSync(join(tmpdir(), "trending-optional-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputPath = join(dir, "source-trending.json");
  const policy = { blockedRepos: [], blockedOwners: [], catalogRepos: [], suppressedIds: [] };
  const good = { source: "owner/repo", skillId: "skill", name: "skill", installs: 25 };
  await refreshSourceTrending({ entries: [good], skills: [], policy, outputPath, now: () => "2026-11-09T10:00:00Z" });
  const before = readFileSync(outputPath);
  const warnings: string[] = [];
  await refreshOptionalSourceSnapshot(() => refreshSourceTrending({ entries: [good, { ...good, source: "bad source" }],
    skills: [], policy, outputPath, now: () => "2026-11-10T10:00:00Z" }), message => warnings.push(message));
  assert.deepEqual(readFileSync(outputPath), before);
  assert.match(warnings[0] ?? "", /optional-source-unavailable.*source Trending snapshot.*Invalid/);
});

test("shrink guard remains active during a ranking-board transition", () => {
  assert.equal(isUnsafeTrendingShrink(275, 192), false);
  assert.equal(isUnsafeTrendingShrink(275, 0), true);
  assert.equal(isUnsafeTrendingShrink(275, 137), true);
});

test("trending keeps two skills per repo at the top and moves the rest below", () => {
  const ids = ["a/r:1", "a/r:2", "a/r:3", "b/r:1", "A/R:4", "c/r:1", "b/r:2", "b/r:3"];
  const spread = spreadTrendingByRepo(ids.map((id, index) => ({
    id,
    source_rank: index + 10,
    trending_rank: index + 10,
  })));
  assert.deepEqual(spread.map((entry) => entry.id),
    ["a/r:1", "a/r:2", "b/r:1", "c/r:1", "b/r:2", "a/r:3", "A/R:4", "b/r:3"]);
  assert.deepEqual(spread.map((entry) => entry.trending_rank), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(spread.map((entry) => entry.source_rank), [10, 11, 13, 15, 16, 12, 14, 17]);
});

test("failed GitHub lookups are told apart from a spammed board", () => {
  // 300 before, 100 kept: 50 failed lookups could have kept it at half, 49 could not.
  assert.equal(isGitHubLookupFailure(300, 100, 50), true);
  assert.equal(isGitHubLookupFailure(300, 100, 49), false);
  assert.equal(isGitHubLookupFailure(300, 100, 0), false);
});
