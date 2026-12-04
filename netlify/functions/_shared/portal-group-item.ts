import type { Pool } from "pg";
import { scanSummarySql, type CloudScanSummary } from "./cloud-save.js";
import type { GroupAccessRole } from "./group-access.js";
import { itemsWithSyncedCopy, setItemViewOnly } from "./set-item-view-only.js";
import { newerLibraryReleaseSql } from "./set-library-updates.js";
import { scanStatusSql, shownUpdateSql } from "./set-update-policy.js";
import { sharedSourceSql, takesSourceUpdatesSql } from "./set-contributors.js";

/** The Set's updates setting, in readPortalGroupItems' query. */
const SET_POLICY = "(SELECT update_policy FROM skill_groups WHERE id = $1)";

export type PortalGroupItemRow = {
  id: string;
  kind: string;
  syncedSkillId: string | null;
  catalogSkillId: string | null;
  itemGithubUrl: string | null;
  snapshotName: string | null;
  snapshotDescription: string | null;
  note: string | null;
  position: number;
  skillName: string | null;
  skillDescription: string | null;
  /** The saved skill's description, from its SKILL.md: what a Set item shared from a saved copy goes by. */
  savedDescription?: string | null;
  githubUrl: string | null;
  source: string | null;
  sourceKind?: string | null;
  /** The item's public source: its library skill, or its GitHub repository, folder and version. */
  sourceCatalogSkillId?: string | null;
  sourceRepositorySlug?: string | null;
  sourceNormalizedRoot?: string | null;
  releaseCommitSha?: string | null;
  metadataOnlyReason?: string | null;
  releaseId?: string | null;
  /** The owner's newest saved version when the owner is asked about it (the Set's updates setting), for owners only. */
  savedReleaseId?: string | null;
  /** Owner only: the cloud save key of the item's saved skill, so My skills can tell it's in the Set. */
  savedKey?: string | null;
  /** The item's source may be shared through the Set: the owner's, or a contributor's they added (not a copied Set's). */
  sharedByOwner?: boolean | null;
  /** Who added it, when that's not the Set's owner: "you" for the person reading, else their name. */
  addedBy?: string | null;
  /** The person reading added it (a contributor can take out what they added). */
  addedByViewer?: boolean | null;
  /** The person reading owns the item's saved skill. */
  viewerOwnsSource?: boolean | null;
  /** The background scan of the shared version; null before its first scan. Private items only. */
  scan?: CloudScanSummary | null;
  /** Owner only: a view-only item whose skill has since synced, so the owner can share that version. */
  syncedCopyReady?: boolean;
  /** Owner only: the item was added from one of the owner's own Macs, so its synced version can be shared here. */
  ownSyncedSkill?: boolean | null;
  /** Owner only: the library's newer version of a library skill in the Set, when the owner is asked about it. */
  libraryReleaseId?: string | null;
};

/** A public GitHub release's folder at its version, as the Set's public page links it. */
function publicReleaseUrl(row: PortalGroupItemRow): string | null {
  if (row.sourceKind !== "public_github" || !row.sourceRepositorySlug || !row.sourceNormalizedRoot || !row.releaseCommitSha) return null;
  const folder = row.sourceNormalizedRoot === "." ? "" : `/${row.sourceNormalizedRoot}`;
  return `https://github.com/${row.sourceRepositorySlug}/tree/${row.releaseCommitSha}${folder}`;
}

