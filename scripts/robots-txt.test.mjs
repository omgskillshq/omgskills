import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const robots = readFileSync(new URL("../site/robots.txt", import.meta.url), "utf8");
const rules = (name) => robots.split("\n").map((line) => line.trim())
  .filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
  .map((line) => line.slice(name.length + 1).trim());

// Google renders skill pages with the app, so blocking anything a page draws from (the app, its
// data files, the README call) would hide that content from search.
test("robots.txt blocks only the safety badge call", () => {
  assert.deepEqual(rules("User-agent"), ["*"]);
  assert.deepEqual(rules("Disallow"), ["/api/skill-review"]);
  for (const needed of ["/", "/library/", "/app/", "/data/", "/api/public/skill-readme", "/catalog-skill-urls.json"]) {
    assert.ok(!rules("Disallow").some((rule) => needed.startsWith(rule)), `${needed} must stay crawlable`);
  }
});

test("robots.txt lists both sitemaps", () => {
  assert.deepEqual(rules("Sitemap"), ["https://omgskills.com/sitemap.xml", "https://omgskills.com/sitemap-groups.xml"]);
});
