import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The title helpers live inside build-web-library.mjs, which builds the whole site when imported.
const source = readFileSync(new URL("./build-web-library.mjs", import.meta.url), "utf8");
const start = source.indexOf("function skillAuthor(");
const end = source.indexOf("function profileMetaDescription(");
assert.ok(start > 0 && end > start, "skill title helpers not found");
const helpers = new Function(
  "normalizeText",
  "rawDescriptionForSkill",
  "shortText",
  "normalizedCreatorHandle",
  `${source.slice(start, end)}; return { skillTitle, skillMetaDescription };`,
)(
  (value) => String(value || "").replace(/\s+/g, " ").trim(),
  (skill) => skill.description || "",
  (value, length) => (value.length > length ? `${value.slice(0, length - 3)}...` : value),
  (value) => String(value || "").trim().toLowerCase(),
);

const creators = new Map([
  ["planetscale", "PlanetScale"],
  ["brightdata", "Bright Data"],
  ["chakra-ui", "Chakra UI"],
  ["neondatabase", "Neon"],
  ["oracle", "Oracle"],
  ["openai", "OpenAI"],
  ["stackhawk", "StackHawk, Inc."],
  ["jfrog", "JFrog Ltd."],
  ["olostep", "Olostep Dev - web scraping, crawling, and search API for AI"],
]);
const title = (name, handle) => helpers.skillTitle({ name, author_handle: handle }, creators);

test("skill titles read as words and name the creator once", () => {
  assert.equal(title("planetscale-pscale-cli-automation", "planetscale"), "PlanetScale pscale CLI automation skill for Claude Code & Codex | omgskills");
  assert.equal(title("bright-data-best-practices", "brightdata"), "Bright Data best practices skill for Claude Code & Codex | omgskills");
  assert.equal(title("postgres-best-practices", "neondatabase"), "Postgres best practices: Neon skill for Claude Code & Codex | omgskills");
  assert.equal(title("db", "oracle"), "DB: Oracle skill for Claude Code & Codex | omgskills");
  assert.equal(title("skill-creator", "openai"), "Skill creator: OpenAI skill for Claude Code & Codex | omgskills");
  assert.equal(title("stackhawk-api", "stackhawk"), "StackHawk API skill for Claude Code & Codex | omgskills");
  assert.equal(title("artifactory", "jfrog"), "Artifactory: JFrog skill for Claude Code & Codex | omgskills");
  assert.equal(title("scrape", "olostep"), "Scrape: Olostep Dev skill for Claude Code & Codex | omgskills");
});

test("a skill named after its creator, or with a written name, is not repeated", () => {
  assert.equal(title("chakra-ui", "chakra-ui"), "Chakra UI skill for Claude Code & Codex | omgskills");
  assert.equal(title("PlanetScale CLI", "planetscale"), "PlanetScale CLI skill for Claude Code & Codex | omgskills");
  assert.equal(title("Release Notes", "someone"), "Release Notes: someone skill for Claude Code & Codex | omgskills");
  // Whole words only: a written name that merely starts with the same letters still names the creator.
  assert.equal(title("Planet tools", "planetscale"), "Planet tools: PlanetScale skill for Claude Code & Codex | omgskills");
});

test("the meta description uses the readable name and creator", () => {
  const description = helpers.skillMetaDescription({ name: "planetscale-pscale-cli-automation", author_handle: "planetscale", description: "Use the pscale CLI." }, creators);
  assert.equal(description, "Use the pscale CLI. Install PlanetScale pscale CLI automation, a Claude Code and Codex skill by PlanetScale, from the omgskills library.");
  const bare = helpers.skillMetaDescription({ name: "postgres-best-practices", author_handle: "neondatabase" }, creators);
  assert.doesNotMatch(bare, /postgres-best-practices/);
  assert.match(bare, /^Install and use Postgres best practices with Claude Code or Codex\./);
});
