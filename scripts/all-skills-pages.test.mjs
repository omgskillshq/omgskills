import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The helpers live inside build-web-library.mjs, which builds the whole site when imported.
const source = readFileSync(new URL("./build-web-library.mjs", import.meta.url), "utf8");
const slice = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start > 0 && end > start, `${from} not found`);
  return source.slice(start, end);
};
const helpers = new Function(
  `${slice("const libraryIndexSkillLimit", "const agentWhenToUse")}
  ${slice("function allSkillsPager(", "function renderAllSkillsPage(")}
  return { libraryIndexSkillLimit, allSkillsPageSize, allSkillsPath, allSkillsPager, allSkillsTitle };`,
)();

test("/library/ lists a capped number of skills and links to the full list", () => {
  // Googlebot reads only the first 2 MB of HTML; at ~850 bytes a card, 300 cards stay far below it.
  assert.ok(helpers.libraryIndexSkillLimit * 850 < 1_000_000);
  assert.ok(helpers.allSkillsPageSize * 850 < 1_000_000);
  const index = slice("function renderSkillsIndexPage(", "function allSkillsPager(");
  assert.match(index, /skills\.slice\(0, libraryIndexSkillLimit\)/);
  assert.match(index, /allSkillsLink\(skills\.length\)/);
  assert.match(index, /title: "Claude & Codex agent skills directory: browse and install \| omgskills"/);
});

test("All skills pages live outside /library/ so the app never takes them over", () => {
  assert.equal(helpers.allSkillsPath(1), "/all-skills/");
  assert.equal(helpers.allSkillsPath(2), "/all-skills/2/");
  assert.ok(!helpers.allSkillsPath(3).startsWith("/library/"));
  assert.match(source, /const generatedDirs = \[[^\]]*"all-skills"/);
});

test("each page links to every page, with previous and next", () => {
  const first = helpers.allSkillsPager(1, 3);
  assert.match(first, /<span aria-current="page">1<\/span>/);
  assert.match(first, /href="\/all-skills\/2\/">2</);
  assert.match(first, /rel="next" href="\/all-skills\/2\/"/);
  assert.doesNotMatch(first, /rel="prev"/);
  const last = helpers.allSkillsPager(3, 3);
  assert.match(last, /rel="prev" href="\/all-skills\/2\/"/);
  assert.match(last, /href="\/all-skills\/">1</);
  assert.doesNotMatch(last, /rel="next"/);
  assert.equal(helpers.allSkillsPager(1, 1), "");
});

test("page titles stay distinct", () => {
  assert.equal(helpers.allSkillsTitle(1, 8), "All agent skills for Claude & Codex | omgskills");
  assert.equal(helpers.allSkillsTitle(2, 8), "All agent skills for Claude & Codex, page 2 of 8 | omgskills");
});
