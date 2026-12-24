import assert from "node:assert/strict";
import test from "node:test";
import { runBatches } from "./run-batches.js";

test("batches carry on from each other until one reaches the end", async () => {
  const seen: (string | null)[] = [];
  const next: Record<string, string | null> = { start: "a", a: "b", b: null };
  assert.equal(await runBatches(async (cursor) => { seen.push(cursor); return next[cursor ?? "start"]; }, null, 100, () => 0), 3);
  assert.deepEqual(seen, [null, "a", "b"]);
});

test("no new batch starts once time is up, but every run does at least one", async () => {
  let clock = 0;
  const step = async () => { clock += 40; return "more"; };
  assert.equal(await runBatches(step, null, 100, () => clock), 3);
  assert.equal(await runBatches(step, "x", 100, () => clock), 1);
});

test("a failed batch stops the run", async () => {
  await assert.rejects(runBatches(async () => { throw new Error("down"); }, null, 100, () => 0), /down/);
});
