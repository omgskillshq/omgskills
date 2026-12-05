import type { Pool, PoolClient } from "pg";
import { sharedSourceSql } from "./set-contributors.js";
import { scanSummarySql, type CloudScanSummary } from "./cloud-save.js";
import {
  requireGroupAccess,
  type GroupAccessActor,
  type GroupAccessCapability,
  type GroupAccessClient
} from "./group-access.js";
import {
  buildGroupManifest,
  type GroupManifest,
  type GroupManifestInput,
  type GroupManifestItem
} from "./group-manifest.js";
import { withTimeout } from "./http.js";
import { loadLiveSkillIds, loadPublishedSkills, type CatalogSkill } from "./published-catalog.js";

type GroupManifestRow = {
  groupId: string;
  groupName: string;
  groupDescription: string | null;
  groupSlug: string;
  groupRevision: number;
  itemId: string | null;
  itemKind: GroupManifestInput["items"][number]["kind"] | null;
  itemPosition: number | null;
  itemName: string | null;
  itemDescription: string | null;
  itemNote: string | null;
  itemCatalogSkillId: string | null;
  itemGithubUrl: string | null;
  metadataOnlyReason: string | null;
  sourceId: string | null;
  sourceKind: string | null;
  sourceNormalizedRoot: string | null;
  sourceCatalogSkillId: string | null;
  sourceRepositoryId: string | null;
  sourceRepositorySlug: string | null;
  sourceTombstonedAt: Date | string | null;
  releaseId: string | null;
  releaseSourceId: string | null;
  releaseCommitSha: string | null;
  releaseTreeSha: string | null;
  releaseSkillMdSha: string | null;
  syncedName: string | null;
  syncedDescription: string | null;
  /** The saved skill's description, from its SKILL.md, for an item shared from a saved copy. */
  savedDescription?: string | null;
  syncedGithubUrl: string | null;
  syncedIdentityStatus: string | null;
  syncedCatalogSkillId: string | null;
  syncedIsLocalOnly: boolean | null;
  syncedIsCurrent: boolean | null;
  /** The Set's owner owns the item's source (false in a duplicated Set); only read with scans. */
  sharedByOwner?: boolean | null;
  /** The background scan of the item's version; only read with scans. */
  scan?: CloudScanSummary | null;
};

export type PublicManifestLinkHint = {
  catalogSkillId: string | null;
  githubUrl: string | null;
  isLocalOnly: boolean;
};

export type GroupManifestView = {
  manifest: GroupManifest;
  linkHints: ReadonlyMap<string, PublicManifestLinkHint>;
};

export type GroupManifestPool = Pick<Pool, "connect">;

type ManifestNameOptions = {
  loadSkills?: () => Promise<CatalogSkill[]>;
  /** Which of these catalog skill IDs the published catalog still lists. Without it, items aren't checked. */
  liveCatalogSkillIds?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
};

/**
 * The install endpoints' check: per-ID detail shards, not the full catalog. A slow catalog never
 * holds up the Set: past this wait the check gives up and the items stay as they are.
 */
export const liveCatalogSkillIds = (ids: readonly string[]): Promise<ReadonlySet<string>> =>
  withTimeout(loadLiveSkillIds(ids), 4_000);

const sourceUnavailable = { status: "metadata_only", reason: "source_unavailable" } as const;

/**
 * A catalog item whose skill the catalog no longer lists (its repository was deleted) can't be
 * installed: it stays in the Set as metadata, and the rest of the Set still installs. If the catalog
 * can't be read, items stay as they are, as before this check.
 */
async function withoutRemovedCatalogSkills(
  view: GroupManifestView,
  options: ManifestNameOptions,
): Promise<GroupManifestView> {
  if (!options.liveCatalogSkillIds) return view;
  const ids = [...new Set(view.manifest.items.flatMap(item =>
    item.installability.status === "installable" && item.installability.source.kind === "catalog"
      ? [item.installability.source.catalogSkillId] : []))];
  if (!ids.length) return view;
  let live: ReadonlySet<string>;
  try {
    live = await options.liveCatalogSkillIds(ids);
  } catch {
    return view;
  }
  if (ids.every(id => live.has(id))) return view;
  const items = view.manifest.items.map((item): GroupManifestItem =>
    item.installability.status === "installable" && item.installability.source.kind === "catalog"
      && !live.has(item.installability.source.catalogSkillId)
      ? { ...item, installability: sourceUnavailable } : item);
  return { ...view, manifest: { ...view.manifest, items } };
}

