import { isRepoTurn, weekNumber } from "./repo-moves.js";
import type { ShadowCadence, ShadowRepoIndex, ShadowRepoIndexEntry } from "./types.js";

/** The top repos (by state, then stars) checked for changes every week. */
export const CHEAP_CHECK_EVERY_WEEK = 500;
/**
 * The rest take turns by name, so each is checked once in this many weeks. Which week is worked out from the
 * date, because CI keeps no check dates between runs. About 1,700 checks a run in all.
 */
export const CHEAP_CHECK_WEEKS = 10;
/**
 * Changed repos re-read per run. About 800 are expected (64% of the top repos and 40% of a sample of the rest had
 * changed in December 2026); with the checks that stays under GitHub's 5,000 requests an hour.
 */
export const CHEAP_TRIGGERED_REFRESH_LIMIT = 1000;

/** Checks expected in a run that has this many repos to choose from. */
export function cheapCheckTarget(eligible: number): number {
  const everyWeek = Math.min(eligible, CHEAP_CHECK_EVERY_WEEK);
  return everyWeek + Math.ceil((eligible - everyWeek) / CHEAP_CHECK_WEEKS);
}

const STATE_PRIORITY: Record<ShadowRepoIndexEntry["state"], number> = {
  core: 0,
  rising: 1,
  library: 2,
};

function refreshableSkillId(repo: ShadowRepoIndexEntry): string | null {
  return repo.topSkillId ?? repo.skillIds[0] ?? null;
}

export function isRepoMissingQuarantined(repo: ShadowRepoIndexEntry): boolean {
  return repo.staleOrInvalidState?.reason === "repoMissing";
}

export function markRepoMissingCheapCheck(repo: ShadowRepoIndexEntry, checkedAt: string) {
  repo.lastCheapCheckedAt = checkedAt;
  repo.staleOrInvalidState = {
    reason: "repoMissing",
    observedRepoUpdatedAt: "",
  };
}

function compareCheapCheckRepos(a: ShadowRepoIndexEntry, b: ShadowRepoIndexEntry): number {
  return (
    STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] ||
    b.stars - a.stars ||
    a.repo.localeCompare(b.repo)
  );
}

export function mergePriorShadowRepoTimestamps(
  repoIndex: ShadowRepoIndex,
  priorRepoIndex: ShadowRepoIndex | null,
  checkedAt: string,
) {
  if (!priorRepoIndex) return;
  const priorByRepo = new Map(priorRepoIndex.repos.map((repo) => [repo.repo, repo] as const));
  for (const repo of repoIndex.repos) {
    const prior = priorByRepo.get(repo.repo);
    if (!prior) continue;
    if (repo.lastSeenAt === checkedAt) repo.lastSeenAt = prior.lastSeenAt;
    if (repo.lastRefreshedAt === checkedAt) repo.lastRefreshedAt = prior.lastRefreshedAt;
    if (repo.lastCheapCheckedAt == null) repo.lastCheapCheckedAt = prior.lastCheapCheckedAt ?? null;
    if (repo.lastObservedRepoUpdatedAt == null) repo.lastObservedRepoUpdatedAt = prior.lastObservedRepoUpdatedAt ?? null;
  }
}

export function buildWeeklyCheapCheckRepos(
  cadence: ShadowCadence,
  repoIndex: ShadowRepoIndex,
  dailyPriorityRepos: ShadowRepoIndexEntry[],
  now: number,
): ShadowRepoIndexEntry[] {
  if (cadence !== "combined") return [];

  const dailyPrioritySet = new Set(dailyPriorityRepos.map((repo) => repo.repo));
  const eligible = repoIndex.repos
    .filter((repo) => !dailyPrioritySet.has(repo.repo))
    .filter((repo) => Boolean(refreshableSkillId(repo)))
    .filter((repo) => !isRepoMissingQuarantined(repo))
    .sort(compareCheapCheckRepos);

  const week = weekNumber(now);
  return eligible.filter((repo, index) => index < CHEAP_CHECK_EVERY_WEEK || isRepoTurn(repo.repo, CHEAP_CHECK_WEEKS, week));
}

export function repoMetaLooksChanged(repoLastUpdated: string, baselineLastUpdated: string): boolean {
  const repoUpdatedAtMs = Date.parse(repoLastUpdated);
  const baselineUpdatedAtMs = Date.parse(baselineLastUpdated);
  if (Number.isNaN(repoUpdatedAtMs) || Number.isNaN(baselineUpdatedAtMs)) return false;
  return repoUpdatedAtMs > baselineUpdatedAtMs;
}

function compareChangedReposForRefresh(a: ShadowRepoIndexEntry, b: ShadowRepoIndexEntry): number {
  const aRefreshedAt = a.lastRefreshedAt ? Date.parse(a.lastRefreshedAt) : Number.NEGATIVE_INFINITY;
  const bRefreshedAt = b.lastRefreshedAt ? Date.parse(b.lastRefreshedAt) : Number.NEGATIVE_INFINITY;
  return (
    STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] ||
    b.stars - a.stars ||
    aRefreshedAt - bRefreshedAt ||
    a.repo.localeCompare(b.repo)
  );
}

export function buildCheapTriggeredRefreshSelection(
  changedRepos: ShadowRepoIndexEntry[],
  limit = CHEAP_TRIGGERED_REFRESH_LIMIT,
): {
  selected: ShadowRepoIndexEntry[];
  deferred: ShadowRepoIndexEntry[];
} {
  const sorted = [...changedRepos].sort(compareChangedReposForRefresh);
  return {
    selected: sorted.slice(0, limit),
    deferred: sorted.slice(limit),
  };
}
