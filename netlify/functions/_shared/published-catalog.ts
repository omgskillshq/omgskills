import { createHash } from "node:crypto";
import { withTimeout } from "./http.js";

export type CatalogSkill = {
  id?: string;
  name?: string;
  description?: string;
  github_url?: string;
  githubUrl?: string;
  skill_md_path?: string;
  skill_md_sha?: string;
  install_target_name?: string;
  /** The repo the ID was listed under, when GitHub confirmed github_url's repo is it, renamed or moved. */
  moved_from_repo?: string;
};

export type CanonicalShaEntry = {
  skillId?: unknown;
  confidence?: unknown;
  reason?: unknown;
};

export type ShaHistoryAsset = {
  version: 1;
  shaToSkillIds: Record<string, unknown>;
  canonicalBySha?: Record<string, CanonicalShaEntry>;
};

export type PublishedCatalogIdentity = {
  track: string;
  liveSkillIds: ReadonlySet<string>;
  shaHistory: ShaHistoryAsset | null;
};

type AssetReference = {
  path?: unknown;
};

type PublishedManifest = {
  skills?: AssetReference;
  shaHistory?: AssetReference;
  searchCatalog?: AssetReference;
};

type PublishedTrack = {
  name: string;
  manifestUrl: string;
};

type LoaderOptions = {
  fetcher?: typeof fetch;
  tracks?: PublishedTrack[];
  now?: () => number;
  cacheMs?: number;
};

export const publishedCatalogTracks: PublishedTrack[] = [
  {
    name: "crawl4",
    manifestUrl: "https://omgskills.com/data/crawl4/manifest.json",
  },
  {
    name: "v2",
    manifestUrl: "https://omgskills.com/data/v2/manifest.json",
  },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && !Array.isArray(value) && typeof value === "object";
}

async function fetchJson(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await withTimeout(fetcher(url), 8_000);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json();
}

function assetUrl(reference: AssetReference | undefined, manifestUrl: string, label: string): string {
  if (typeof reference?.path !== "string" || !reference.path.trim()) {
    throw new Error(`Manifest missing ${label} path`);
  }
  const manifest = new URL(manifestUrl);
  const asset = new URL(reference.path, manifest);
  if (asset.origin !== manifest.origin) {
    throw new Error(`Manifest ${label} path must stay on ${manifest.origin}`);
  }
  return asset.toString();
}

function parseManifest(value: unknown): PublishedManifest {
  if (!isObject(value)) {
    throw new Error("Published manifest must be an object");
  }
  return value as PublishedManifest;
}

function parseSkills(value: unknown): CatalogSkill[] {
  if (!Array.isArray(value)) {
    throw new Error("Published skills asset must be an array");
  }
  return value.filter((skill): skill is CatalogSkill => isObject(skill));
}

export function parseShaHistory(value: unknown): ShaHistoryAsset {
  if (!isObject(value) || value.version !== 1 || !isObject(value.shaToSkillIds)) {
    throw new Error("Published SHA history has an invalid shape");
  }
  if (value.canonicalBySha !== undefined && !isObject(value.canonicalBySha)) {
    throw new Error("Published canonical SHA history has an invalid shape");
  }
  return value as ShaHistoryAsset;
}

export async function fetchPublishedSkills(
  options: Pick<LoaderOptions, "fetcher" | "tracks"> = {},
): Promise<CatalogSkill[]> {
  const fetcher = options.fetcher ?? fetch;
  const tracks = options.tracks ?? publishedCatalogTracks;
  for (const track of tracks) {
    try {
      const manifest = parseManifest(await fetchJson(track.manifestUrl, fetcher));
      return parseSkills(await fetchJson(assetUrl(manifest.skills, track.manifestUrl, "skills"), fetcher));
    } catch {
      // Each track is independent. Fall through to the next complete track.
    }
  }
  throw new Error("Published catalog unavailable");
}

