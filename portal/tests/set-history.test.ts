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
    { id: "7", at, event: "item_added", skill: "draft", policy: null, by: "Ada" },
    { id: "8", at, event: "item_removed", skill: "draft", policy: null, by: "you" },
    { id: "9", at, event: "policy_changed", skill: null, policy: "auto", by: null },
    { id: "10", at, event: "public_linked", skill: "last30days", policy: null, by: null },
  ] });
  assert.ok(entries);
  assert.deepEqual(entries.map(historyText), [
    "You updated notes",
    "draft updated automatically",
    "You set updates to Keep current versions",
    "Someone updated notes",
    "Ada set updates to Automatic",
    "a/notes switched to the library's version",
    "Ada added draft",
    "You took out draft",
    // omgskills switched the Set to Automatic (no person).
    "Updates set to Automatic",
    // A skill from the owner's Mac that couldn't sync, now installing from GitHub.
    "last30days now installs from its public GitHub source",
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
  assert.match(app, /management\.history && <MenuItem icon=\{History\} onSelect=\{\(\) => management\.history!\(set\)\}>Set history<\/MenuItem>/);
  const manage = readFileSync(new URL("../src/integration/unified/useManagement.tsx", import.meta.url), "utf8");
  assert.match(manage, /set\.role === "owner" && !set\.isFavorites\) show\(\{ kind: "history", set \}\)/);
});

test("a contributor's adds go in by saved copy or as library skills; anything else is refused before saving", async () => {
  const { contributorAddable } = await import("../src/integration/unified/set-adds");
  const skill = (fields: Record<string, unknown>) => ({ key: String(fields.name), name: String(fields.name), description: "", author: "", tags: [], ...fields }) as never;
  assert.deepEqual(contributorAddable([
    skill({ name: "notes", cloudKey: "notes", installed: { id: "x" } }),
    skill({ name: "lib", catalogId: "a/b:lib", installed: { id: "y" } }),
  ]), { skills: [], catalogIds: ["a/b:lib"], saved: [{ key: "notes", name: "notes" }] });
  // An installed skill goes in by its saved copy (the picker gives it the key).
  assert.deepEqual(contributorAddable([skill({ name: "mine", cloudKey: "mine", installed: { id: "w", sourceSkills: [] } })]).saved,
    [{ key: "mine", name: "mine" }]);
  assert.throws(() => contributorAddable([skill({ name: "local", installed: { id: "z", sourceSkills: [] } })]), /isn't saved to My skills/);
});
