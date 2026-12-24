import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(".github/workflows/pipeline-health.yml", "utf8");

test("health can inspect current workflow activity", () => {
  assert.match(workflow, /permissions:\n\s+actions: read/);
});

test("health checks cannot enter the shared writer queue", () => {
  assert.match(workflow, /health:\n\s+concurrency:\n\s+group: pipeline-health-check-/);
  assert.match(workflow, /group: pipeline-health-check-[^\n]+\n\s+cancel-in-progress: true/);
});

test("health checks run once a day and never publish the site", () => {
  assert.deepEqual([...workflow.matchAll(/cron: "([^"]+)"/g)].map(match => match[1]), ["30 8 * * *"]);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow, /deploy:production|NETLIFY_AUTH_TOKEN|contents: write/);
});

test("every other deploy can still restore a recent health snapshot", () => {
  assert.match(workflow, /pipeline-health-snapshot-[\s\S]*?retention-days: 7/);
});

test("health snapshots survive advisory GitHub issue failures", () => {
  const upload = workflow.indexOf("name: Upload generated health snapshot");
  const updateIssue = workflow.indexOf("name: Update health issue on failure");
  const closeIssue = workflow.indexOf("name: Close health issue on recovery");

  assert.ok(upload !== -1 && upload < updateIssue && updateIssue < closeIssue);
  assert.match(
    workflow,
    /name: Update health issue on failure\n\s+if:[^\n]+\n\s+continue-on-error: true/,
  );
  assert.match(
    workflow,
    /name: Close health issue on recovery\n\s+if:[^\n]+\n\s+continue-on-error: true/,
  );
});
