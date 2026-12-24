import { getStore } from "@netlify/blobs";
import { ensureContentIndex, readBlobContentIndex } from "./_shared/catalog-content-index.js";
import { getPgPool } from "./_shared/db.js";
import { runBatches } from "./_shared/run-batches.js";
import { linkSetItemsToLibrary } from "./_shared/set-library-links.js";
import { linkSyncedSetItemsToPublic } from "./_shared/set-public-links.js";
import { resolveSyncedPublicRelease } from "./_shared/synced-group-publication.js";
import { checkLibraryVersions } from "./_shared/set-library-updates.js";
import { computeContentMatches } from "./_shared/content-match.js";
import { createCloudObjectStore } from "./_shared/cloud-store.js";
import { loadCatalogSkillDetails, loadPublishedSkills } from "./_shared/published-catalog.js";
import { resolveCatalogPublicRelease } from "./_shared/public-releases.js";
import { scanDriverConfigFromEnv } from "./_shared/scan-driver.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyRequest } from "../../scanner/src/signature.js";

// Rebuilds the catalog content index (Netlify Blobs "catalog-index") when a new catalog was
// published. Started once a day by catalog-index-queue; only accepts requests signed like it.
// The Set steps run batch after batch until these times, checked before every lookup, so the run ends within Netlify's 15 minutes.
const MINUTE = 60_000;
const LINKS_UNTIL = 9.5 * MINUTE;
const PUBLIC_LINKS_UNTIL = 11 * MINUTE;
const VERSIONS_UNTIL = 12.5 * MINUTE;