function safeFolderName(value: unknown): value is string {
  return typeof value === "string" && Boolean(value) && value === value.trim() && value !== "." && value !== ".."
    && !/[\/\\\p{Cc}\p{Cf}]/u.test(value);
}

async function withCatalogInstallNames(
  checked: GroupManifestView,
  options: ManifestNameOptions,
): Promise<GroupManifestView> {
  const view = await withoutRemovedCatalogSkills(checked, options);
  const repairs = new Map<string, string>();
  for (const item of view.manifest.items) {
    if (item.installability.status === "installable" && item.installability.source.kind === "catalog"
      && !safeFolderName(item.name)) {
      repairs.set(item.id, item.installability.source.catalogSkillId);
    }
  }
  if (!repairs.size) return view;

  let skills: CatalogSkill[];
  try {
    skills = await (options.loadSkills ?? loadPublishedSkills)();
  } catch {
    throw new Response("Catalog temporarily unavailable", { status: 503 });
  }
  const requested = new Set(repairs.values());
  const names = new Map<string, string>();
  for (const skill of skills) {
    if (!skill.id || !requested.has(skill.id)) continue;
    // Pinned names are authoritative; legacy records may use a safe catalog name.
    const name = skill.install_target_name === undefined ? skill.name : skill.install_target_name;
    if (names.has(skill.id) || !safeFolderName(name)
      || (skill.install_target_name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))) {
      throw new Response("Catalog skill has no unambiguous safe install target", { status: 409 });
    }
    names.set(skill.id, name);
  }
  const items = view.manifest.items.map((item): GroupManifestItem => {
    const id = repairs.get(item.id);
    if (!id) return item;
    const name = names.get(id);
    // A skill the catalog no longer lists (its repository was deleted) can't be installed; the
    // item stays in the Set as metadata, and the rest of the Set still installs.
    if (!name) return { ...item, installability: sourceUnavailable };
    return { ...item, name };
  });
  return { ...view, manifest: { ...view.manifest, items } };
}

function groupNotFound(): Response {
  return new Response("Group not found", { status: 404 });
}

function sourceFromRow(row: GroupManifestRow) {
  if (!row.sourceId || !row.sourceKind) {
    return null;
  }
  return {
    id: row.sourceId,
    kind: row.sourceKind,
    normalizedRoot: row.sourceNormalizedRoot,
    catalogSkillId: row.sourceCatalogSkillId,
    repositoryId: row.sourceRepositoryId,
    repositorySlug: row.sourceRepositorySlug,
    tombstonedAt: row.sourceTombstonedAt
  };
}

function releaseFromRow(row: GroupManifestRow) {
  if (!row.releaseId) {
    return null;
  }
  return {
    id: row.releaseId,
    sourceId: row.releaseSourceId,
    commitSha: row.releaseCommitSha,
    treeSha: row.releaseTreeSha,
    skillMdSha: row.releaseSkillMdSha
  };
}

function publicReleaseUrl(row: GroupManifestRow): string | null {
  if (
    row.sourceKind === "public_github"
    && row.sourceRepositorySlug
    && row.sourceNormalizedRoot
    && row.releaseCommitSha
  ) {
    // "." is the repository root: the link is the repository at that commit.
    const folder = row.sourceNormalizedRoot === "." ? "" : `/${row.sourceNormalizedRoot}`;
    return `https://github.com/${row.sourceRepositorySlug}/tree/${row.releaseCommitSha}${folder}`;
  }
  return null;
}

function githubUrlFromRow(row: GroupManifestRow): string | null {
  if (row.syncedGithubUrl || row.itemGithubUrl) {
    return row.syncedGithubUrl || row.itemGithubUrl;
  }
  return publicReleaseUrl(row);
}

/**
 * What public viewers see of a skill from the owner's Mac that installs from a public release (the library's, or a
 * public GitHub folder's): that release's details, never the owner's local copy's description or git remote. A
 * library skill shows the library's description (none here); a GitHub folder, the description taken from its public
 * SKILL.md when it was pinned.
 */
export type PublicReleaseView = { description: string | null; hint: PublicManifestLinkHint };

