#!/usr/bin/env node

import { readFileSync } from "node:fs";

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
/** The crawl, the installs list and the backup run weekly. A failed week is retried by the next one, so alert at three weeks. */
export const MAX_AGE_HOURS = 21 * 24;
// Longer than the crawl's own 180-minute limit plus a wait for another deploy.
const stuckMaxMinutes = Number(process.env.STUCK_MAX_MINUTES ?? 240);
const checkedAt = new Date().toISOString();

/** GitHub's own hiccups (5xx, rate limits, dropped connections) are tried three times, so one can't raise a false alert. */
export async function fetchWithRetry(url, options, { fetchImpl = fetch, pauseMs = 5_000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const last = attempt === 3;
    try {
      const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(20_000) });
      if (last || !(response.status >= 500 || response.status === 429)) return response;
    } catch (error) {
      if (last) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs * attempt));
  }
}

async function github(path) {
  const response = await fetchWithRetry(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "omgskills-health-check",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${path} failed with ${response.status}`);
  }
  return response.json();
}

const jobsCache = new Map();

export function shadowCrawlFreshnessIssues(completedAt, nowMs = Date.now(), maxAgeHours = MAX_AGE_HOURS) {
  if (!completedAt) return ["No published shadow crawl found"];
  const ageHours = (nowMs - new Date(completedAt).getTime()) / 36e5;
  return ageHours > maxAgeHours ? [`library data is stale (${Math.floor(ageHours / 24)} days)`] : [];
}

export function databaseBackupIssues(latestSuccessAt, addedAt, nowMs = Date.now(), maxAgeHours = MAX_AGE_HOURS) {
  // Before the first success, count from when the job was added.
  const hours = (nowMs - new Date(latestSuccessAt ?? addedAt).getTime()) / 36e5;
  return hours > maxAgeHours ? [`no successful database backup for ${Math.floor(hours / 24)} days`] : [];
}

/** The installs list keeps its last good copy when skills.sh is down or flooded with spam; say so when that lasts. */
export function trendingFreshnessIssues(fetchedAt, nowMs = Date.now(), maxAgeHours = MAX_AGE_HOURS) {
  const hours = (nowMs - Date.parse(fetchedAt)) / 36e5;
  return hours <= maxAgeHours ? [] : [`Most installed list not refreshed ${Number.isFinite(hours) ? `for ${Math.floor(hours / 24)} days` : "(no fetch time)"}`];
}

function trendingFetchedAt() {
  try {
    return JSON.parse(readFileSync(new URL("../index/source-trending.json", import.meta.url), "utf8")).fetchedAt;
  } catch {
    return undefined;
  }
}

function section(status, details = {}, issues = []) {
  return {
    status,
    checkedAt,
    issues,
    ...details,
  };
}

function ok(details = {}) {
  return section("ok", details);
}

function degraded(issues, details = {}) {
  return section("degraded", details, issues);
}

const workflows = {
  shadowCrawler: "shadow-crawl-health.yml",
  databaseBackup: "db-backup.yml",
};

export const VERIFIED_DEPLOY_WORKFLOWS = [
  "content-reports.yml",
  "deploy-current-main.yml",
  "publish-collections.yml",
  "scrape.yml",
  "shadow-crawl-health.yml",
  "trending-intake.yml",
  "x-refresh.yml",
];

const shadowStageSteps = {
  crawl: "Run shadow crawl",
  publish: "Publish hosted v2 app data",
  // Follows the publication checks, so only a crawl whose data reached main counts as fresh.
  saved: "Commit if changed",
  // The shared production deploy succeeds only after structural and live manifest verification.
  verifiedDeploy: "Deploy site to Netlify",
};

async function workflowRuns(filename) {
  const payload = await github(`/repos/${repo}/actions/workflows/${filename}/runs?per_page=20`);
  return payload.workflow_runs ?? [];
}

async function jobsForRun(runId) {
  if (!jobsCache.has(runId)) {
    jobsCache.set(runId, github(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).then((payload) => payload.jobs ?? []));
  }
  return jobsCache.get(runId);
}

function latestSuccessfulStepAt(jobs, stepName) {
  let latest = null;
  for (const job of jobs) {
    for (const step of job.steps ?? []) {
      if (step.name !== stepName || step.conclusion !== "success" || !step.completed_at) continue;
      if (!latest || step.completed_at > latest) {
        latest = step.completed_at;
      }
    }
  }
  return latest;
}

export async function latestStageSuccess(runs, stepName, loadJobs = jobsForRun) {
  for (const run of runs) {
    const jobs = await loadJobs(run.id);
    const completedAt = latestSuccessfulStepAt(jobs, stepName);
    if (completedAt) {
      return {
        run,
        completedAt,
      };
    }
  }
  return null;
}

export function newestRunsFirst(runs) {
  return [...runs].sort((left, right) => {
    const leftAt = left.created_at ?? left.run_started_at ?? "";
    const rightAt = right.created_at ?? right.run_started_at ?? "";
    return rightAt.localeCompare(leftAt);
  });
}

export function stuckShadowWorkflowIssues(inProgressRuns, nowMs = Date.now(), maxMinutes = stuckMaxMinutes) {
  const issues = [];
  for (const run of inProgressRuns ?? []) {
    if (run.path?.endsWith(`/${workflows.shadowCrawler}`) === false && run.name !== "shadow-crawl-health") continue;
    const ageMinutes = (nowMs - new Date(run.run_started_at).getTime()) / 6e4;
    if (ageMinutes > maxMinutes) {
      issues.push(`workflow stuck: ${run.name} for ${Math.round(ageMinutes)}m`);
    }
  }
  return issues;
}

export function buildShadowCutoverState({ latestV2Publish, latestVerifiedDeploy, nowMs = Date.now(), maxAgeHours = MAX_AGE_HOURS }) {
  const issues = [];
  const publishAt = latestV2Publish?.completedAt ?? null;
  const verifiedDeployAt = latestVerifiedDeploy?.completedAt ?? null;

  if (!publishAt) issues.push("No successful v2 publish stage found");
  if (!verifiedDeployAt) {
    issues.push("No successful verified production deploy found");
  } else if (publishAt && verifiedDeployAt < publishAt && (nowMs - Date.parse(verifiedDeployAt)) / 36e5 > maxAgeHours) {
    // One failed deploy leaves the last good site up, and the next weekly deploy catches up.
    issues.push("No verified production deploy for three weeks");
  }

  return {
    issues,
    publishAt,
    deployAt: verifiedDeployAt,
    verifyAt: verifiedDeployAt,
    verifyConclusion: verifiedDeployAt ? "success" : null,
  };
}

async function main() {
  if (!repo || !token) {
    console.error("check-pipeline-health: missing GITHUB_REPOSITORY or GITHUB_TOKEN");
    process.exit(1);
  }

  const issues = [];
  const sections = {};

  const additionalDeployWorkflows = VERIFIED_DEPLOY_WORKFLOWS.filter(
    (filename) => filename !== workflows.shadowCrawler,
  );
  const [shadowRuns, inProgressRuns, databaseBackup, databaseBackups, ...additionalDeployRuns] = await Promise.all([
    workflowRuns(workflows.shadowCrawler),
    github(`/repos/${repo}/actions/runs?status=in_progress&per_page=100`),
    github(`/repos/${repo}/actions/workflows/${workflows.databaseBackup}`),
    github(`/repos/${repo}/actions/workflows/${workflows.databaseBackup}/runs?status=success&branch=main&per_page=1`),
    ...additionalDeployWorkflows.map((filename) => workflowRuns(filename)),
  ]);
  const latestShadowRun = shadowRuns[0] ?? null;
  const verifiedDeployRuns = newestRunsFirst([
    ...shadowRuns,
    ...additionalDeployRuns.flat(),
  ]);
  const [latestShadowCrawl, latestV2Publish, latestSavedCrawl, latestVerifiedDeploy] = await Promise.all([
    latestStageSuccess(shadowRuns, shadowStageSteps.crawl),
    latestStageSuccess(shadowRuns, shadowStageSteps.publish),
    latestStageSuccess(shadowRuns, shadowStageSteps.saved),
    latestStageSuccess(verifiedDeployRuns, shadowStageSteps.verifiedDeploy),
  ]);

  const crawlerIssues = shadowCrawlFreshnessIssues(latestSavedCrawl?.completedAt);

  crawlerIssues.push(...stuckShadowWorkflowIssues(inProgressRuns.workflow_runs ?? []));

  sections.crawlers = crawlerIssues.length
    ? degraded(crawlerIssues, {
        lastSuccessfulShadowRunAt: latestShadowCrawl?.completedAt ?? null,
        latestWorkflowConclusion: latestShadowRun?.conclusion ?? null,
      })
    : ok({
        lastSuccessfulShadowRunAt: latestShadowCrawl?.completedAt ?? null,
        latestWorkflowConclusion: latestShadowRun?.conclusion ?? null,
      });
  issues.push(...crawlerIssues.map((issue) => `crawlers: ${issue}`));

  const shadowCutover = buildShadowCutoverState({ latestV2Publish, latestVerifiedDeploy });
  const shadowIssues = shadowCutover.issues;

  sections.shadowCutover = shadowIssues.length
    ? degraded(shadowIssues, {
        lastSuccessfulV2PublishAt: shadowCutover.publishAt,
        lastSuccessfulDeployAt: shadowCutover.deployAt,
        lastSuccessfulLiveVerifyAt: shadowCutover.verifyAt,
        latestLiveVerifyConclusion: shadowCutover.verifyConclusion,
      })
    : ok({
        lastSuccessfulV2PublishAt: shadowCutover.publishAt,
        lastSuccessfulDeployAt: shadowCutover.deployAt,
        lastSuccessfulLiveVerifyAt: shadowCutover.verifyAt,
        latestLiveVerifyConclusion: shadowCutover.verifyConclusion,
      });
  issues.push(...shadowIssues.map((issue) => `shadowCutover: ${issue}`));

  issues.push(...databaseBackupIssues(databaseBackups.workflow_runs?.[0]?.run_started_at, databaseBackup.created_at)
    .map((issue) => `databaseBackup: ${issue}`));
  issues.push(...trendingFreshnessIssues(trendingFetchedAt()).map((issue) => `trending: ${issue}`));

  const status = issues.length === 0 ? "ok" : "degraded";
  const message = issues.length === 0 ? "All pipeline checks passed" : issues.join("; ");
  const result = {
    version: 2,
    status,
    message,
    checkedAt,
    sections,
    lastShadowCrawlerSuccessAt: latestShadowCrawl?.completedAt ?? null,
    lastV2PublishAt: latestV2Publish?.completedAt ?? null,
    lastV2DeployAt: latestVerifiedDeploy?.completedAt ?? null,
    lastLiveVerifyAt: latestVerifiedDeploy?.completedAt ?? null,
    latestShadowWorkflowConclusion: latestShadowRun?.conclusion ?? null,
  };

  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `health_status=${status}`,
      `health_message<<EOF`,
      message,
      `EOF`,
      `last_shadow_crawler_success_at=${latestShadowCrawl?.completedAt ?? ""}`,
      `last_v2_publish_at=${latestV2Publish?.completedAt ?? ""}`,
      `last_v2_deploy_at=${latestVerifiedDeploy?.completedAt ?? ""}`,
      `last_live_verify_at=${latestVerifiedDeploy?.completedAt ?? ""}`,
      `pipeline_health_json<<EOF`,
      JSON.stringify(result),
      `EOF`,
    ];
    await import("node:fs/promises").then((fs) => fs.appendFile(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n"));
  }

  console.log(JSON.stringify(result, null, 2));
  if (issues.length) {
    console.error(`check-pipeline-health: ${message}`);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`check-pipeline-health: ${error.message}`);
    process.exit(1);
  });
}
