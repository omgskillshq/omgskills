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

/** Where a synced skill's public version may be: its Mac's git remote and the skill's folder in that repository. */
export type SyncedPublicSource = { githubUrl?: string | null; gitRelativePath?: string | null };

/**
 * The public GitHub SKILL.md of a synced skill, at the repository's default branch, or null when its Mac reported
 * no usable GitHub repository. Older rows may hold any URL, so only a credential-free github.com repository counts.
 */
export function syncedSkillGithubUrl(skill: SyncedPublicSource): string | null {
  if (!skill.githubUrl) return null;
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
  const relative = (skill.gitRelativePath ?? "").replace(/^\/+|\/+$/g, "");
  const folders = relative && relative !== "." ? relative.split("/") : [];
  if (folders.some((part) => !part || part === "." || part === ".." || /[\\\u0000-\u001f\u007f]/.test(part))) {
    return null;
  }
  const path = [...folders.map(encodeURIComponent), "SKILL.md"].join("/");
  return `https://github.com/${match[1]}/${match[2]}/blob/HEAD/${path}`;
}

export type SyncedPublicReleaseDeps = {
  validate?: (url: string) => Promise<ValidatedGithubSkill>;
  loadIdentity?: () => Promise<PublishedCatalogIdentity | null>;
  resolveCatalog?: (catalogSkillId: string) => Promise<PreparedPublicRelease>;
  resolveGithub?: (skill: ValidatedGithubSkill) => Promise<PreparedPublicRelease>;
  /** The whole lookup gives up after this long: the Set item is added either way. */
  timeoutMs?: number;
};

/**
 * The public version of a synced skill, pinned as adding its GitHub link would: the library skill when its SKILL.md
 * is one the library lists, else its GitHub folder. Null when it has no public source or it can't be read now
 * (GitHub down or rate limited, too slow, the folder gone): never an error, since it's only a fallback.
 */
export async function resolveSyncedPublicRelease(
  skill: SyncedPublicSource,
  deps: SyncedPublicReleaseDeps = {},
): Promise<PreparedPublicRelease | null> {
  const url = syncedSkillGithubUrl(skill);
  if (!url) return null;
  const validate = deps.validate ?? ((value: string) => validateGithubSkill(value));
  const loadIdentity = deps.loadIdentity ?? (() => loadPublishedCatalogIdentity());
  const resolveCatalog = deps.resolveCatalog ?? ((id: string) => resolveCatalogPublicRelease(id));
  const resolveGithub = deps.resolveGithub ?? ((validated: ValidatedGithubSkill) => resolveGithubPublicRelease(validated));
  const lookup = async () => {
    const validated = await validate(url);
    // As adding a GitHub link: the library skill comes first; a catalog that can't be read leaves the GitHub version.
    const identity = await withTimeout(loadIdentity(), 5_000).catch(() => null);
    const item = groupItemForValidatedGithubSkill(validated, identity);
    if (item.kind === "catalog") {
      try {
        return await resolveCatalog(item.catalogSkillId);
      } catch {
        // The library's listing can lag GitHub; the GitHub folder still installs.
      }
    }
    return await resolveGithub(validated);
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

/** Why the owner's Macs didn't sync the skill under this key, as cloud save shows it (the newest report wins). */
export async function cloudSkipReasonOf(client: QueryClient, userId: string, skillKey: string): Promise<string | null> {
  const found = await client.query<{ reason: string | null }>(
    `SELECT report.skipped->>$2 AS reason FROM cloud_skip_reports report
     JOIN device_tokens device ON device.id = report.device_id AND device.revoked_at IS NULL
     WHERE report.user_id = $1 AND report.skipped->>$2 IS NOT NULL
     ORDER BY report.reported_at DESC, report.device_id DESC
     LIMIT 1`,
    [userId, skillKey],
  );
  return found.rows[0]?.reason ?? null;
}

/** The view-only reason for a skill too large to sync that has no public version to share instead. */
export const CLOUD_TOO_LARGE = "cloud_too_large";

export type SyncedPublicationInput = {
  /** What prepareSyncedGroupPublication decided from its identity alone. */
  prepared: GroupItemPublication;
  ownerUserId: string;
  /** Its cloud save key (cloudKeyOf), or null when it has none. */
  cloudKey: string | null;
  hasSavedCopy: (skillKey: string) => Promise<boolean>;
  skipReason: (skillKey: string) => Promise<string | null>;
  publicRelease: () => Promise<PreparedPublicRelease | null>;
};

/**
 * How a skill added to a Set from one of the owner's Macs is shared. A library skill it's known to be: that
 * release. Otherwise the owner's synced copy, when there is one. Without one, its public version (the library's,
 * or its GitHub folder's) so people can still install it; the owner's copy still wins if it syncs before the item
 * is written. With neither, it's view-only and says why: too large to sync, when its Mac said so.
 */
export async function publicationForSyncedSkill(input: SyncedPublicationInput): Promise<GroupItemPublication> {
  const { prepared, ownerUserId, cloudKey } = input;
  if (prepared.kind !== "metadata_only") return prepared;
  if (cloudKey && await input.hasSavedCopy(cloudKey)) {
    return { kind: "cloud", ownerUserId, skillKey: cloudKey, fallback: prepared.reason };
  }
  const release = await input.publicRelease();
  if (!cloudKey) return release ? { kind: "release", ...release } : prepared;
  if (release) return { kind: "cloud", ownerUserId, skillKey: cloudKey, fallback: prepared.reason, publicFallback: release };
  const tooLarge = await input.skipReason(cloudKey).catch(() => null) === "too_large";
  return { kind: "cloud", ownerUserId, skillKey: cloudKey, fallback: tooLarge ? CLOUD_TOO_LARGE : prepared.reason };
}
