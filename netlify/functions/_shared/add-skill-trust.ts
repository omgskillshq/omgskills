// "Add skill" on the web: what we know about where a skill comes from, shown next to its security check
// so the person has more to go on. None of it skips the check: a key-looking file still needs their OK.
import { getStore } from "@netlify/blobs";
import creatorsSeed from "../../../index/seeds/creators.json" with { type: "json" };
import { contentKey, matchCopy, readBlobContentIndex, type ContentIndexEntry } from "./catalog-content-index.js";
import { withTimeout } from "./http.js";
import { loadCatalogSkillDetails, type CatalogSkillDetail } from "./published-catalog.js";
import { loadCatalogSkillUrls } from "./public-skill-links.js";
import type { PublicReviewBadges } from "./public-scan-driver.js";

/** The GitHub account the skill is read from, when it's one we list: a company's own account, or a featured creator. */
export type SkillCreator = { handle: string; kind: "official" | "featured" };

/**
 * The library skill with this skill's SKILL.md. `sameFiles`: every file matches the version the library lists.
 * `review`: our AI review's result for exactly these files, when it reviewed them.
 */
export type LibraryMatch = {
  id: string; name: string; author: string; url: string | null; sameFiles: boolean;
  review: "no_issues" | "under_review" | null;
};

export type AddSkillTrust = { creator: SkillCreator | null; library: LibraryMatch | null };

type SeedCreator = { handle?: unknown; roles?: unknown; featured?: unknown };

/**
 * Listed accounts by their GitHub handle, lower case. Only the handle itself: an alias may be another
 * account (an org a creator works for), which mustn't show under the creator's name.
 */
export function creatorIndex(seed: { creators?: unknown }): Map<string, SkillCreator> {
  const index = new Map<string, SkillCreator>();
  for (const entry of Array.isArray(seed.creators) ? seed.creators as SeedCreator[] : []) {
    if (typeof entry?.handle !== "string" || !entry.handle.trim()) continue;
    const official = Array.isArray(entry.roles) && entry.roles.includes("vendor");
    if (!official && entry.featured !== true) continue;
    index.set(entry.handle.trim().toLowerCase(), { handle: entry.handle, kind: official ? "official" : "featured" });
  }
  return index;
}

const creators = creatorIndex(creatorsSeed);

/** The listed account that owns this repo (owner/repo as GitHub spells it now); null for anyone else. */
export function creatorOf(repo: string, index = creators): SkillCreator | null {
  const owner = repo.split("/")[0]?.trim().toLowerCase();
  return owner ? index.get(owner) ?? null : null;
}

export type TrustSkill = { repo: string; fullName?: string; folder: string; treeSha: string; skillMdSha: string };

export type TrustDependencies = {
  readIndex(keys: string[]): Promise<Record<string, ContentIndexEntry>>;
  loadDetails(ids: readonly string[]): Promise<Map<string, CatalogSkillDetail>>;
  loadBadges(): Promise<PublicReviewBadges | null>;
  loadUrls(): Promise<Map<string, string>>;
  creators?: Map<string, SkillCreator>;
};

/** Loaded once per 5 minutes per instance, not on every preview; a failed load is tried again next time. */
function cached<T>(load: () => Promise<T>, ms = 5 * 60_000): () => Promise<T> {
  let kept: { at: number; value: Promise<T> } | null = null;
  return () => {
    if (!kept || Date.now() - kept.at > ms) {
      const value = load();
      kept = { at: Date.now(), value };
      value.catch(() => { if (kept?.value === value) kept = null; });
    }
    return kept.value;
  };
}

const defaults: TrustDependencies = {
  readIndex: readBlobContentIndex,
  loadDetails: loadCatalogSkillDetails,
  loadBadges: cached(async () => (await getStore("public-scan").get("badges.json", { type: "json" })) as PublicReviewBadges | null),
  loadUrls: cached(() => loadCatalogSkillUrls(process.env.URL || "https://omgskills.com")),
};

const soft = <T>(promise: Promise<T>, ms: number): Promise<T | null> => withTimeout(promise, ms).catch(() => null);

/** The library skill whose SKILL.md this is; null when none, or when it can't be told right now. */
async function libraryMatch(skill: TrustSkill, deps: TrustDependencies): Promise<LibraryMatch | null> {
  const entries = await soft(deps.readIndex([contentKey(skill.skillMdSha)]), 2_000);
  if (!entries) return null;
  // An upload has no repo; a GitHub skill prefers the library skill from its own repo and folder.
  const repo = skill.fullName ?? skill.repo;
  const id = matchCopy({ skillMdSha: skill.skillMdSha, githubUrl: repo ? `https://github.com/${repo}` : null, gitRelativePath: skill.folder },
    entries);
  if (!id) return null;
  const [details, badges, urls] = await Promise.all([soft(deps.loadDetails([id]), 2_500), soft(deps.loadBadges(), 2_000),
    soft(deps.loadUrls(), 2_000)]);
  const detail = details?.get(id);
  if (!detail) return null;
  const badge = badges?.skills[id];
  const reviewed = badge?.treeSha === skill.treeSha && (badge.badge === "no_issues" || badge.badge === "under_review") ? badge.badge : null;
  const path = urls?.get(id);
  return {
    id, name: detail.name, author: detail.author, url: path ? `https://omgskills.com${path}` : null,
    sameFiles: detail.treeSha === skill.treeSha, review: reviewed,
  };
}

/**
 * Everything here is extra: anything that can't be read in time is left out, never shown as a pass.
 * budgetMs: how long the library lookup may take in all (the request's own time limit comes first).
 */
export async function addSkillTrust(skill: TrustSkill, deps: TrustDependencies = defaults, budgetMs = 2_500): Promise<AddSkillTrust> {
  const repo = skill.fullName ?? skill.repo;
  const creator = repo ? creatorOf(repo, deps.creators) : null;
  const library = budgetMs >= 300 ? await soft(libraryMatch(skill, deps), budgetMs) : null;
  return { creator, library };
}
