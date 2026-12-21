import { octokit } from "../client.js";

export interface SkillsShHit {
  id: string;
  path: string;
  skill_name_hint: string;
  github_url: string;
  author_handle: string;
  installs: number;
  trending_rank: number;
  trending_source: string;
  board?: "all-time" | "trending" | "hot";
  stars?: number;
  last_updated?: string;
  tags?: string[];
}

export interface SkillsShEntry {
  source: string;
  skillId: string;
  name: string;
  installs: number;
  installsYesterday?: number;
  change?: number;
  /** All-time board only: installs per week, oldest first (about 8 weeks). */
  weeklyInstalls?: number[];
}

interface SkillsShResponse {
  skills?: SkillsShEntry[];
  total?: number;
  hasMore?: boolean;
  page?: number;
}

interface RepoMeta {
  repo: string;
  stars: number;
  lastUpdated: string;
  tags: string[];
}

interface SkillsShOptions {
  /** Told how many listed skills got no repo data because GitHub failed (not because the repo doesn't exist). */
  onFailedLookups?: (skills: number) => void;
  board?: "all-time" | "trending" | "hot";
  topLimit?: number;
  crawlAll?: boolean;
  minRepoStars?: number;
  pageConcurrency?: number;
  repoConcurrency?: number;
  pageRetryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  boardData?: { entries: SkillsShEntry[]; total: number };
}

const ROOT_URL = "https://skills.sh";
const PAGE_SIZE = 200;
const DEFAULT_TOP_LIMIT = 500;
/** Pages read past the usual ones when spam pushes GitHub skills down a board. */
const MAX_EXTRA_PAGES = 20;
/** At the page cap, a list with this share of the asked-for GitHub skills is still the board's top: each was checked on GitHub. */
const MIN_REAL_SHARE_AT_CAP = 0.5;
/** One non-GitHub host holding more of a board than this is flooding it (real ones hold about 5%). */
const FLOOD_HOST_SHARE = 0.1;
const FLOOD_HOST_MIN_ENTRIES = 20;
/** Above this share for all non-GitHub sources together (normally 6%), the spam is spread over many hosts. */
const FLOOD_TOTAL_SHARE = 0.2;
const DEFAULT_PAGE_CONCURRENCY = 3;
const DEFAULT_REPO_CONCURRENCY = 10;
const RESOLVE_PATH = "__RESOLVE__";
const PAGE_RETRY_ATTEMPTS = 4;
const PAGE_RETRY_BASE_DELAY_MS = 2_000;
const PAGE_RETRY_MAX_DELAY_MS = 10_000;
/** skills.sh allows roughly 20-30 pages a minute, then asks for a 60s wait; a shorter one runs out of retries. */
const RETRY_AFTER_MAX_DELAY_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class SkillsShUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SkillsShUnavailableError";
  }
}

export function isSkillsShUnavailableError(error: unknown): error is SkillsShUnavailableError {
  return error instanceof SkillsShUnavailableError;
}

export function canKeepLastGoodSkillsShData(error: unknown, existingCount: number): boolean {
  return existingCount > 0 && isSkillsShUnavailableError(error);
}

const repoMetaCache = new Map<string, RepoMeta | null>();
/** Repos GitHub didn't answer for, as opposed to repos that don't exist. */
const failedRepoLookups = new Set<string>();
const MISSING_REPO_STATUSES = new Set([404, 410, 451]);
/** Above this share of a board's repos without an answer from GitHub, its fake repos can't be told apart. */
const MAX_FAILED_LOOKUP_SHARE = 0.1;

/** Gone, or blocked by GitHub ("Repository access blocked" is a 403, unlike a rate limit). */
function isMissingRepoError(status: number | undefined, message: string | undefined): boolean {
  return MISSING_REPO_STATUSES.has(status ?? 0) || (status === 403 && /access blocked|disabled/i.test(message ?? ""));
}

function isValidRepo(repo: string): boolean {
  return /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo);
}

