import { readFile } from "node:fs/promises";
import path from "node:path";
import { fetchWithTimeout, productionMcpTracks } from "./mcp-library.js";

// Matches MCP_CATALOG_DIR in scripts/stage-mcp-catalog.mjs and `included_files` in netlify.toml.
const bundledDirectory = () => path.join(process.env.LAMBDA_TASK_ROOT || process.cwd(), "dist", "mcp-catalog");
const hashedAsset = /^[a-z]+(?:-[a-z]+)*-[0-9a-f]{12}\.json$/;

/**
 * Reads the first track's catalog files from this function's own package, so a new copy of the
 * function doesn't download them from the site. File names carry their content hash, so a packaged
 * file is the published one. Everything else, including the manifest that says which files are
 * current and any file published after this deploy, is fetched as usual.
 */
export function createBundledCatalogFetcher({
  fetcher = fetchWithTimeout,
  manifestUrl = productionMcpTracks[0].manifestUrl,
  directory = bundledDirectory(),
}: { fetcher?: typeof fetch; manifestUrl?: string; directory?: string } = {}): typeof fetch {
  const base = new URL(".", manifestUrl).href;
  return async (input, init) => {
    const url = String(input);
    const name = url.startsWith(base) ? url.slice(base.length) : "";
    if (hashedAsset.test(name)) {
      const bytes = await readFile(path.join(directory, name)).catch(() => null);
      if (bytes) return new Response(bytes, { headers: { "content-type": "application/json" } });
    }
    return fetcher(input, init);
  };
}
