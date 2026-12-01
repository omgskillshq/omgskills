import { HttpError, request, UserError } from "./http.js";
import {
  gitObjectSha,
  STANDARD_SKILL_PACKAGE_LIMITS,
  SkillPackageValidationError,
  validateSkillManifest,
  validateSkillPackage,
  type SkillPackage,
  type SkillPackageCoordinates,
  type SkillPackageEntry
} from "./skill-package.js";

export type { SkillPackage, SkillPackageCoordinates } from "./skill-package.js";

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;

type TreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };

function githubHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  // Optional: someone downloading a lot from one network can lift GitHub's hourly limit with their own token.
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function githubFailure(error: HttpError): Error {
  if (error.status === 403 || error.status === 429) {
    return new UserError("GitHub is limiting downloads from this network right now. Try again in a while.");
  }
  if (error.status === 404) return new UserError("This skill's files aren't on GitHub anymore.");
  return new UserError(`GitHub answered ${error.status}. Try again.`);
}

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}

/**
 * A public skill exactly as pinned: the file list comes from GitHub's tree at the pinned tree hash (checked by
 * recomputing it), and every file's bytes are checked against its git hash. Nothing unpinned is ever used.
 */
export async function fetchGitHubPackage(repository: string, root: string, coordinates: SkillPackageCoordinates): Promise<SkillPackage> {
  const { commitSha, treeSha, skillMdSha } = coordinates;
  if (!REPOSITORY.test(repository) || ![commitSha, treeSha, skillMdSha].every((sha) => SHA.test(sha))) {
    throw new UserError("This skill's source details look wrong, so it wasn't installed.");
  }
  const rootParts = root === "." || root === "" ? [] : root.split("/");
  if (rootParts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || part.includes("\\"))) {
    throw new UserError("This skill's source details look wrong, so it wasn't installed.");
  }
  const [owner, repo] = repository.split("/");
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${treeSha}?recursive=1`;
  const treeResponse = await request(treeUrl, { headers: githubHeaders(), limit: 8 * 1024 * 1024 });
  if (treeResponse.status !== 200) throw githubFailure(new HttpError(treeResponse.status, "tree"));
  let tree: { sha?: string; truncated?: boolean; tree?: TreeEntry[] };
  try {
    tree = JSON.parse(treeResponse.bytes.toString("utf8"));
  } catch {
    throw new UserError("GitHub sent something unexpected. Try again.");
  }
  if (tree.sha !== treeSha || tree.truncated || !Array.isArray(tree.tree)) {
    throw new UserError("This skill is too big to download this way.");
  }
  const files = tree.tree.filter((entry) => entry.type !== "tree");
  for (const entry of files) {
    if (entry.type === "commit") throw new SkillPackageValidationError("submodule", entry.path);
    if (entry.type !== "blob" || typeof entry.size !== "number") throw new SkillPackageValidationError("unsupported_entry_type", entry.path);
  }
  // The listing must add up to the pinned tree before anything is downloaded.
  const manifest = validateSkillManifest(
    files.map((entry) => ({ path: entry.path, mode: entry.mode, blobSha: entry.sha, byteSize: entry.size! })),
    STANDARD_SKILL_PACKAGE_LIMITS
  );
  if (manifest.treeSha !== treeSha || manifest.skillMdSha !== skillMdSha) throw new SkillPackageValidationError("tree_sha_mismatch");

  const entries = await inBatches(files, 6, async (entry): Promise<SkillPackageEntry> => {
    const parts = [owner, repo, commitSha, ...rootParts, ...entry.path.split("/")].map(encodeURIComponent);
    const response = await request(`https://raw.githubusercontent.com/${parts.join("/")}`, {
      limit: entry.size! + 1, timeoutMs: 60_000
    });
    if (response.status !== 200) throw githubFailure(new HttpError(response.status, "file"));
    if (gitObjectSha("blob", response.bytes) !== entry.sha) throw new SkillPackageValidationError("blob_sha_mismatch", entry.path);
    return { path: entry.path, mode: entry.mode, data: response.bytes, blobSha: entry.sha };
  });
  const skillPackage = { coordinates, entries };
  validateSkillPackage(skillPackage, coordinates, STANDARD_SKILL_PACKAGE_LIMITS);
  return skillPackage;
}

type PackageLine =
  | { type: "omgskills.skill_package"; version: number; coordinates: SkillPackageCoordinates; fileCount: number }
  | { type: "file"; path: string; mode: string; blobSha: string; data: string }
  | { type: "end" };

/** A package omgskills streams (private Set items, My skills), checked against the coordinates it was asked for. */
export function parsePackageNdjson(bytes: Buffer, expected: SkillPackageCoordinates): SkillPackage {
  const lines = bytes.toString("utf8").split("\n").filter((line) => line.trim());
  let header: Extract<PackageLine, { type: "omgskills.skill_package" }> | null = null;
  let ended = false;
  const entries: SkillPackageEntry[] = [];
  for (const [index, text] of lines.entries()) {
    let line: PackageLine;
    try {
      line = JSON.parse(text) as PackageLine;
    } catch {
      throw new UserError("The download was damaged. Try again.");
    }
    if (index === 0) {
      if (line.type !== "omgskills.skill_package" || line.version !== 1) throw new UserError("The download was damaged. Try again.");
      header = line;
    } else if (line.type === "file" && !ended) {
      entries.push({ path: line.path, mode: line.mode, blobSha: line.blobSha, data: Buffer.from(line.data, "base64") });
    } else if (line.type === "end" && !ended) {
      ended = true;
    } else {
      throw new UserError("The download was damaged. Try again.");
    }
  }
  if (!header || !ended || entries.length !== header.fileCount) throw new UserError("The download was incomplete. Try again.");
  const skillPackage = { coordinates: header.coordinates, entries };
  validateSkillPackage(skillPackage, expected, STANDARD_SKILL_PACKAGE_LIMITS);
  return skillPackage;
}
