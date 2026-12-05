import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UnsyncedInstructions, unsyncedInstructionsText } from "../src/app/unified/SkillReadme";

test("a skill with no synced copy is asked to turn on sync only when sync is off for it", () => {
  assert.equal(unsyncedInstructionsText("off"), "Turn on sync to read this skill's instructions here.");
  for (const status of ["too_large", "links", "review", "unreadable", "failed", "waiting", "confirmed", "excluded", "set", null, undefined] as const) {
    assert.doesNotMatch(unsyncedInstructionsText(status), /Turn on sync/, String(status));
  }
});

test("the panel says the real reason a skill's instructions aren't here", () => {
  assert.equal(unsyncedInstructionsText("too_large"), "Too large to sync, so its instructions can't be read here.");
  assert.equal(unsyncedInstructionsText("links"), "Uses files outside its folder, so its instructions can't be read here.");
  assert.equal(unsyncedInstructionsText("review"), "Needs review, so its instructions can't be read here.");
  assert.equal(unsyncedInstructionsText("excluded"), "You left this skill out of sync, so its instructions can't be read here.");
  assert.equal(unsyncedInstructionsText("waiting"), "Not synced yet, so its instructions can't be read here.");
  // Sync's state not loaded: no promise either way.
  assert.equal(unsyncedInstructionsText(undefined), "Its instructions haven't synced, so they can't be read here.");
});

test("a skill with a public source links to it on GitHub", () => {
  const html = renderToStaticMarkup(createElement(UnsyncedInstructions,
    { status: "too_large", githubUrl: "https://github.com/mvanhorn/last30days" }));
  assert.match(html, /Too large to sync, so its instructions can&#x27;t be read here\./);
  assert.match(html, /href="https:\/\/github.com\/mvanhorn\/last30days"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>View on GitHub/);
  const local = renderToStaticMarkup(createElement(UnsyncedInstructions, { status: "off", githubUrl: null }));
  assert.match(local, /Turn on sync/);
  assert.doesNotMatch(local, /View on GitHub/);
});
