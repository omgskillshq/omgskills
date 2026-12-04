import type { GroupItemPublication } from "./group-items.js";
import {
  groupItemForValidatedGithubSkill,
  validateGithubSkill,
  type ValidatedGithubSkill,
} from "./github-skill-resolution.js";
import { withTimeout } from "./http.js";
import { loadPublishedCatalogIdentity, type PublishedCatalogIdentity } from "./published-catalog.js";
import {
  resolveCatalogPublicRelease,
  resolveGithubPublicRelease,
  type PreparedPublicRelease,
  type PublicReleaseResolverOptions,
} from "./public-releases.js";
import type { QueryClient } from "./synced-cloud-key.js";

export type SyncedGroupPublicationIdentity = {
  id: string;
  identityStatus: string;
  catalogSkillId: string | null;
  skillMdSha: string;
};

export async function prepareSyncedGroupPublication(
  skill: SyncedGroupPublicationIdentity,
  options: PublicReleaseResolverOptions = {},
): Promise<GroupItemPublication> {
  if (skill.identityStatus === "localOnly") {
    return { kind: "metadata_only", reason: "synced_local_only" };
  }
  if (skill.identityStatus === "ambiguous") {
    return { kind: "metadata_only", reason: "synced_ambiguous" };
  }
  if (skill.identityStatus !== "resolved" || !skill.catalogSkillId) {
    return { kind: "metadata_only", reason: "synced_unresolved" };
  }
  return {
    kind: "release",
    ...await resolveCatalogPublicRelease(skill.catalogSkillId, options),
  };
}

export function sameSyncedGroupPublicationIdentity(
  first: SyncedGroupPublicationIdentity,
  second: SyncedGroupPublicationIdentity,
): boolean {
  return first.id === second.id
    && first.identityStatus === second.identityStatus
    && first.catalogSkillId === second.catalogSkillId
    && first.skillMdSha === second.skillMdSha;
}

/**
 * Where a synced skill's public version may be: its Mac's git remote and the skill's folder in that repository, with
 * what the public SKILL.md must match to be the same skill (its name, or the exact SKILL.md).
 */
export type SyncedPublicSource = {
  githubUrl?: string | null;
  gitRelativePath?: string | null;
  name?: string | null;
  skillMdSha?: string | null;
};

/**
 * The public GitHub SKILL.md of a synced skill, at the repository's default branch, or null when its Mac reported
 * no usable GitHub repository or didn't say which folder in it the skill is (null; "" is the repository's root).
 * Older rows may hold any URL, so only a credential-free github.com repository counts.
 */