export default async (request: Request) => {
  const startedAt = Date.now();
  // One copy of the full catalog (about 88 MB), read when first needed and shared by every step: the shared loader's
  // own cache runs out within a run, and a second copy beside the first could run out of memory.
  let catalog: ReturnType<typeof loadPublishedSkills> | null = null;
  const loadSkills = () => catalog ??= loadPublishedSkills().catch((error) => { catalog = null; throw error; });
  const scanConfig = scanDriverConfigFromEnv();
  if (!scanConfig) return;
  const signed = await verifyRequest(scanConfig.signingKey, {
    method: request.method, path: new URL(request.url).pathname,
    timestamp: request.headers.get(TIMESTAMP_HEADER), signature: request.headers.get(SIGNATURE_HEADER),
    body: new Uint8Array(await request.arrayBuffer())
  });
  if (!signed) {
    console.warn("catalog index: unsigned request ignored");
    return;
  }
  try {
    const blobs = getStore("catalog-index");
    const rebuilt = await ensureContentIndex({
      get: (key) => blobs.get(key, { type: "json" }),
      set: (key, value) => blobs.setJSON(key, value).then(() => undefined),
    });
    console.info(rebuilt ? "catalog index rebuilt" : "catalog index current");
  } catch (error) {
    console.error("catalog index not built", { error: error instanceof Error ? error.message : String(error) });
  }
  try {
    // Compare the text of personal copies with same-named library skills (results confirm links).
    const blobs = getStore("catalog-index");
    const meta = await blobs.get("meta.json", { type: "json" }) as { catalogKey?: unknown } | null;
    if (typeof meta?.catalogKey === "string") {
      // The full catalog (about 88 MB) is read only once a version actually needs comparing.
      let skills: Map<string, unknown> | null = null;
      const skillsById = async () => skills ??= new Map<string, unknown>((await loadSkills()).flatMap((skill) => typeof skill.id === "string" ? [[skill.id, skill] as [string, unknown]] : []));
      const matched = await computeContentMatches(getPgPool(), {
        store: createCloudObjectStore(),
        readIndex: readBlobContentIndex,
        catalogKey: meta.catalogKey,
        // Eight minutes from the start of the whole run, leaving time for the Set step after it.
        budgetMs: Math.max(0, 8 * 60_000 - (Date.now() - startedAt)),
        async catalogSkill(id) {
          const skill = (await skillsById()).get(id) as Record<string, unknown> | undefined;
          if (!skill) return null;
          const repo = typeof skill.repo_slug === "string" ? skill.repo_slug : id.split(":")[0];
          const url = typeof skill.repo_commit_sha === "string" && typeof skill.skill_md_path === "string"
            ? `https://raw.githubusercontent.com/${repo}/${skill.repo_commit_sha}/${skill.skill_md_path.split("/").map(encodeURIComponent).join("/")}` : null;
          return { name: String(skill.name ?? ""), description: String(skill.description ?? ""), url };
        },
        async fetchText(url) {
          const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
          // Gone or refused for good (404, 403, 451…): left out. Rate limits and server errors: thrown, so
          // it's tried again next run.
          if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) return null;
          if (!response.ok) throw new Error(`library skill text ${response.status}`);
          if (Number(response.headers.get("content-length") ?? 0) > 1_000_000) return null;
          const text = await response.text();
          return text.length > 1_000_000 ? null : text;
        },
      });
      if (matched.checked) console.info("content matches compared", matched);
    }
  } catch (error) {
    console.error("content matches not compared", { error: error instanceof Error ? error.message : String(error) });
  }
  try {
    // Set items shared from My skills that turn out to be library skills follow the library.
    const blobs = getStore("catalog-index");
    const saved = await blobs.get("set-link-cursor.json", { type: "json" }) as { cursor?: unknown } | null;
    // Per-item failures are counted, not thrown, so the cursor is always saved and the job moves on.
    await runBatches(async (cursor) => {
      const linked = await linkSetItemsToLibrary(getPgPool(), {
        readIndex: readBlobContentIndex,
        resolveRelease: (catalogSkillId) => resolveCatalogPublicRelease(catalogSkillId, { loadSkills }),
        cursor,
        shouldStop: () => Date.now() >= startedAt + LINKS_UNTIL,
      });
      await blobs.setJSON("set-link-cursor.json", { cursor: linked.cursor });
      if (linked.linked || linked.skipped) console.info("set items linked to the library", { ...linked, cursor: undefined });
      return linked.cursor;
    }, typeof saved?.cursor === "string" ? saved.cursor : null, startedAt + LINKS_UNTIL);
  } catch (error) {
    console.error("set items not linked", { error: error instanceof Error ? error.message : String(error) });
  }
  try {
    // Set items added from a Mac that people couldn't install get the skill's public version (library or GitHub).
    const blobs = getStore("catalog-index");
    const saved = await blobs.get("set-public-link-cursor.json", { type: "json" }) as { cursor?: unknown; later?: unknown } | null;
    let later = saved?.later && typeof saved.later === "object" && !Array.isArray(saved.later)
      ? Object.fromEntries(Object.entries(saved.later).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {};
    // Per-item failures are counted, not thrown, so the cursor is always saved and the job moves on.
    await runBatches(async (cursor) => {
      const linked = await linkSyncedSetItemsToPublic(getPgPool(), {
        resolveRelease: (skill) => resolveSyncedPublicRelease(skill, {
          resolveCatalog: (catalogSkillId) => resolveCatalogPublicRelease(catalogSkillId, { loadSkills }),
        }),
        cursor,
        later,
        shouldStop: () => Date.now() >= startedAt + PUBLIC_LINKS_UNTIL,
      });
      later = linked.later;
      await blobs.setJSON("set-public-link-cursor.json", { cursor: linked.cursor, later });
      if (linked.linked || linked.skipped) console.info("set items given their public version", { ...linked, cursor: undefined, later: undefined });
      return linked.cursor;
    }, typeof saved?.cursor === "string" ? saved.cursor : null, startedAt + PUBLIC_LINKS_UNTIL);
  } catch (error) {
    console.error("set items not given their public version", { error: error instanceof Error ? error.message : String(error) });
  }
  try {
    // Library skills in Sets: notice newer library versions, for their Sets' owners to review.
    const blobs = getStore("catalog-index");
    const saved = await blobs.get("set-library-versions.json", { type: "json" }) as { cursor?: unknown; seen?: unknown } | null;
    let seen = saved?.seen && typeof saved.seen === "object" && !Array.isArray(saved.seen)
      ? Object.fromEntries(Object.entries(saved.seen).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {};
    await runBatches(async (cursor) => {
      const checked = await checkLibraryVersions(getPgPool(), {
        listedTrees: async (ids) => new Map([...(await loadCatalogSkillDetails(ids))].map(([id, detail]) => [id, detail.treeSha])),
        resolveRelease: (catalogSkillId) => resolveCatalogPublicRelease(catalogSkillId, { loadSkills }),
        cursor,
        seen,
        shouldStop: () => Date.now() >= startedAt + VERSIONS_UNTIL,
      });
      seen = checked.seen;
      await blobs.setJSON("set-library-versions.json", { cursor: checked.cursor, seen });
      if (checked.resolved) console.info("library versions checked", { ...checked, cursor: undefined, seen: undefined });
      return checked.cursor;
    }, typeof saved?.cursor === "string" ? saved.cursor : null, startedAt + VERSIONS_UNTIL);
  } catch (error) {
    console.error("library versions not checked", { error: error instanceof Error ? error.message : String(error) });
  }
};
