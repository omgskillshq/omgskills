import { loadCredential, withCredential } from "./auth.js";
import { HttpError, request, requestJson, siteOrigin, UserError } from "./http.js";
import type { Output } from "./output.js";
import { parsePackageNdjson, type SkillPackage, type SkillPackageCoordinates } from "./packages.js";

export type ScanSummary = { status: "clean" | "flagged" | "incomplete"; scannedAt: string; findingCount: number };

export type ManifestItem = {
  id: string;
  kind: "catalog" | "github" | "synced";
  name: string;
  description: string | null;
  installability:
    | {
        status: "installable";
        source:
          | { id: string; kind: "catalog"; catalogSkillId: string; normalizedRoot: string }
          | { id: string; kind: "public_github"; repositoryId: string; repositorySlug: string; normalizedRoot: string }
          | { id: string; kind: "private_github" };
        release: { id: string } & SkillPackageCoordinates;
      }
    | { status: "metadata_only"; reason: string };
  scan?: ScanSummary | null;
};

export type SetManifest = {
  type: "omgskills.skill_group";
  version: number;
  group: { id: string; name: string; description: string | null; slug: string; revision: number };
  items: ManifestItem[];
};

export type InstallRecord = {
  id: string;
  name: string;
  description: string;
  github_url: string;
  repo_slug?: string;
  skill_md_path?: string;
  repo_commit_sha?: string;
  skill_tree_sha?: string;
  skill_md_sha?: string;
  install_target_name?: string;
};

export type LibraryHit = { id: string; name: string; description: string; stars?: number; author_handle?: string };

export type SavedSkill = {
  key: string;
  name: string | null;
  description: string | null;
  currentVersion: { id: string } & SkillPackageCoordinates & { savedAt: string; scan: ScanSummary | null };
};

function setPath(handle: string, slug: string) {
  return `${encodeURIComponent(handle)}/${encodeURIComponent(slug)}/manifest`;
}

function checkManifest(value: SetManifest): SetManifest {
  if (value?.type !== "omgskills.skill_group" || !Array.isArray(value.items) || !value.group?.name) {
    throw new UserError("omgskills sent a Set this version can't read. Try `npx omgskills@latest`.");
  }
  return value;
}

/** A Set anyone can see, or null when it's invite-only (or gone). */
export async function publicSet(handle: string, slug: string): Promise<SetManifest | null> {
  try {
    return checkManifest(await requestJson<SetManifest>(`${siteOrigin()}/api/public/groups/${setPath(handle, slug)}`));
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

/** A Set as the signed-in person sees it (invite-only Sets, private items, scans). Null if they can't see it. */
export async function memberSet(out: Output, handle: string, slug: string): Promise<SetManifest | null> {
  try {
    return checkManifest(await withCredential(out, (authorization) =>
      requestJson<SetManifest>(`${siteOrigin()}/api/device/groups/${setPath(handle, slug)}`, { headers: authorization })));
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

export async function isSignedIn(): Promise<boolean> {
  return (await loadCredential()) !== null;
}

export async function installRecord(id: string): Promise<InstallRecord | null> {
  const result = await requestJson<{ found: boolean; skill: InstallRecord | null }>(
    `${siteOrigin()}/api/catalog/install-record?id=${encodeURIComponent(id)}`
  );
  return result.found && result.skill ? result.skill : null;
}

export async function searchLibrary(query: string, limit = 10): Promise<LibraryHit[]> {
  const envelope = await requestJson<{ result?: { structuredContent?: { skills?: LibraryHit[] }; isError?: boolean }; error?: unknown }>(
    `${siteOrigin()}/mcp`,
    {
      headers: { Accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_skills", arguments: { query, limit } } }
    }
  );
  if (envelope.error || envelope.result?.isError) throw new UserError("The library search isn't working right now. Try again.");
  return envelope.result?.structuredContent?.skills ?? [];
}

/** Library page address -> skill ID, from the site's list of skill pages. */
export async function libraryIdForPath(pathname: string): Promise<string | null> {
  const asset = await requestJson<{ skills?: Record<string, string> }>(`${siteOrigin()}/catalog-skill-urls.json`, { limit: 32 * 1024 * 1024 });
  const wanted = decodeURIComponent(pathname).toLowerCase().replace(/\/?$/, "/");
  for (const [id, page] of Object.entries(asset.skills ?? {})) {
    if (decodeURIComponent(page).toLowerCase() === wanted) return id;
  }
  return null;
}

export async function mySkills(out: Output): Promise<SavedSkill[]> {
  const state = await withCredential(out, (authorization) =>
    requestJson<{ skills?: SavedSkill[] }>(`${siteOrigin()}/api/portal/cloud-save`, { headers: authorization, limit: 16 * 1024 * 1024 }));
  return Array.isArray(state.skills) ? state.skills : [];
}

let waitForBusy = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));
/** Tests skip the waiting. */
export function setBusyWait(wait: (ms: number) => Promise<unknown>) {
  waitForBusy = wait;
}

/** omgskills limits private downloads per minute; a big Set waits its turn instead of failing part-way. */
async function whenNotBusy<T>(out: Output, run: () => Promise<T>): Promise<T> {
  let told = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 429 || attempt >= 8) throw error;
      const seconds = Math.min(Math.max(Number(error.retryAfter) || 15, 1), 60);
      if (!told) out.line(`  (omgskills is pacing downloads; waiting ${seconds}s…)`);
      told = true;
      await waitForBusy(seconds * 1000);
    }
  }
}

async function streamedPackage(out: Output, path: string, expected: SkillPackageCoordinates): Promise<SkillPackage> {
  const bytes = await whenNotBusy(out, () => withCredential(out, async (authorization) => {
    const response = await request(`${siteOrigin()}${path}`, {
      headers: { ...authorization, Accept: "application/x-ndjson" }, limit: 20 * 1024 * 1024, timeoutMs: 60_000
    });
    if (response.status !== 200) {
      let message = `omgskills answered ${response.status}.`;
      try {
        const body = JSON.parse(response.bytes.toString("utf8")) as { error?: string };
        if (typeof body.error === "string") message = body.error;
      } catch {
        // Not JSON.
      }
      throw new HttpError(response.status, message, response.headers.get("retry-after"));
    }
    return response.bytes;
  }));
  return parsePackageNdjson(bytes, expected);
}

/** A private Set item's files (the owner's saved skill or private GitHub skill), for its members. */
export function privateSetPackage(out: Output, release: { id: string } & SkillPackageCoordinates) {
  return streamedPackage(out, `/api/portal/private-releases/${encodeURIComponent(release.id)}/package`, release);
}

/** One of the person's own saved skills. */
export function savedSkillPackage(out: Output, version: { id: string } & SkillPackageCoordinates) {
  return streamedPackage(out, `/api/portal/cloud-save/versions/${encodeURIComponent(version.id)}/package`, version);
}
