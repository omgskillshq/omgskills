import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { historyText, parseSetHistory } from "../src/app/unified/SetHistory";

const at = "2026-11-30T12:00:00.000Z";

test("a Set's history is read entry by entry and said in a sentence", () => {
  const entries = parseSetHistory({ entries: [
    { id: "1", at, event: "update_approved", skill: "notes", policy: null, by: "you" },
    { id: "2", at, event: "update_auto", skill: "draft", policy: null, by: null },
    { id: "3", at, event: "policy_changed", skill: null, policy: "frozen", by: "you" },
    { id: "4", at, event: "update_approved", skill: "notes", policy: null, by: null },
    { id: "5", at, event: "policy_changed", skill: null, policy: "auto", by: "Ada" },
    { id: "6", at, event: "library_linked", skill: "a/notes", policy: null, by: null },
  ] });
  assert.ok(entries);
  assert.deepEqual(entries.map(historyText), [
    "You updated notes",
    "draft updated automatically",
    "You set updates to Frozen",
    "Someone updated notes",
    "Ada set updates to Auto-update",
    "a/notes switched to the library's version",
  ]);
});

test("a history that isn't one is refused whole", () => {
  assert.equal(parseSetHistory(null), null);
  assert.equal(parseSetHistory({}), null);
  assert.equal(parseSetHistory({ entries: [{ id: "1", at, event: "deleted", skill: "x", policy: null, by: null }] }), null);
  assert.equal(parseSetHistory({ entries: [{ id: "1", at, event: "policy_changed", skill: null, policy: "sometimes", by: null }] }), null);
  assert.equal(parseSetHistory({ entries: [{ id: "1", at, event: "update_auto", skill: null, policy: null, by: null }] }), null);
  assert.equal(parseSetHistory({ entries: [{ id: "1", at: "soon", event: "update_auto", skill: "x", policy: null, by: null }] }), null);
  assert.deepEqual(parseSetHistory({ entries: [] }), []);
});

test("the Set's options menu opens its history, for the owner only", () => {
  const app = readFileSync(new URL("../src/app/unified/UnifiedApp.tsx", import.meta.url), "utf8");
  assert.match(app, /management\.history && <MenuItem icon=\{History\} onSelect=\{\(\) => management\.history!\(set\)\}>Update history<\/MenuItem>/);
  const manage = readFileSync(new URL("../src/integration/unified/useManagement.tsx", import.meta.url), "utf8");
  assert.match(manage, /set\.role === "owner" && !set\.isFavorites\) show\(\{ kind: "history", set \}\)/);
});
