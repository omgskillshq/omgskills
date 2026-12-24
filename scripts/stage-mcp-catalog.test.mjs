import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MCP_CATALOG_DIR, stageMcpCatalog } from "./stage-mcp-catalog.mjs";

const execute = promisify(execFile);
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), "mcp-catalog-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const asset = async (name, value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = `${name}-${sha256.slice(0, 12)}.json`;
    await writeFile(path.join(dataDir, file), bytes);
    return { path: file, sha256, bytes: bytes.length };
  };
  const manifest = value => writeFile(path.join(dataDir, "manifest.json"), JSON.stringify(value));
  return { dataDir, destinationDir: path.join(root, "out"), asset, manifest };
}

test("stages exactly the current catalog's search files and clears older ones", async context => {
  const { dataDir, destinationDir, asset, manifest } = await workspace(context);
  const search = await asset("search-skills", [1]);
  const details = await asset("skill-detail-index", [2]);
  const searchCatalog = await asset("search-catalog", { search, details });
  const trending = await asset("trending", [3]);
  await asset("search-skills", ["older"]);
  await manifest({ skills: await asset("skills", ["large"]), searchCatalog, trending });
  await mkdir(destinationDir);
  await writeFile(path.join(destinationDir, "search-skills-000000000000.json"), "old");

  const staged = await stageMcpCatalog({ dataDir, destinationDir });
  const expected = [searchCatalog, search, details, trending].map(ref => ref.path).sort();
  assert.deepEqual([...staged].sort(), expected);
  assert.deepEqual((await readdir(destinationDir)).sort(), expected);
});

test("a missing or altered catalog file stops the build", async context => {
  const { dataDir, destinationDir, asset, manifest } = await workspace(context);
  const search = await asset("search-skills", [1]);
  await manifest({ searchCatalog: await asset("search-catalog", { search }) });
  await writeFile(path.join(dataDir, search.path), "[9]");
  await assert.rejects(stageMcpCatalog({ dataDir, destinationDir }), /does not match its hash/);
  await rm(path.join(dataDir, search.path));
  await assert.rejects(stageMcpCatalog({ dataDir, destinationDir }), /ENOENT/);
});

// Runs in its own process: loads the packaged function with a stand-in for the network that
// serves the published files and records what was asked for.
const runPackaged = `
  const [entry, data, gold] = process.argv.slice(1);
  const { readFile } = await import("node:fs/promises");
  const requested = [];
  globalThis.fetch = async input => {
    const url = String(input);
    requested.push(url);
    const site = "https://omgskills.com/data/";
    if (!url.startsWith(site) && !url.endsWith("/gold-basket.json")) throw new Error("Unexpected request: " + url);
    return new Response(await readFile(url.startsWith(site) ? data + "/" + url.slice(site.length) : gold));
  };
  const loaded = await import(entry);
  const handler = typeof loaded.default === "function" ? loaded.default : loaded.default.default;
  const response = await handler(new Request("https://example.test/mcp", { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_skills", arguments: { query: "figma", limit: 3 } } }),
  }), { waitUntil() {} });
  const body = await response.json();
  process.stdout.write("RESULT" + JSON.stringify({ status: response.status, failed: !!body.error || !!body.result?.isError, requested }));
`;

test("the packaged MCP servers carry the catalog, and a search downloads only the manifest", async context => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mcp-package-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const staged = (await stageMcpCatalog()).sort();
  // Netlify's own packager with the real netlify.toml, as `netlify deploy --build` runs it.
  const cli = createRequire(createRequire(import.meta.url).resolve("netlify-cli/package.json"));
  const [{ zipFunction }, { resolveConfig }] = await Promise.all(["@netlify/zip-it-and-ship-it", "@netlify/config"]
    .map(name => import(pathToFileURL(cli.resolve(name)).href)));
  const { config } = await resolveConfig({ cwd: repoRoot, repositoryRoot: repoRoot, offline: true, mode: "cli", env: {} });
  const settings = Object.fromEntries(Object.entries(config.functions).map(([name, value]) => [name, {
    nodeBundler: value.node_bundler, includedFiles: value.included_files, includedFilesBasePath: repoRoot, nodeVersion: "22",
  }]));
  await Promise.all(["omgskills-mcp", "library-mcp"].map(async name => {
    await zipFunction(path.join(repoRoot, "netlify", "functions", `${name}.mts`), root,
      { archiveFormat: "none", basePath: repoRoot, repositoryRoot: repoRoot, config: settings });
    assert.deepEqual((await readdir(path.join(root, name, MCP_CATALOG_DIR))).sort(), staged, name);
  }));

  const packaged = path.join(root, "omgskills-mcp");
  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", runPackaged,
    pathToFileURL(path.join(packaged, "netlify", "functions", "omgskills-mcp.mjs")).href,
    path.join(repoRoot, "site", "data"), path.join(repoRoot, "index", "gold-basket.json"),
  ], { cwd: root, env: { PATH: process.env.PATH, LAMBDA_TASK_ROOT: packaged }, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.slice(stdout.indexOf("RESULT") + "RESULT".length));
  assert.equal(result.status, 200);
  assert.equal(result.failed, false);
  assert.deepEqual(result.requested.filter(url => url.startsWith("https://omgskills.com/")),
    ["https://omgskills.com/data/crawl4/manifest.json"]);
});
