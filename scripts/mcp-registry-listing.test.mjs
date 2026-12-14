import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const server = JSON.parse(read("mcp/server.json"));
const workflow = read(".github/workflows/publish-mcp-registry.yml");

test("MCP Registry listing matches the registry's rules", () => {
  assert.equal(server.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
  // GitHub OIDC from this repo grants only the io.github.omgskillshq namespace.
  assert.match(server.name, /^io\.github\.omgskillshq\/[a-zA-Z0-9._-]+$/);
  assert.ok(server.description.length >= 1 && server.description.length <= 100, "description is 1-100 characters");
  assert.ok(server.title.length <= 100);
  assert.deepEqual(server.remotes, [{ type: "streamable-http", url: "https://omgskills.com/mcp" }]);
  assert.equal(server.packages, undefined);
  for (const icon of server.icons) assert.match(icon.src, /^https:\/\//);
});

test("listing version is the hosted server's version", () => {
  const serverVersion = read("mcp/src/server.ts").match(/export const serverVersion = "([^"]+)"/)?.[1];
  assert.ok(serverVersion);
  assert.equal(server.version, serverVersion);
});

test("publish workflow uses OIDC, a verified pinned publisher and this file", () => {
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+/);
  assert.match(workflow, /cosign verify-blob/);
  assert.match(workflow, /mcp-publisher login github-oidc/);
  assert.match(workflow, /mcp-publisher publish mcp\/server\.json/);
  assert.match(workflow, /paths:\n\s+- "mcp\/server\.json"/);
  assert.doesNotMatch(workflow, /secrets\./);
});