function publicReleaseView(row: GroupManifestRow): PublicReleaseView | null {
  if (row.itemKind !== "synced" || !row.releaseId || row.metadataOnlyReason) return null;
  if (row.sourceKind === "catalog") {
    return { description: null, hint: { catalogSkillId: row.sourceCatalogSkillId, githubUrl: null, isLocalOnly: false } };
  }
  if (row.sourceKind === "public_github") {
    return { description: row.itemDescription, hint: { catalogSkillId: null, githubUrl: publicReleaseUrl(row), isLocalOnly: false } };
  }
  return null;
}

/**
 * What the background scan found in each private item an owner or invitee can install (null before its first
 * scan), by item ID. Same rule as the web's Set items: the owner's own cloud-saved or private GitHub version.
 */
export type GroupManifestScans = Map<string, CloudScanSummary | null>;

export async function loadGroupManifestInput(
  groupId: string,
  client: GroupAccessClient,
  options: { scans?: boolean } = {}
): Promise<{ input: GroupManifestInput; linkHints: Map<string, PublicManifestLinkHint>; scans: GroupManifestScans;
  publicReleases: Map<string, PublicReleaseView> }> {
  const withScans = options.scans === true;
  const result = await client.query<GroupManifestRow>(
    `
      SELECT
        g.id AS "groupId",
        g.name AS "groupName",
        g.description AS "groupDescription",
        g.slug AS "groupSlug",
        g.revision AS "groupRevision",
        i.id AS "itemId",
        i.kind AS "itemKind",
        i.position AS "itemPosition",
        i.name AS "itemName",
        i.description AS "itemDescription",
        i.note AS "itemNote",
        i.catalog_skill_id AS "itemCatalogSkillId",
        i.github_url AS "itemGithubUrl",
        i.metadata_only_reason AS "metadataOnlyReason",
        source.id AS "sourceId",
        source.kind AS "sourceKind",
        source.normalized_root AS "sourceNormalizedRoot",
        source.catalog_skill_id AS "sourceCatalogSkillId",
        source.repository_id AS "sourceRepositoryId",
        source.repository_slug AS "sourceRepositorySlug",
        source.tombstoned_at AS "sourceTombstonedAt",
        release.id AS "releaseId",
        release.source_id AS "releaseSourceId",
        release.commit_sha AS "releaseCommitSha",
        release.tree_sha AS "releaseTreeSha",
        release.skill_md_sha AS "releaseSkillMdSha",
        synced.name AS "syncedName",
        synced.description AS "syncedDescription",
        -- Only when the Set holds the saved version it describes.
        CASE WHEN saved.current_release_id = i.release_id THEN saved.skill_description END AS "savedDescription",
        synced.github_url AS "syncedGithubUrl",
        synced.identity_status AS "syncedIdentityStatus",
        synced.catalog_skill_id AS "syncedCatalogSkillId",
        synced.is_local_only AS "syncedIsLocalOnly",
        synced.is_current AS "syncedIsCurrent"${withScans ? `,
        ${sharedSourceSql("source", "i", "g")} AS "sharedByOwner",
        -- The background scan of the version people install, for private items only (public ones aren't scanned yet).
        CASE WHEN source.kind IN ('cloud', 'private_github') AND i.metadata_only_reason IS NULL
          THEN ${scanSummarySql("release.tree_sha")} END AS scan` : ""}
      FROM skill_groups g
      LEFT JOIN skill_group_items i ON i.group_id = g.id
      LEFT JOIN skill_sources source ON source.id = i.source_id
      LEFT JOIN skill_releases release ON release.id = i.release_id
      LEFT JOIN synced_skills synced ON synced.id = i.synced_skill_id
      LEFT JOIN cloud_saved_skills saved ON saved.source_id = i.source_id
      WHERE g.id = $1
      ORDER BY i.position ASC, i.id ASC
    `,
    [groupId]
  );
  const first = result.rows[0];
  if (!first) {
    throw groupNotFound();
  }

  const linkHints = new Map<string, PublicManifestLinkHint>();
  const scans: GroupManifestScans = new Map();
  const publicReleases = new Map<string, PublicReleaseView>();
  const items = result.rows.flatMap((row) => {
    if (!row.itemId || !row.itemKind || row.itemPosition === null) {
      return [];
    }
    if (withScans && (row.sourceKind === "cloud" || row.sourceKind === "private_github") && row.releaseId
      && !row.metadataOnlyReason && row.sharedByOwner === true && row.scan !== undefined) {
      scans.set(row.itemId, row.scan);
    }
    const publicRelease = publicReleaseView(row);
    if (publicRelease) publicReleases.set(row.itemId, publicRelease);
    const catalogSkillId = row.itemCatalogSkillId || row.syncedCatalogSkillId;
    linkHints.set(row.itemId, {
      catalogSkillId,
      githubUrl: githubUrlFromRow(row),
      isLocalOnly: row.syncedIsLocalOnly === true
    });
    return [{
      id: row.itemId,
      kind: row.itemKind,
      position: row.itemPosition,
      name: row.syncedName || row.itemName || catalogSkillId || row.itemGithubUrl || "Skill",
      description: row.syncedDescription || row.itemDescription || row.savedDescription || null,
      note: row.itemNote,
      catalogSkillId: row.itemCatalogSkillId,
      metadataOnlyReason: row.metadataOnlyReason,
      source: sourceFromRow(row),
      release: releaseFromRow(row),
      syncedIdentity: row.itemKind === "synced"
        ? {
            identityStatus: row.syncedIdentityStatus,
            catalogSkillId: row.syncedCatalogSkillId,
            isCurrent: row.syncedIsCurrent
          }
        : null
    }];
  });

  return {
    input: {
      group: {
        id: first.groupId,
        name: first.groupName,
        description: first.groupDescription,
        slug: first.groupSlug,
        revision: first.groupRevision
      },
      items
    },
    linkHints,
    scans,
    publicReleases
  };
}

function isCloudItem(item: GroupManifestInput["items"][number]): boolean {
  return item.source?.kind === "cloud"
    || item.metadataOnlyReason === "cloud_deleted"
    || item.metadataOnlyReason === "cloud_confirmed_secret"
    || item.metadataOnlyReason === "cloud_too_large"
    || item.metadataOnlyReason === "synced_local_only";
}

/** Private GitHub releases and the owner's cloud-saved skills never reach public viewers. */
function isPrivateSource(item: GroupManifestInput["items"][number]): boolean {
  return item.source?.kind === "private_github" || isCloudItem(item);
}

function publicInput(input: GroupManifestInput, publicReleases: ReadonlyMap<string, PublicReleaseView>): GroupManifestInput {
  return {
    group: input.group,
    items: input.items.map((item) => isPrivateSource(item)
      ? {
          ...item,
          ...(isCloudItem(item) ? { description: null, note: null } : {}),
          source: null,
          release: null,
          metadataOnlyReason: "source_unavailable"
        }
      // A skill from the owner's Mac installing from a public release reads as that release, not the local copy.
      : publicReleases.has(item.id) ? { ...item, description: publicReleases.get(item.id)!.description }
      : item)
  };
}

function publicLinkHints(
  input: GroupManifestInput,
  hints: ReadonlyMap<string, PublicManifestLinkHint>,
  publicReleases: ReadonlyMap<string, PublicReleaseView>
): Map<string, PublicManifestLinkHint> {
  const privateItemIds = new Set(
    input.items
      .filter(isPrivateSource)
      .map((item) => item.id)
  );
  return new Map([...hints].map(([itemId, hint]) => [
    itemId,
    privateItemIds.has(itemId)
      ? { catalogSkillId: null, githubUrl: null, isLocalOnly: true }
      : publicReleases.get(itemId)?.hint ?? hint
  ]));
}

async function buildAuthorizedManifest(
  actor: GroupAccessActor,
  groupId: string,
  capability: GroupAccessCapability,
  client: GroupAccessClient,
  publicView: boolean
): Promise<GroupManifestView> {
  await requireGroupAccess(actor, groupId, capability, client);
  const loaded = await loadGroupManifestInput(groupId, client);
  return {
    manifest: buildGroupManifest(publicView ? publicInput(loaded.input, loaded.publicReleases) : loaded.input),
    linkHints: publicView
      ? publicLinkHints(loaded.input, loaded.linkHints, loaded.publicReleases)
      : loaded.linkHints
  };
}

export async function buildMemberGroupManifest(
  actor: GroupAccessActor,
  groupId: string,
  client: GroupAccessClient
): Promise<GroupManifestView> {
  return buildAuthorizedManifest(actor, groupId, "read", client, false);
}

export async function buildPublicGroupManifestByRoute(
  handle: string,
  groupSlug: string,
  client: GroupAccessClient
): Promise<GroupManifestView> {
  const route = await client.query<{ id: string }>(
    `
      SELECT g.id
      FROM skill_groups g
      JOIN users owner ON owner.id = g.owner_user_id
      WHERE lower(owner.handle) = lower($1)
        AND owner.profile_published = true
        AND g.slug = $2
      LIMIT 1
    `,
    [handle, groupSlug]
  );
  const groupId = route.rows[0]?.id;
  if (!groupId) {
    throw groupNotFound();
  }
  return buildAuthorizedManifest(null, groupId, "public", client, true);
}

export async function buildDeviceGroupManifestByRoute(
  actor: GroupAccessActor,
  handle: string,
  groupSlug: string,
  client: GroupAccessClient
): Promise<GroupManifestView> {
  const route = await client.query<{ id: string }>(
    `
      SELECT g.id
      FROM skill_groups g
      JOIN users owner ON owner.id = g.owner_user_id
      WHERE lower(owner.handle) = lower($1)
        AND g.slug = $2
      LIMIT 1
    `,
    [handle, groupSlug]
  );
  const groupId = route.rows[0]?.id;
  if (!groupId) {
    throw groupNotFound();
  }
  return buildDeviceGroupManifest(actor, groupId, client);
}

/** What a member's Mac (or their own agent) gets for a Set: the public view for anyone else, scans for members. */
export async function buildDeviceGroupManifest(
  actor: GroupAccessActor,
  groupId: string,
  client: GroupAccessClient
): Promise<GroupManifestView> {
  const access = await requireGroupAccess(actor, groupId, "read", client);
  const publicView = access.accessRole === "public";
  // The owner and invitees see what the background scan found before they install; the public never does.
  const loaded = await loadGroupManifestInput(groupId, client, { scans: !publicView });
  const manifest = buildGroupManifest(publicView ? publicInput(loaded.input, loaded.publicReleases) : loaded.input);
  return {
    manifest: publicView ? manifest : withScans(manifest, loaded.scans),
    linkHints: publicView
      ? publicLinkHints(loaded.input, loaded.linkHints, loaded.publicReleases)
      : loaded.linkHints
  };
}

/** Each private item's scan, on the items that still install. */
function withScans(manifest: GroupManifest, scans: GroupManifestScans): GroupManifest {
  if (!scans.size) return manifest;
  return {
    ...manifest,
    items: manifest.items.map((item) => item.installability.status === "installable" && scans.has(item.id)
      ? { ...item, scan: scans.get(item.id) ?? null } : item)
  };
}

export async function withGroupManifestSnapshot<T>(
  pool: GroupManifestPool,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original read or authorization error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function readMemberGroupManifest(
  pool: GroupManifestPool,
  actor: GroupAccessActor,
  groupId: string,
  options: ManifestNameOptions = {},
): Promise<GroupManifestView> {
  const view = await withGroupManifestSnapshot(pool, (client) =>
    buildMemberGroupManifest(actor, groupId, client));
  return withCatalogInstallNames(view, options);
}

export async function readPublicGroupManifestByRoute(
  pool: GroupManifestPool,
  handle: string,
  groupSlug: string,
  options: ManifestNameOptions = {},
): Promise<GroupManifestView> {
  const view = await withGroupManifestSnapshot(pool, (client) =>
    buildPublicGroupManifestByRoute(handle, groupSlug, client));
  return withCatalogInstallNames(view, options);
}

export async function readDeviceGroupManifestByRoute(
  pool: GroupManifestPool,
  actor: GroupAccessActor,
  handle: string,
  groupSlug: string,
  options: ManifestNameOptions = {},
): Promise<GroupManifestView> {
  const view = await withGroupManifestSnapshot(pool, (client) =>
    buildDeviceGroupManifestByRoute(actor, handle, groupSlug, client));
  return withCatalogInstallNames(view, options);
}

/** The same view by Set ID, for the signed-in person's own agents. */
export async function readDeviceGroupManifest(
  pool: GroupManifestPool,
  actor: GroupAccessActor,
  groupId: string,
  options: ManifestNameOptions = {},
): Promise<GroupManifestView> {
  const view = await withGroupManifestSnapshot(pool, (client) =>
    buildDeviceGroupManifest(actor, groupId, client));
  return withCatalogInstallNames(view, options);
}
