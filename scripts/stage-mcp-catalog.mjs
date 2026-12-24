#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

// Packaged with the MCP functions by `included_files` in netlify.toml, and read by
// netlify/functions/_shared/bundled-catalog.ts. Outside dist/netlify-site, so it isn't published.
export const MCP_CATALOG_DIR = "dist/mcp-catalog";

/**
 * Copies the search files of the Crawl 4 catalog being deployed, so the MCP functions read them
 * from their own package instead of downloading them from the site each time a new copy starts.
 */
export async function stageMcpCatalog({
  dataDir = path.join(repoRoot, "site", "data", "crawl4"),
  destinationDir = path.join(repoRoot, MCP_CATALOG_DIR),
} = {}) {
  await rm(destinationDir, { recursive: true, force: true });
  await mkdir(destinationDir, { recursive: true });
  const staged = [];
  async function stage(reference) {
    if (path.basename(reference.path) !== reference.path) throw new Error(`Unexpected catalog file path: ${reference.path}`);
    const bytes = await readFile(path.join(dataDir, reference.path));
    if (createHash("sha256").update(bytes).digest("hex") !== reference.sha256) {
      throw new Error(`Catalog file does not match its hash: ${reference.path}`);
    }
    await writeFile(path.join(destinationDir, reference.path), bytes);
    staged.push(reference.path);
    return bytes;
  }

  const manifest = JSON.parse(await readFile(path.join(dataDir, "manifest.json"), "utf8"));
  // Without a search catalog the MCP server reads the full skills file, as published.
  if (!manifest.searchCatalog) return staged;
  const descriptor = JSON.parse((await stage(manifest.searchCatalog)).toString("utf8"));
  for (const reference of [descriptor.search, descriptor.details, descriptor.ranking, descriptor.installable, manifest.trending]) {
    if (reference) await stage(reference);
  }
  return staged;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const staged = await stageMcpCatalog();
  console.log(`MCP catalog files staged: ${staged.length}`);
}
