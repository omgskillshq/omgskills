import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setFetch } from "../dist/http.js";
import { setSleep } from "../dist/auth.js";
import { gitObjectSha, validateSkillManifest } from "../dist/skill-package.js";

export const ORIGIN = "https://omgskills.test";

/** A fresh home and config folder, and the site pointed at a fake. */
export async function sandbox(agents = [".claude", ".codex"]) {
  const base = await mkdtemp(path.join(os.tmpdir(), "omgskills-cli-"));
  const home = path.join(base, "home");
  const { mkdir } = await import("node:fs/promises");
  for (const agent of agents) await mkdir(path.join(home, agent), { recursive: true });
  process.env.OMGSKILLS_HOME = home;
  process.env.OMGSKILLS_CONFIG_DIR = path.join(base, "config");
  process.env.OMGSKILLS_ORIGIN = ORIGIN;
  process.env.OMGSKILLS_NO_BROWSER = "1";
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  setSleep(async () => {});
  return { base, home, config: path.join(base, "config") };
}

/** A skill as GitHub would hold it: files with git hashes, and the tree hash they add up to. */
export function makeSkill(files) {
  const entries = Object.entries(files).map(([file, text]) => {
    const data = Buffer.from(text);
    return { path: file, mode: "100644", data, blobSha: gitObjectSha("blob", data), byteSize: data.length };
  });
  const { treeSha, skillMdSha } = validateSkillManifest(entries);
  const commitSha = gitObjectSha("blob", Buffer.from(`commit for ${treeSha}`));
  return { entries, coordinates: { commitSha, treeSha, skillMdSha } };
}

export function ndjson(skill) {
  return [
    JSON.stringify({ type: "omgskills.skill_package", version: 1, sourceId: "s", releaseId: "r", coordinates: skill.coordinates, fileCount: skill.entries.length }),
    ...skill.entries.map((entry) => JSON.stringify({ type: "file", path: entry.path, mode: entry.mode, blobSha: entry.blobSha, data: entry.data.toString("base64") })),
    JSON.stringify({ type: "end" })
  ].join("\n") + "\n";
}

/**
 * A fake network. `routes` maps "METHOD url" (or a function) to a handler returning a Response; every request
 * is recorded. GitHub routes for a skill come from `github(repo, root, skill)`.
 */
export function fakeNetwork(routes = {}) {
  const calls = [];
  const fetcher = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body, headers: init.headers ?? {} });
    const handler = routes[`${method} ${url}`];
    if (!handler) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "content-type": "application/json" } });
    return handler({ url, method, body, headers: init.headers ?? {} });
  };
  setFetch(fetcher);
  return { calls, routes };
}

export const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export function github(routes, repo, root, skill, options = {}) {
  routes[`GET https://api.github.com/repos/${repo}/git/trees/${skill.coordinates.treeSha}?recursive=1`] = () => json({
    sha: skill.coordinates.treeSha,
    truncated: false,
    tree: skill.entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: entry.blobSha, size: entry.byteSize }))
  });
  for (const entry of skill.entries) {
    const prefix = root === "." ? "" : `${root}/`;
    routes[`GET https://raw.githubusercontent.com/${repo}/${skill.coordinates.commitSha}/${prefix}${entry.path}`] = () =>
      new Response(options.tamper?.[entry.path] ?? entry.data);
  }
}