export async function fetchPublishedCatalogIdentity(
  options: Pick<LoaderOptions, "fetcher" | "tracks"> = {},
): Promise<PublishedCatalogIdentity> {
  const fetcher = options.fetcher ?? fetch;
  const tracks = options.tracks ?? publishedCatalogTracks;
  for (const track of tracks) {
    try {
      const manifest = parseManifest(await fetchJson(track.manifestUrl, fetcher));
      const skillsPromise = fetchJson(assetUrl(manifest.skills, track.manifestUrl, "skills"), fetcher);
      const shaHistoryPromise = manifest.shaHistory
        ? fetchJson(assetUrl(manifest.shaHistory, track.manifestUrl, "shaHistory"), fetcher)
        : Promise.resolve(null);
      const [skillsValue, shaHistoryValue] = await Promise.all([skillsPromise, shaHistoryPromise]);
      const skills = parseSkills(skillsValue);
      return {
        track: track.name,
        liveSkillIds: new Set(
          skills
            .map((skill) => skill.id)
            .filter((id): id is string => typeof id === "string" && Boolean(id.trim())),
        ),
        shaHistory: shaHistoryValue === null ? null : parseShaHistory(shaHistoryValue),
      };
    } catch {
      // Do not combine skills from one track with SHA history from another.
    }
  }
  throw new Error("Published catalog identity unavailable");
}

/**
 * Keeps one loaded catalog. Once it is `cacheMs` old, only the first track's small manifest is
 * read again: asset names carry their content hash, so the same manifest means the same data and
 * the large files are not downloaded again. If it can't be read, the catalog is kept and checked
 * again after another `cacheMs`. Data from a fallback track is always reloaded, and so
 * is everything with `reuse: false`, for a value that collects more data the longer it is kept.
 */
function cachedLoader<T>(
  load: (fetcher: typeof fetch, tracks: PublishedTrack[]) => Promise<T>,
  options: LoaderOptions,
  { reuse = true } = {},
): () => Promise<T> {
  const fetcher = options.fetcher ?? fetch;
  const tracks = options.tracks ?? publishedCatalogTracks;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 5 * 60_000;
  type Loaded = { value: T; manifest: string | null };
  let cache: { expiresAt: number; promise: Promise<Loaded> } | null = null;
  let kept: Loaded | null = null;

  async function refresh(): Promise<Loaded> {
    const first = tracks[0]?.manifestUrl;
    const manifest = first ? await fetchJson(first, fetcher).then((value) => JSON.stringify(value), () => null) : null;
    // A manifest that can't be read right now is no reason to drop a good catalog.
    if (kept && (manifest === null || kept.manifest === manifest)) return kept;
    // Let go of the old catalog before loading, so this cache never holds two.
    kept = null;
    let usedFallback = false;
    const value = await load((input, init) => {
      const url = String(input);
      // The manifest just read is the one these assets belong to; it is not requested twice.
      if (url === first) return manifest === null ? Promise.reject(new Error("Manifest unavailable")) : Promise.resolve(new Response(manifest));
      if (tracks.some((track) => track.manifestUrl === url)) usedFallback = true;
      return fetcher(input, init);
    }, tracks);
    const loaded = { value, manifest };
    if (reuse && !usedFallback) kept = loaded;
    return loaded;
  }

  return async () => {
    const currentTime = now();
    if (cache && cache.expiresAt > currentTime) {
      return (await cache.promise).value;
    }
    const promise = refresh();
    cache = { expiresAt: currentTime + cacheMs, promise };
    try {
      return (await promise).value;
    } catch (error) {
      if (cache?.promise === promise) {
        cache = null;
      }
      throw error;
    }
  };
}

export function createPublishedSkillsLoader(options: LoaderOptions = {}): () => Promise<CatalogSkill[]> {
  return cachedLoader((fetcher, tracks) => fetchPublishedSkills({ fetcher, tracks }), options);
}

export function createPublishedCatalogIdentityLoader(
  options: LoaderOptions = {},
): () => Promise<PublishedCatalogIdentity> {
  return cachedLoader((fetcher, tracks) => fetchPublishedCatalogIdentity({ fetcher, tracks }), options);
}

type DetailShardCatalog = {
  track: string;
  detailShards: Record<string, string>;
  shards: Map<string, Promise<ReadonlySet<string>>>;
};

type HintCatalog = DetailShardCatalog & { shaHistory: ShaHistoryAsset };

