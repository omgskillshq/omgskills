// Bundles the container server into one file the image runs, with our rules' version set to a
// hash of the rules and the code that reports them, so any change gives a new version and a re-scan.
// Also writes the list of scanners in that file, so the Worker can give it without waking the container.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const hash = createHash("sha256");
for (const file of [
  "../../netlify/functions/_shared/skill-scan.ts",
  "../container/src/scanners/omg-rules.ts",
  "../src/protocol.ts"
]) {
  hash.update(await readFile(here(file)));
}
const version = `1-${hash.digest("hex").slice(0, 12)}`;

const server = here("../container/dist/server.mjs");
await build({
  entryPoints: [here("../container/src/server.ts")],
  outfile: server,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  define: { OMG_RULES_VERSION: JSON.stringify(version) },
  logLevel: "warning"
});

// Read from the built file itself, so the list can't differ from what the image runs.
const { imageScanners, scannerInfo } = await import(pathToFileURL(server).href);
const list = scannerInfo(imageScanners);
await writeFile(here("../container/dist/scanners.json"), `${JSON.stringify(list)}\n`);
console.log(list.map((item) => `${item.scanner} ${item.version}`).join(", "));
