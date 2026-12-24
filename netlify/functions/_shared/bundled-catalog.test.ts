import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { catalogFixture } from "../../../mcp/test/search-catalog-fixture.js";
import { createBundledCatalogFetcher } from "./bundled-catalog.js";
import { createCompactMcpLibraryLoader } from "./compact-mcp-library.js";

async function directoryFor(context: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "bundled-catalog-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("only packaged files of the first track are read locally", async context => {
  const directory = await directoryFor(context);
  await writeFile(path.join(directory, "search-skills-0123456789ab.json"), "[\"local\"]");
  await writeFile(path.join(directory, "manifest.json"), "[\"local\"]");
  const asked: string[] = [];
  const read = createBundledCatalogFetcher({ directory, manifestUrl: "https://catalog.test/data/crawl4/manifest.json",
    fetcher: async input => { asked.push(String(input)); return new Response("[\"network\"]"); } });

  assert.deepEqual(await (await read("https://catalog.test/data/crawl4/search-skills-0123456789ab.json")).json(), ["local"]);
  assert.deepEqual(asked, []);
  const network = [
    "https://catalog.test/data/crawl4/manifest.json",
    "https://catalog.test/data/crawl4/search-skills-ffffffffffff.json",
    "https://catalog.test/data/v2/search-skills-0123456789ab.json",
    "https://other.test/data/crawl4/search-skills-0123456789ab.json",
    "https://catalog.test/data/crawl4/../search-skills-0123456789ab.json",
  ];
  for (const url of network) assert.deepEqual(await (await read(url)).json(), ["network"], url);
  assert.deepEqual(asked, network);
});

test("a server started from its package downloads only what was published after its deploy", async context => {
  const directory = await directoryFor(context);
  const f = catalogFixture(context);
  const loader = (from: string) => {
    f.requested.length = 0;
    return createCompactMcpLibraryLoader({ ...f.options, tracks: [{ name: "test", manifestUrl: f.url }],
      fetcher: createBundledCatalogFetcher({ directory: from, manifestUrl: f.url, fetcher: f.fetcher }) });
  };
  const searches = () => f.requested.filter(url => url.includes("search-skills-")).length;

  // Nothing packaged (or a newer publish): works as before, over the network.
  const downloaded = await loader(directory).get();
  assert.equal(searches(), 1);

  for (const [url, bytes] of f.files) if (url.startsWith(new URL(".", f.url).href)) await writeFile(path.join(directory, path.basename(url)), bytes);
  const packaged = await loader(directory).get();
  assert.equal(searches(), 0);
  assert.equal(packaged.skillCount, downloaded.skillCount);
  assert.equal(packaged.library.version, downloaded.library.version);
});