/**
 * The original of a mirror skill, from where the mirror keeps it: a `mirrors/repos/<owner>@<repo>/<folder>/SKILL.md`
 * path names the original as `<owner>/<repo>:<folder>` (or `<owner>/<repo>` for a skill at the repo's root).
 */
export function mirroredOriginalId(row: { provenance_type?: unknown; skill_md_path?: unknown }): string | null {
  if (row.provenance_type !== "mirrored" || typeof row.skill_md_path !== "string") return null;
  const match = /(?:^|\/)repos\/([A-Za-z0-9_.-]+)@([A-Za-z0-9_.-]+)\/(?:(.+)\/)?SKILL\.md$/.exec(row.skill_md_path);
  if (!match) return null;
  return match[3] ? `${match[1]}/${match[2]}:${match[3]}` : `${match[1]}/${match[2]}`;
}

async function fetchDetailShardUrls(
  manifest: ReturnType<typeof parseManifest>,
  track: PublishedTrack,
  fetcher: typeof fetch,
): Promise<Record<string, string>> {
  const searchUrl = assetUrl(manifest.searchCatalog, track.manifestUrl, "searchCatalog");
  const search = await fetchJson(searchUrl, fetcher);
  const details = isObject(search) && isObject(search.details) ? search.details : undefined;
  const index = await fetchJson(assetUrl(details, searchUrl, "details"), fetcher);
  if (!isObject(index) || index.partition !== "sha256-first-byte" || !isObject(index.shards)) {
    throw new Error("Published skill detail index has an invalid shape");
  }
  const detailShards: Record<string, string> = {};
  for (const [bucket, shard] of Object.entries(index.shards)) {
    detailShards[bucket] = assetUrl(isObject(shard) ? shard : undefined, searchUrl, "detail shard");
  }
  return detailShards;
}

async function fetchHintCatalog(fetcher: typeof fetch, tracks: PublishedTrack[]): Promise<HintCatalog> {
  for (const track of tracks) {
    try {
      const manifest = parseManifest(await fetchJson(track.manifestUrl, fetcher));
      const [shaHistoryValue, detailShards] = await Promise.all([
        fetchJson(assetUrl(manifest.shaHistory, track.manifestUrl, "shaHistory"), fetcher),
        fetchDetailShardUrls(manifest, track, fetcher),
      ]);
      return { track: track.name, shaHistory: parseShaHistory(shaHistoryValue), detailShards, shards: new Map() };
    } catch {
      // Do not combine SHA history from one track with detail shards from another.
    }
  }
  throw new Error("Published catalog hint assets unavailable");
}

async function fetchDetailShardCatalog(fetcher: typeof fetch, tracks: PublishedTrack[]): Promise<DetailShardCatalog> {
  for (const track of tracks) {
    try {
      const manifest = parseManifest(await fetchJson(track.manifestUrl, fetcher));
      return { track: track.name, detailShards: await fetchDetailShardUrls(manifest, track, fetcher), shards: new Map() };
    } catch {
      // Try the next track whole; shards from two tracks are never mixed.
    }
  }
  throw new Error("Published catalog detail shards unavailable");
}

function liveIds(catalog: DetailShardCatalog, ids: readonly string[], fetcher: typeof fetch): Promise<Set<string>> {
  const live = new Set<string>();
  return Promise.all([...new Set(ids)].map(async (id) => {
    const url = catalog.detailShards[createHash("sha256").update(id, "utf8").digest("hex").slice(0, 2)];
    if (url && (await shardIds(catalog, url, fetcher)).has(id)) live.add(id);
  })).then(() => live);
}

/** Which of these IDs the published catalog lists, from the detail shards that hold them (no SHA history). */
export function createLiveSkillIdsLoader(options: LoaderOptions = {}): (ids: readonly string[]) => Promise<ReadonlySet<string>> {
  const fetcher = options.fetcher ?? fetch;
  const loadCatalog = cachedLoader(fetchDetailShardCatalog, options);
  return async (ids) => liveIds(await loadCatalog(), ids, fetcher);
}

