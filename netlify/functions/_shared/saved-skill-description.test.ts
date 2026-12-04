import assert from "node:assert/strict";
import test from "node:test";
import { CloudStoreError } from "./cloud-store.js";
import { backfillSavedSkillDescriptions, fillSavedSkillDescription, savedSkillMdDescription } from "./saved-skill-description.js";

const sha = "a".repeat(40);
const row = (sourceId: string, blobSha: string | null = sha) => ({ sourceId, userId: "u1", releaseId: `r-${sourceId}`, blobSha, storageKey: null });

function fakeDb(rows: ReturnType<typeof row>[]) {
  const updates: unknown[][] = [];
  return {
    updates,
    query: async (sql: string, params: unknown[]) => {
      if (sql.trim().startsWith("UPDATE")) { updates.push(params); return { rows: [] }; }
      return { rows };
    }
  };
}

test("the description is SKILL.md's, read the way the Mac reads it", () => {
  assert.equal(savedSkillMdDescription("---\nname: x\ndescription: Does   a thing.\n---\nBody"), "Does a thing.");
  assert.equal(savedSkillMdDescription("no header"), "");
  assert.equal(savedSkillMdDescription("---\nname: x\n---\n"), "");
});

test("after a save, the saved version's description is stored, guarded by that version", async () => {
  const db = fakeDb([row("s1")]);
  await fillSavedSkillDescription(db as never, () => ({ get: async () => Buffer.from("---\nname: x\ndescription: Hello\n---\n") }), { userId: "u1", skillKey: "k" });
  assert.deepEqual(db.updates, [["s1", "r-s1", "Hello"]]);
});

test("a save never fails because the description couldn't be read", async () => {
  const db = fakeDb([row("s1")]);
  await fillSavedSkillDescription(db as never, () => { throw new Error("store not configured"); }, { userId: "u1", skillKey: "k" });
  assert.deepEqual(db.updates, []);
});

test("hourly: a missing file or no SKILL.md is checked as empty; storage down stops the run", async () => {
  const db = fakeDb([row("s1"), row("s2", null), row("s3"), row("s4")]);
  let calls = 0;
  const store = { get: async () => {
    calls++;
    if (calls === 1) throw new CloudStoreError("not_found", "gone");
    if (calls === 2) return Buffer.from("---\nname: x\ndescription: Two\n---\n");
    throw new CloudStoreError("unavailable", "down");
  } };
  await assert.rejects(backfillSavedSkillDescriptions(db as never, store, { deadline: Date.now() + 10_000 }), /down/);
  assert.deepEqual(db.updates, [["s1", "r-s1", ""], ["s2", "r-s2", ""], ["s3", "r-s3", "Two"]]);
});

test("a slow store never holds up the save's answer", async () => {
  const db = fakeDb([row("s1")]);
  const started = Date.now();
  await fillSavedSkillDescription(db as never, () => ({ get: () => new Promise<Buffer>(() => {}) }), { userId: "u1", skillKey: "k" }, 50);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(db.updates, []);
});

test("hourly: a slow read stops the run at its deadline", async () => {
  const db = fakeDb([row("s1"), row("s2")]);
  const started = Date.now();
  await assert.rejects(backfillSavedSkillDescriptions(db as never, { get: () => new Promise<Buffer>(() => {}) }, { deadline: Date.now() + 50 }), /timed out/);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(db.updates, []);
});