export function syncedSkillGithubUrl(skill: SyncedPublicSource): string | null {
  if (!skill.githubUrl || typeof skill.gitRelativePath !== "string") return null;
  let url: URL;
  try {
    url = new URL(skill.githubUrl);
  } catch {
    return null;
  }
  const match = /^\/([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password
    || !match || [".", ".."].includes(match[2])) {
    return null;
  }
  const relative = skill.gitRelativePath.replace(/^\/+|\/+$/g, "");
  const folders = relative && relative !== "." ? relative.split("/") : [];
  if (folders.some((part) => !part || part === "." || part === ".." || /[\\\u0000-\u001f\u007f]/.test(part))) {
    return null;
  }
  const path = [...folders.map(encodeURIComponent), "SKILL.md"].join("/");
  return `https://github.com/${match[1]}/${match[2]}/blob/HEAD/${path}`;
}

/** A synced skill's public release, with the public SKILL.md's description for the Set to show. */
export type SyncedPublicRelease = PreparedPublicRelease & { description?: string | null };

export type SyncedPublicReleaseDeps = {
  validate?: (url: string) => Promise<ValidatedGithubSkill>;
  loadIdentity?: () => Promise<PublishedCatalogIdentity | null>;
  resolveCatalog?: (catalogSkillId: string) => Promise<PreparedPublicRelease>;
  resolveGithub?: (skill: ValidatedGithubSkill) => Promise<PreparedPublicRelease>;
  /** The whole lookup gives up after this long: the Set item is added either way. */
  timeoutMs?: number;
};

const nameKey = (name: string | null | undefined) => (name ?? "").normalize("NFC").trim().toLowerCase();

/** Whether the public SKILL.md is the synced skill's: the same name, or the very same SKILL.md. */
export function sameSkill(skill: SyncedPublicSource, found: Pick<ValidatedGithubSkill, "name" | "skillMdSha">): boolean {
  if (skill.skillMdSha && skill.skillMdSha.trim().toLowerCase() === found.skillMdSha.toLowerCase()) return true;
  return nameKey(skill.name) !== "" && nameKey(skill.name) === nameKey(found.name);
}

/**
 * The public version of a synced skill, pinned as adding its GitHub link would: the library skill when its SKILL.md
 * is one the library lists, else its GitHub folder. Null when it has no public source, the SKILL.md there is another
 * skill, or it can't be read now (GitHub down or rate limited, too slow, the folder gone): never an error, since
 * it's only a fallback.
 */
export async function resolveSyncedPublicRelease(
  skill: SyncedPublicSource,
  deps: SyncedPublicReleaseDeps = {},
): Promise<SyncedPublicRelease | null> {
  const url = syncedSkillGithubUrl(skill);
  if (!url) return null;
  const validate = deps.validate ?? ((value: string) => validateGithubSkill(value));
  const loadIdentity = deps.loadIdentity ?? (() => loadPublishedCatalogIdentity());
  const resolveCatalog = deps.resolveCatalog ?? ((id: string) => resolveCatalogPublicRelease(id));
  const resolveGithub = deps.resolveGithub ?? ((validated: ValidatedGithubSkill) => resolveGithubPublicRelease(validated));
  const lookup = async () => {
    const validated = await validate(url);
    if (!sameSkill(skill, validated)) return null;
    // What the Set shows for it: the public SKILL.md's description, never the owner's local copy's.
    const description = validated.description || null;
    // As adding a GitHub link: the library skill comes first; a catalog that can't be read leaves the GitHub version.
    const identity = await withTimeout(loadIdentity(), 5_000).catch(() => null);
    const item = groupItemForValidatedGithubSkill(validated, identity);
    if (item.kind === "catalog") {
      try {
        return { ...await resolveCatalog(item.catalogSkillId), description };
      } catch {
        // The library's listing can lag GitHub; the GitHub folder still installs.
      }
    }
    return { ...await resolveGithub(validated), description };
  };
  try {
    return await withTimeout(lookup(), deps.timeoutMs ?? 8_000);
  } catch {
    return null;
  }
}

/** Whether the owner has a saved (synced) copy under this key: theirs comes before any public version. */
export async function hasSavedCloudCopy(client: QueryClient, userId: string, skillKey: string): Promise<boolean> {
  const found = await client.query(
    "SELECT 1 FROM cloud_saved_skills WHERE user_id = $1 AND skill_key = $2 LIMIT 1",
    [userId, skillKey],
  );
  return found.rows.length > 0;
}

/**
 * Why the skill's own Mac didn't sync it under this key, from that Mac's last skip report (a disconnected Mac's
 * doesn't count). Null when that Mac reported nothing for the key, sent no report, or isn't known: other Macs'
 * reports are about their own copies.
 */
export async function cloudSkipReasonOf(client: QueryClient, userId: string, skillKey: string,
  deviceId: string | null | undefined): Promise<string | null> {
  if (!deviceId) return null;
  const found = await client.query<{ reason: string | null }>(
    `SELECT report.skipped->>$2 AS reason FROM cloud_skip_reports report
     JOIN device_tokens device ON device.id = report.device_id AND device.revoked_at IS NULL
     WHERE report.user_id = $1 AND report.device_id = $3::uuid
     LIMIT 1`,
    [userId, skillKey, deviceId],
  );
  return found.rows[0]?.reason ?? null;
}

/** The view-only reason for a skill too large to sync that has no public version to share instead. */
export const CLOUD_TOO_LARGE = "cloud_too_large";

/**
 * The skip reasons that last until the skill's files change (too large, uses files outside its folder, unreadable),
 * as cloud save treats them. Only these mean the owner's copy won't sync by itself, so only then does a Set fall back
 * to the public version; a skill just waiting to sync keeps waiting for the owner's copy.
 */
export const LASTING_SKIP_REASONS: readonly string[] = ["too_large", "links", "unreadable"];
export const isLastingSkip = (reason: string | null | undefined) => !!reason && LASTING_SKIP_REASONS.includes(reason);

export type SyncedPublicationInput = {
  /** What prepareSyncedGroupPublication decided from its identity alone. */
  prepared: GroupItemPublication;
  ownerUserId: string;
  /** Its cloud save key (cloudKeyOf), or null when it has none. */
  cloudKey: string | null;
  hasSavedCopy: (skillKey: string) => Promise<boolean>;
  skipReason: (skillKey: string) => Promise<string | null>;
  publicRelease: () => Promise<SyncedPublicRelease | null>;
};

/**
 * How a skill added to a Set from one of the owner's Macs is shared. A library skill it's known to be: that
 * release. Otherwise the owner's synced copy, when there is one (or, while it waits to sync, view-only until the
 * owner shares it). Only when its Mac said it can't sync for a lasting reason: its public version (the library's, or
 * its GitHub folder's) so people can still install it. The owner's copy still wins if one is saved before the item is
 * written. Without a public version (or with the Set already holding it) it's view-only and says why: too large to
 * sync, when its Mac said so.
 */
export async function publicationForSyncedSkill(input: SyncedPublicationInput): Promise<GroupItemPublication> {
  const { prepared, ownerUserId, cloudKey } = input;
  if (prepared.kind !== "metadata_only" || !cloudKey) return prepared;
  const shared = { kind: "cloud" as const, ownerUserId, skillKey: cloudKey };
  if (await input.hasSavedCopy(cloudKey)) return { ...shared, fallback: prepared.reason };
  const skip = await input.skipReason(cloudKey).catch(() => null);
  if (!isLastingSkip(skip)) return { ...shared, fallback: prepared.reason };
  const fallback = skip === "too_large" ? CLOUD_TOO_LARGE : prepared.reason;
  const release = await input.publicRelease();
  return release ? { ...shared, fallback, publicFallback: release } : { ...shared, fallback };
}