export function portalGroupItem(row: PortalGroupItemRow, role: GroupAccessRole) {
  const shared = role !== "public" && (row.sourceKind === "cloud" || row.sourceKind === "private_github") && !!row.releaseId
    && !row.metadataOnlyReason && row.sharedByOwner === true;
  const publicCloudItem = role === "public" && (row.sourceKind === "cloud"
    || row.metadataOnlyReason === "cloud_deleted"
    || row.metadataOnlyReason === "cloud_confirmed_secret"
    || row.metadataOnlyReason === "cloud_too_large"
    || row.metadataOnlyReason === "synced_local_only");
  // A skill from the owner's Mac that installs from a public release: the library's, or a public GitHub folder's.
  const publicRelease = row.kind === "synced" && !!row.releaseId && !row.metadataOnlyReason
    && (row.sourceKind === "catalog" || row.sourceKind === "public_github");
  const libraryRelease = publicRelease && row.sourceKind === "catalog" && !!row.sourceCatalogSkillId;
  // Public viewers see that release's details, never the owner's local copy's description or git remote: the
  // library's (by its ID), or the description and folder of the public SKILL.md it was pinned to.
  const asPublicRelease = role === "public" && publicRelease;
  return {
    id: row.id,
    kind: row.kind,
    ...(role === "owner" ? { syncedSkillId: row.kind === "synced" ? row.syncedSkillId ?? null : null } : {}),
    // A library skill's ID is public (its name already falls back to it), so everyone gets it and sees the library's details.
    ...(row.kind === "catalog" ? { catalogSkillId: row.catalogSkillId ?? null }
      : libraryRelease ? { catalogSkillId: row.sourceCatalogSkillId }
      : role === "owner" ? { catalogSkillId: null } : {}),
    name: row.skillName || row.snapshotName || row.catalogSkillId || row.itemGithubUrl || "Skill",
    description: publicCloudItem ? ""
      : asPublicRelease ? (row.sourceKind === "public_github" ? row.snapshotDescription : null) || row.note || ""
      : row.skillDescription || row.snapshotDescription || row.savedDescription || row.note || "",
    githubUrl: publicCloudItem ? null
      : asPublicRelease ? publicReleaseUrl(row)
      : row.githubUrl || row.itemGithubUrl || null,
    source: publicCloudItem ? row.kind : row.source || row.kind,
    position: row.position,
    // Shared from the owner's cloud save; the owner also learns when a newer version is saved.
    ...(row.sourceKind === "cloud" && role !== "public" ? { cloudShared: true } : {}),
    // Only for the reader's own saved skill (the owner's, or a contributor's): a duplicated Set's item is someone else's.
    ...(role !== "public" && row.sourceKind === "cloud" && row.savedKey && row.sharedByOwner === true
      && (role === "owner" ? row.viewerOwnsSource !== false : row.viewerOwnsSource === true) ? { cloudKey: row.savedKey } : {}),
    // Who added it, when someone other than the owner did (a contributor).
    ...(role !== "public" && row.addedBy ? { addedBy: row.addedBy } : {}),
    // A contributor can take out what they added.
    ...(role !== "public" && role !== "owner" && row.addedByViewer === true ? { removable: true } : {}),
    // Invitees and the owner can read a private item's instructions on the web (same check as the download).
    ...(shared ? { sharedReleaseId: row.releaseId } : {}),
    // What the background scan found in that version, so people see it before they install: file and line, never the text.
    ...(shared ? { scan: row.scan ?? null } : {}),
    ...(role === "owner" && row.sourceKind === "cloud" && row.sharedByOwner === true && !row.metadataOnlyReason
      && row.savedReleaseId && row.savedReleaseId !== row.releaseId ? { updateAvailable: true } : {}),
    // A library skill the library has changed since it went in the Set; the owner decides whether to move it.
    ...(role === "owner" && row.sourceKind === "catalog" && row.libraryReleaseId ? { updateAvailable: true } : {}),
    // People can't install it: the web says so, and why (anyone else just learns it can't be installed).
    ...(row.metadataOnlyReason ? { viewOnly: role === "public" ? "unavailable" : setItemViewOnly(row.metadataOnlyReason) } : {}),
    // Only a skill from the owner's own Mac can be fixed here; another person's (a copied Set) or one whose saved
    // copy is gone without a Mac copy to go by has to be removed or added again.
    ...(role === "owner" && row.metadataOnlyReason && row.kind === "synced" && row.ownSyncedSkill === true ? { fixableHere: true } : {}),
    ...(role === "owner" && row.syncedCopyReady ? { syncedCopyReady: true } : {}),
  };
}

type Queryable = Pick<Pool, "query">;

