import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  fetchWithRetry,
  buildShadowCutoverState,
  databaseBackupIssues,
  MAX_AGE_HOURS,
  latestStageSuccess,
  newestRunsFirst,
  shadowCrawlFreshnessIssues,
  stuckShadowWorkflowIssues,
  trendingFreshnessIssues,
  VERIFIED_DEPLOY_WORKFLOWS,
} from "./check-pipeline-health.mjs";

const run = (id, status = "completed") => ({ id, status });
const stage = (id, completedAt) => ({ run: run(id), completedAt });

const now = Date.parse("2026-12-24T12:00:00Z");
const daysAgo = (days) => new Date(now - days * 864e5).toISOString();

test("a missed week or two is not an alert; three weeks is", () => {
  assert.equal(MAX_AGE_HOURS, 504);
  for (const check of [
    (at) => shadowCrawlFreshnessIssues(at, now),
    (at) => databaseBackupIssues(at, daysAgo(90), now),
    (at) => trendingFreshnessIssues(at, now),
  ]) {
    for (const days of [1, 7.5, 14.5, 20.9]) assert.deepEqual(check(daysAgo(days)), []);
  }
  assert.deepEqual(shadowCrawlFreshnessIssues(daysAgo(21.5), now), ["library data is stale (21 days)"]);
  assert.deepEqual(databaseBackupIssues(daysAgo(22), daysAgo(90), now), ["no successful database backup for 22 days"]);
  assert.deepEqual(trendingFreshnessIssues(daysAgo(30), now), ["Most installed list not refreshed for 30 days"]);
});

test("data that never arrived is an alert", () => {
  assert.deepEqual(shadowCrawlFreshnessIssues(null, now), ["No published shadow crawl found"]);
  assert.deepEqual(trendingFreshnessIssues(undefined, now), ["Most installed list not refreshed (no fetch time)"]);
  // The backup counts from when its job was added.
  assert.deepEqual(databaseBackupIssues(undefined, daysAgo(3), now), []);
  assert.deepEqual(databaseBackupIssues(undefined, daysAgo(25), now), ["no successful database backup for 25 days"]);
});

test("a failed deploy is an alert only once the live site is three weeks old", () => {
  const state = (publishDays, deployDays) => buildShadowCutoverState({
    latestV2Publish: stage(2, daysAgo(publishDays)),
    latestVerifiedDeploy: deployDays === null ? null : stage(1, daysAgo(deployDays)),
    nowMs: now,
  });
  assert.deepEqual(state(1, 0.9).issues, []);
  assert.equal(state(1, 0.9).deployAt, daysAgo(0.9));
  assert.deepEqual(state(1, 8).issues, []);
  assert.deepEqual(state(1, 22).issues, ["No verified production deploy for three weeks"]);
  assert.deepEqual(state(1, null).issues, ["No successful verified production deploy found"]);
});

test("stuck shadow crawl still degrades crawler section", () => {
  const issues = stuckShadowWorkflowIssues(
    [
      {
        name: "shadow-crawl-health",
        path: ".github/workflows/shadow-crawl-health.yml",
        run_started_at: "2026-07-09T08:00:00.000Z",
      },
    ],
    new Date("2026-07-09T13:00:00.000Z").getTime(),
  );

  assert.deepEqual(issues, ["workflow stuck: shadow-crawl-health for 300m"]);
});

test("uses a newer guarded deploy from another workflow", async () => {
  const shadowRun = { id: 1, created_at: "2026-08-17T10:00:00.000Z" };
  const otherRun = { id: 2, created_at: "2026-08-17T11:00:00.000Z" };
  const jobs = new Map([
    [
      1,
      [{ steps: [{ name: "Deploy site to Netlify", conclusion: "failure", completed_at: null }] }],
    ],
    [
      2,
      [{
        steps: [{
          name: "Deploy site to Netlify",
          conclusion: "success",
          completed_at: "2026-08-17T11:05:00.000Z",
        }],
      }],
    ],
  ]);

  const result = await latestStageSuccess(
    newestRunsFirst([shadowRun, otherRun]),
    "Deploy site to Netlify",
    async (runId) => jobs.get(runId) ?? [],
  );

  assert.equal(result.run.id, 2);
  assert.equal(result.completedAt, "2026-08-17T11:05:00.000Z");
});

test("health recognizes every guarded production deploy path", () => {
  assert.deepEqual(VERIFIED_DEPLOY_WORKFLOWS, [
    "content-reports.yml",
    "deploy-current-main.yml",
    "publish-collections.yml",
    "scrape.yml",
    "shadow-crawl-health.yml",
    "trending-intake.yml",
    "x-refresh.yml",
  ]);
});

test("every workflow that deploys production counts as a verified deploy", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  const deploying = readdirSync(dir)
    .filter((name) => name.endsWith(".yml"))
    .filter((name) => /name: Deploy site to Netlify\b/.test(readFileSync(new URL(name, dir), "utf8")))
    .sort();
  assert.deepEqual(deploying, [...VERIFIED_DEPLOY_WORKFLOWS].sort());
});

test("a GitHub hiccup is tried again; a lasting failure and a plain 404 are not hidden", async () => {
  const run = async (...answers) => {
    let calls = 0;
    const fetchImpl = async () => {
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      return { status: answer };
    };
    const result = await fetchWithRetry("https://example.test", {}, { fetchImpl, pauseMs: 0 }).then((response) => response.status, (error) => error.message);
    return [result, calls];
  };
  assert.deepEqual(await run(502, new Error("reset"), 200), [200, 3]);
  assert.deepEqual(await run(502, 502, 502), [502, 3]);
  assert.deepEqual(await run(new Error("a"), new Error("b"), new Error("c")), ["c", 3]);
  assert.deepEqual(await run(404), [404, 1]);
});