function shardIds(catalog: DetailShardCatalog, url: string, fetcher: typeof fetch): Promise<ReadonlySet<string>> {
  let ids = catalog.shards.get(url);
  if (!ids) {
    ids = fetchJson(url, fetcher).then((rows) => {
      if (!Array.isArray(rows)) throw new Error("Published skill detail shard must be an array");
      return new Set(rows.flatMap((row) => (isObject(row) && typeof row.id === "string" ? [row.id] : [])));
    });
    ids.catch(() => catalog.shards.delete(url));
    catalog.shards.set(url, ids);
  }
  return ids;
}

/**
 * Identity for checking catalog hints without the full skills asset: SHA history plus
 * the detail shards that hold the hinted IDs, so `liveSkillIds` covers only those hints.
 */
export function createCatalogHintIdentityLoader(
  options: LoaderOptions = {},
): (hintIds: readonly string[]) => Promise<PublishedCatalogIdentity> {
  const fetcher = options.fetcher ?? fetch;
  const loadCatalog = cachedLoader(fetchHintCatalog, options);
  return async (hintIds) => {
    const catalog = await loadCatalog();
    return { track: catalog.track, liveSkillIds: await liveIds(catalog, hintIds, fetcher), shaHistory: catalog.shaHistory };
  };
}

/** What "Add skill" shows about a library skill: its name, who published it, and the folder version it lists. */
export type CatalogSkillDetail = {
  id: string; name: string; author: string; treeSha: string | null;
  /** "owner/repo" on GitHub, when listed. */
  repoSlug?: string | null;
  description?: string | null;
  /** The skill on GitHub, when listed. */
  githubUrl?: string | null;
};

function skillDetail(row: unknown): CatalogSkillDetail | null {
  if (!isObject(row) || typeof row.id !== "string" || typeof row.name !== "string" || !row.name.trim()) return null;
  const author = typeof row.author_handle === "string" && row.author_handle.trim() ? row.author_handle : row.id.split("/")[0];
  const treeSha = typeof row.skill_tree_sha === "string" && /^[0-9a-f]{40}$/.test(row.skill_tree_sha) ? row.skill_tree_sha : null;
  const repoSlug = typeof row.repo_slug === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.repo_slug) ? row.repo_slug : null;
  const description = typeof row.description === "string" && row.description.trim() ? row.description.trim().slice(0, 2000) : null;
  const githubUrl = typeof row.github_url === "string" && row.github_url.startsWith("https://github.com/") ? row.github_url : null;
  return { id: row.id, name: row.name.slice(0, 200), author: author.slice(0, 100), treeSha, repoSlug, description, githubUrl };
}

/** These library skills' details, from the detail shards that hold them; a skill not listed is left out. */
export function createCatalogSkillDetailsLoader(options: LoaderOptions = {}): (ids: readonly string[]) => Promise<Map<string, CatalogSkillDetail>> {
  const fetcher = options.fetcher ?? fetch;
  const loadCatalog = cachedLoader(
    (load, tracks) => fetchDetailShardCatalog(load, tracks).then(catalog => ({ catalog, rows: new Map<string, Promise<unknown[]>>() })),
    options,
    { reuse: false },
  );
  return async (ids) => {
    const { catalog, rows } = await loadCatalog();
    const found = new Map<string, CatalogSkillDetail>();
    await Promise.all([...new Set(ids)].map(async (id) => {
      const url = catalog.detailShards[createHash("sha256").update(id, "utf8").digest("hex").slice(0, 2)];
      if (!url) return;
      let shard = rows.get(url);
      if (!shard) {
        shard = fetchJson(url, fetcher).then((value) => {
          if (!Array.isArray(value)) throw new Error("Published skill detail shard must be an array");
          return value;
        });
        shard.catch(() => rows.delete(url));
        rows.set(url, shard);
      }
      const detail = (await shard).map(skillDetail).find((row) => row?.id === id);
      if (detail) found.set(id, detail);
    }));
    return found;
  };
}

export const loadPublishedSkills = createPublishedSkillsLoader();
export const loadCatalogSkillDetails = createCatalogSkillDetailsLoader();
export const loadPublishedCatalogIdentity = createPublishedCatalogIdentityLoader();
export const loadCatalogHintIdentity = createCatalogHintIdentityLoader();
export const loadLiveSkillIds = createLiveSkillIdsLoader();