/** A Set's items as the role reading them may see them, in order. `viewerUserId`: the person reading, when signed in. */
export async function readPortalGroupItems(db: Queryable, groupId: string, role: GroupAccessRole, viewerUserId: string | null = null) {
  const result = await db.query<PortalGroupItemRow>(
    `
      SELECT
        i.id,
        i.kind,
        CASE WHEN $2 = 'owner' THEN i.synced_skill_id ELSE NULL END AS "syncedSkillId",
        i.catalog_skill_id AS "catalogSkillId",
        i.github_url AS "itemGithubUrl",
        i.name AS "snapshotName",
        i.description AS "snapshotDescription",
        i.note,
        i.position,
        s.name AS "skillName",
        s.description AS "skillDescription",
        -- Only when the Set holds the saved version it describes.
        CASE WHEN saved.current_release_id = i.release_id THEN saved.skill_description END AS "savedDescription",
        s.github_url AS "githubUrl",
        s.source,
        src.kind AS "sourceKind",
        src.catalog_skill_id AS "sourceCatalogSkillId",
        src.repository_slug AS "sourceRepositorySlug",
        src.normalized_root AS "sourceNormalizedRoot",
        release.commit_sha AS "releaseCommitSha",
        i.metadata_only_reason AS "metadataOnlyReason",
        i.release_id AS "releaseId",
        -- A duplicated Set holds someone else's version, which only that person's Sets (or a Set they added it to as a
        -- contributor) can share.
        ${sharedSourceSql("src", "i", "g")} AS "sharedByOwner",
        CASE WHEN i.added_by_user_id IS NOT NULL AND i.added_by_user_id <> g.owner_user_id
          THEN CASE WHEN i.added_by_user_id = $3::uuid THEN 'you' ELSE COALESCE(adder.display_name, 'Someone') END
        END AS "addedBy",
        (i.added_by_user_id = $3::uuid) AS "addedByViewer",
        CASE WHEN $3::uuid IS NULL THEN NULL ELSE src.owner_user_id = $3::uuid END AS "viewerOwnsSource",
        -- The owner's newer saved version, only for their own skill (not one copied from another person's Set) and
        -- only when it can be shared (a version with a key or password they confirmed never goes in a Set), and
        -- only when the Set's updates setting asks the owner about it.
        CASE WHEN $2 = 'owner' AND ${takesSourceUpdatesSql("src", "i", "g")}
          AND NOT COALESCE('confirmed_secret' = ANY(newest_cloud.labels), false)
          AND saved.current_release_id IS DISTINCT FROM i.release_id
          AND ${shownUpdateSql(SET_POLICY, scanStatusSql("newest_saved.tree_sha"))}
          THEN saved.current_release_id ELSE NULL END AS "savedReleaseId",
        CASE WHEN $2 = 'owner' OR src.owner_user_id = $3::uuid THEN saved.skill_key ELSE NULL END AS "savedKey",
        CASE WHEN $2 = 'owner' THEN s.user_id = (SELECT owner_user_id FROM skill_groups WHERE id = $1) END AS "ownSyncedSkill",
        CASE WHEN $2 = 'owner' AND src.kind = 'catalog' AND i.release_id IS NOT NULL
          AND NOT (SELECT is_favorites FROM skill_groups WHERE id = $1) AND ${shownUpdateSql(SET_POLICY, null)}
          THEN ${newerLibraryReleaseSql("i.source_id", "i.release_id")} END AS "libraryReleaseId",
        -- The background scan of the version people install, for private items only (public ones aren't scanned yet).
        CASE WHEN $2 <> 'public' AND src.kind IN ('cloud', 'private_github') AND i.metadata_only_reason IS NULL
          THEN ${scanSummarySql("release.tree_sha")} END AS scan
      FROM skill_group_items i
      JOIN skill_groups g ON g.id = i.group_id
      LEFT JOIN users adder ON adder.id = i.added_by_user_id
      LEFT JOIN synced_skills s ON s.id = i.synced_skill_id
      LEFT JOIN skill_sources src ON src.id = i.source_id
      LEFT JOIN cloud_saved_skills saved ON saved.source_id = i.source_id
      LEFT JOIN cloud_releases newest_cloud ON newest_cloud.release_id = saved.current_release_id
      LEFT JOIN skill_releases newest_saved ON newest_saved.id = saved.current_release_id
      LEFT JOIN skill_releases release ON release.id = i.release_id
      WHERE i.group_id = $1
      ORDER BY i.position ASC
    `,
    [groupId, role, viewerUserId]
  );
  // The owner's view-only skills from their own Macs that have synced since: the owner can share that version now.
  // Only a hint: if working it out fails, the Set still loads, just without the share button.
  const candidates = role === "owner" ? result.rows.flatMap(row => row.kind === "synced" && row.metadataOnlyReason
    && row.syncedSkillId && row.ownSyncedSkill === true ? [{ id: row.id, syncedSkillId: row.syncedSkillId }] : []) : [];
  let ready = new Set<string>();
  if (candidates.length) {
    try {
      const owner = (await db.query<{ ownerUserId: string }>(
        `SELECT owner_user_id AS "ownerUserId" FROM skill_groups WHERE id = $1`, [groupId])).rows[0]?.ownerUserId;
      if (owner) ready = await itemsWithSyncedCopy(db, owner, groupId, candidates);
    } catch (error) {
      console.error("Set item share check failed", error instanceof Error ? error.message : error);
    }
  }
  return result.rows.map((row) => portalGroupItem({ ...row, syncedCopyReady: ready.has(row.id) }, role));
}