function normalizeRepo(repo: string): string {
  return repo.toLowerCase();
}

/** Parent domain of a non-GitHub source, so one spammer's many subdomains count together. */
function hostOf(source: string): string {
  return String(source).toLowerCase().split(".").slice(-2).join(".");
}

function withoutFloodingHosts(entries: SkillsShEntry[], limit: number): SkillsShEntry[] {
  const perHost = new Map<string, number>();
  for (const { source } of entries) {
    if (!isValidRepo(source)) perHost.set(hostOf(source), (perHost.get(hostOf(source)) ?? 0) + 1);
  }
  const max = Math.max(FLOOD_HOST_MIN_ENTRIES, limit * FLOOD_HOST_SHARE);
  let flooding = [...perHost].filter(([, count]) => count > max);
  const others = [...perHost].reduce((sum, [, count]) => sum + (count > max ? 0 : count), 0);
  if (others > Math.max(2 * FLOOD_HOST_MIN_ENTRIES, limit * FLOOD_TOTAL_SHARE)) flooding = [...perHost];
  if (!flooding.length) return entries;
  console.warn(`  skills.sh: dropped flooding hosts ${flooding.sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([host, count]) => `${host} (${count})`).join(", ")}${flooding.length > 5 ? ` and ${flooding.length - 5} more` : ""}`);
  const hosts = new Set(flooding.map(([host]) => host));
  return entries.filter(({ source }) => isValidRepo(source) || !hosts.has(hostOf(source)));
}

function deriveId(repo: string, skillId: string): string {
  return `${repo}:${skillId}`;
}

function apiURL(board: SkillsShOptions["board"], page: number): string {
  return `${ROOT_URL}/api/skills/${board ?? "all-time"}/${page}`;
}

function isRetryablePageStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function pageRetryDelayMs(res: Response | null, attempt: number, baseDelayMs: number): number {
  const retryAfter = Number(res?.headers.get("retry-after") ?? "0");
  if (retryAfter > 0) return Math.min(retryAfter * 1_000, RETRY_AFTER_MAX_DELAY_MS);
  return Math.min(baseDelayMs * (2 ** (attempt - 1)), PAGE_RETRY_MAX_DELAY_MS);
}

