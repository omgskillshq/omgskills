import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

// The check lives in verify-web-library-pages.mjs, which runs the verifier when imported.
const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const source = readFileSync(path.join(repoRoot, "scripts/verify-web-library-pages.mjs"), "utf8");
const start = source.indexOf("const aiCatalogServerVersions");
const end = source.indexOf("function verifyHomepageTrustMetadata(");
assert.ok(start > 0 && end > start, "ai-catalog version check not found");
const verifyAiCatalogVersions = new Function("readFileSync", "path", "repoRoot",
  `${source.slice(start, end)}; return verifyAiCatalogVersions;`)(readFileSync, path, repoRoot);
const catalog = JSON.parse(readFileSync(path.join(repoRoot, "site/.well-known/ai-catalog.json"), "utf8"));

test("ai-catalog.json states the versions the MCP servers report", () => {
  assert.doesNotThrow(() => verifyAiCatalogVersions(catalog, "ai-catalog.json"));
});

test("a stale version fails the build check", () => {
  const stale = structuredClone(catalog);
  stale.entries.find((entry) => entry.identifier === "urn:air:omgskills.com:mcp:catalog").data.version = "0.0.1";
  assert.throws(() => verifyAiCatalogVersions(stale, "ai-catalog.json"), /reports \d+\.\d+\.\d+/);
  const missing = { entries: catalog.entries.filter((entry) => !entry.identifier.endsWith(":my-skills")) };
  assert.throws(() => verifyAiCatalogVersions(missing, "ai-catalog.json"), /missing urn:air:omgskills.com:mcp:my-skills/);
});

test("an unreadable server source fails instead of passing", () => {
  assert.throws(() => verifyAiCatalogVersions(catalog, "ai-catalog.json", () => "no version here"), /could not read the server version/);
});