async function fetchPage(
  board: NonNullable<SkillsShOptions["board"]>,
  page: number,
  retryBaseDelayMs: number,
  requestTimeoutMs: number,
): Promise<SkillsShResponse> {
  for (let attempt = 1; attempt <= PAGE_RETRY_ATTEMPTS; attempt++) {
    let res: Response | null = null;
    try {
      res = await fetch(apiURL(board, page), {
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      if (attempt === PAGE_RETRY_ATTEMPTS) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new SkillsShUnavailableError(
          `skills.sh ${board} page ${page} unavailable after ${attempt} attempts: ${detail}`,
          { cause: error },
        );
      }

      const delayMs = pageRetryDelayMs(res, attempt, retryBaseDelayMs);
      const reason = error instanceof Error && error.name.includes("Timeout") ? "timeout" : "network error";
      console.warn(`  skills.sh ${board} page ${page}: ${reason}, retrying in ${delayMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }

    if (res.ok) {
      return await res.json() as SkillsShResponse;
    }
    if (!isRetryablePageStatus(res.status)) {
      throw new Error(`skills.sh page ${page} failed (${res.status})`);
    }

    if (attempt === PAGE_RETRY_ATTEMPTS) {
      throw new SkillsShUnavailableError(
        `skills.sh ${board} page ${page} unavailable after ${attempt} attempts (HTTP ${res.status})`,
      );
    }
    const delayMs = pageRetryDelayMs(res, attempt, retryBaseDelayMs);
    console.warn(`  skills.sh ${board} page ${page}: HTTP ${res.status}, retrying in ${delayMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new SkillsShUnavailableError(`skills.sh ${board} page ${page} unavailable after retries`);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

/**
 * Keeps only skills from GitHub repos confirmed to exist; spam boards are full of made-up ones. `checked`
 * holds every repo looked up for this board so far: when GitHub didn't answer for too many of them, the
 * fakes can't be told apart, so the read stops with an error instead of quietly keeping old data.
 */
async function withoutUnconfirmedRepos(entries: SkillsShEntry[], checked: Set<string>): Promise<SkillsShEntry[]> {
  const repos = [...new Set(entries.filter((entry) => isValidRepo(entry.source)).map((entry) => normalizeRepo(entry.source)))];
  await mapWithConcurrency(repos, DEFAULT_REPO_CONCURRENCY, getRepoMeta);
  for (const repo of repos) checked.add(repo);
  const failed = [...checked].filter((repo) => failedRepoLookups.has(repo)).length;
  if (failed > Math.max(1, checked.size * MAX_FAILED_LOOKUP_SHARE)) {
    throw new Error(`GitHub lookups failed for ${failed} of ${checked.size} repos on a skills.sh board`);
  }
  const unconfirmed = (source: string) => isValidRepo(source) && !repoMetaCache.get(normalizeRepo(source));
  const kept = entries.filter((entry) => !unconfirmed(entry.source));
  if (kept.length < entries.length) {
    const gone = new Set(entries.filter((entry) => unconfirmed(entry.source)).map((entry) => normalizeRepo(entry.source)));
    console.warn(`  skills.sh: dropped ${entries.length - kept.length} skills from ${gone.size} repos not found on GitHub`);
  }
  return kept;
}

/**
 * Board order, up to the `topLimit`-th GitHub skill. Other sources in between are kept, except hosts
 * that flood the board. A board with too few GitHub skills in reach counts as unavailable, so callers
 * keep their last good data. Trending and hot count only repos that exist on GitHub.
 */
async function fetchBoardEntries(
  board: NonNullable<SkillsShOptions["board"]>,
  topLimit: number | undefined,
  crawlAll: boolean,
  pageConcurrency: number,
  pageRetryBaseDelayMs: number,
  requestTimeoutMs: number,
): Promise<{ entries: SkillsShEntry[]; total: number }> {
  // skills.sh pages are zero-based; page 1 already skips the top 200 skills.
  const first = await fetchPage(board, 0, pageRetryBaseDelayMs, requestTimeoutMs);
  const total = first.total ?? first.skills?.length ?? 0;
  const maxPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const limit = topLimit ?? DEFAULT_TOP_LIMIT;
  const targetPages = Math.min(maxPages, crawlAll ? maxPages : Math.max(1, Math.ceil(limit / PAGE_SIZE)));

  const pages = Array.from({ length: targetPages - 1 }, (_, i) => i + 1);
  const rest = await mapWithConcurrency(
    pages,
    pageConcurrency,
    (page) => fetchPage(board, page, pageRetryBaseDelayMs, requestTimeoutMs),
  );

  const raw = [first, ...rest].flatMap((page) => page.skills ?? []);
  if (crawlAll) return { entries: raw, total };
  // All-time ranks lifetime installs and feeds install counts; it skips the GitHub lookups.
  const checked = new Set<string>();
  const real = async (entries: SkillsShEntry[]) => board === "all-time" ? entries : withoutUnconfirmedRepos(entries, checked);
  const merged = await real(raw);

  const countRepos = (entries: SkillsShEntry[]) => entries.filter((entry) => isValidRepo(entry.source)).length;
  let repoEntries = countRepos(merged);
  // One page at a time, to go easy on the page rate limit.
  const lastPage = Math.min(maxPages, targetPages + MAX_EXTRA_PAGES);
  for (let page = targetPages; page < lastPage && repoEntries < limit; page++) {
    const extra = await real((await fetchPage(board, page, pageRetryBaseDelayMs, requestTimeoutMs)).skills ?? []);
    repoEntries += countRepos(extra);
    merged.push(...extra);
  }

  let remaining = limit;
  const end = merged.findIndex((entry) => isValidRepo(entry.source) && --remaining === 0);
  const read = end < 0 ? merged : merged.slice(0, end + 1);
  const entries = withoutFloodingHosts(read, limit);
  // All-time rows aren't checked on GitHub, and a short all-time list marks older skills new: it needs them all.
  const needed = board === "all-time" ? limit : limit * MIN_REAL_SHARE_AT_CAP;
  const cutShort = repoEntries < needed && lastPage < maxPages;
  // A whole board that was read to its end may simply be short; one mostly made of spam is not.
  if (cutShort || (repoEntries < limit / 2 && entries.length < read.length)) {
    throw new SkillsShUnavailableError(
      `skills.sh ${board} board is flooded: only ${repoEntries} real GitHub skills in its first ${lastPage} pages`,
    );
  }
  return { entries, total };
}

async function getRepoMeta(repoFullName: string): Promise<RepoMeta | null> {
  const cacheKey = normalizeRepo(repoFullName);
  if (repoMetaCache.has(cacheKey)) return repoMetaCache.get(cacheKey)!;

  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return null;

  try {
    const { data } = await octokit.rest.repos.get({ owner, repo });
    const canonicalRepo = typeof data.full_name === "string" && isValidRepo(data.full_name)
      ? normalizeRepo(data.full_name)
      : normalizeRepo(repoFullName);
    if (canonicalRepo !== normalizeRepo(repoFullName)) {
      console.warn(`  skills.sh canonicalized ${repoFullName} -> ${canonicalRepo}`);
    }
    const meta: RepoMeta = {
      repo: canonicalRepo,
      stars: data.stargazers_count ?? 0,
      lastUpdated: data.pushed_at ?? data.updated_at ?? new Date().toISOString(),
      tags: data.topics ?? [],
    };
    repoMetaCache.set(cacheKey, meta);
    return meta;
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string };
    console.warn(`  skills.sh repo meta miss ${repoFullName}: ${e.status ?? "?"} ${e.message ?? String(err)}`);
    repoMetaCache.set(cacheKey, null);
    if (!isMissingRepoError(e.status, e.message)) failedRepoLookups.add(cacheKey);
    return null;
  }
}

/** Board order, including non-GitHub sources that don't flood it; no repository lookups or admission. */
export function fetchSkillsShBoard(options: Pick<SkillsShOptions, "board" | "topLimit" | "pageConcurrency" | "pageRetryBaseDelayMs" | "requestTimeoutMs"> = {}) {
  return fetchBoardEntries(options.board ?? "trending", options.topLimit ?? DEFAULT_TOP_LIMIT, false,
    options.pageConcurrency ?? DEFAULT_PAGE_CONCURRENCY, options.pageRetryBaseDelayMs ?? PAGE_RETRY_BASE_DELAY_MS,
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
}

/** All-time board, top entries (with weekly installs); no GitHub lookups. */
export async function fetchSkillsShAllTime(options: Pick<SkillsShOptions, "topLimit" | "pageConcurrency" | "pageRetryBaseDelayMs" | "requestTimeoutMs"> = {}): Promise<SkillsShEntry[]> {
  return (await fetchBoardEntries(
    "all-time",
    options.topLimit ?? 3000,
    false,
    options.pageConcurrency ?? DEFAULT_PAGE_CONCURRENCY,
    options.pageRetryBaseDelayMs ?? PAGE_RETRY_BASE_DELAY_MS,
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  )).entries;
}

/**
 * All-time install totals keyed by lowercased `owner/repo:skillId`, from the board pages only
 * (no GitHub lookups). Lets a trending-ranked list keep lifetime install counts.
 */
export function skillsShInstallTotals(entries: SkillsShEntry[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    if (!isValidRepo(entry.source) || !entry.skillId || !Number.isFinite(entry.installs)) continue;
    const repo = repoMetaCache.get(normalizeRepo(entry.source))?.repo ?? normalizeRepo(entry.source);
    const key = deriveId(repo, entry.skillId).toLowerCase();
    totals.set(key, Math.max(totals.get(key) ?? 0, entry.installs));
  }
  return totals;
}

export async function fetchSkillsShInstallTotals(options: Pick<SkillsShOptions, "topLimit" | "pageConcurrency" | "pageRetryBaseDelayMs" | "requestTimeoutMs"> = {}): Promise<Map<string, number>> {
  return skillsShInstallTotals(await fetchSkillsShAllTime(options));
}

export async function searchSkillsSh(options: SkillsShOptions = {}): Promise<SkillsShHit[]> {
  const board = options.board ?? "all-time";
  const topLimit = options.topLimit ?? DEFAULT_TOP_LIMIT;
  const crawlAll = options.crawlAll ?? false;
  const minRepoStars = options.minRepoStars ?? 0;
  const pageConcurrency = options.pageConcurrency ?? DEFAULT_PAGE_CONCURRENCY;
  const repoConcurrency = options.repoConcurrency ?? DEFAULT_REPO_CONCURRENCY;
  const pageRetryBaseDelayMs = options.pageRetryBaseDelayMs ?? PAGE_RETRY_BASE_DELAY_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const { entries, total } = options.boardData ?? await fetchBoardEntries(
    board,
    topLimit,
    crawlAll,
    pageConcurrency,
    pageRetryBaseDelayMs,
    requestTimeoutMs,
  );
  const deduped = new Map<string, SkillsShEntry>();
  for (const entry of entries) {
    if (!isValidRepo(entry.source) || !entry.skillId) continue;
    const key = `${entry.source}::${entry.skillId}`;
    const existing = deduped.get(key);
    if (!existing || entry.installs > existing.installs) {
      deduped.set(key, entry);
    }
  }

  const uniqueEntries = [...deduped.values()];
  const uniqueRepos = [...new Set(uniqueEntries.map((entry) => entry.source))];
  const repoMetaPairs = await mapWithConcurrency(uniqueRepos, repoConcurrency, async (repo) => {
    return [repo, await getRepoMeta(repo)] as const;
  });
  const repoMeta = new Map(repoMetaPairs);
  options.onFailedLookups?.(uniqueEntries.filter((entry) => failedRepoLookups.has(normalizeRepo(entry.source))).length);

  const filteredByStars = uniqueEntries.filter((entry) => {
    const meta = repoMeta.get(entry.source);
    return Boolean(meta && meta.stars >= minRepoStars);
  });

  const canonicalEntries = new Map<string, { entry: SkillsShEntry; meta: RepoMeta }>();
  for (const entry of filteredByStars) {
    const meta = repoMeta.get(entry.source)!;
    const key = `${meta.repo}::${entry.skillId}`;
    const existing = canonicalEntries.get(key);
    if (!existing || entry.installs > existing.entry.installs) {
      canonicalEntries.set(key, { entry, meta });
    }
  }

  const filtered = [...canonicalEntries.values()];
  const results = filtered.map(({ entry, meta }, index) => {
    const [owner] = meta.repo.split("/");
    return {
      id: deriveId(meta.repo, entry.skillId),
      path: RESOLVE_PATH,
      skill_name_hint: entry.skillId,
      github_url: `https://github.com/${meta.repo}`,
      author_handle: owner,
      installs: entry.installs,
      trending_rank: index + 1,
      trending_source: "skills.sh",
      board,
      stars: meta.stars,
      last_updated: meta.lastUpdated,
      tags: meta.tags,
    } satisfies SkillsShHit;
  });

  const skippedForStars = uniqueEntries.length - filteredByStars.length;
  console.log(
    `  skills.sh ${board}: kept ${results.length} from ${uniqueEntries.length} entries ` +
    `(${uniqueRepos.length} repos, ${skippedForStars} below ${minRepoStars} stars, total listed ${total})`,
  );
  return results;
}
