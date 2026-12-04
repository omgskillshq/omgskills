import type { PoolClient } from "pg";
import { getPgPool } from "./db.js";
import { validateCompleteItemOrder } from "./group-behavior.js";
import {
  appendSkillRelease,
  incrementGroupRevision,
  lockGroupForMutation,
  upsertPublicSkillSource,
  type PublicSkillSourceInput,
} from "./group-storage.js";
import type { SkillPackageCoordinates } from "./skill-package.js";
import type { PreparedPublicRelease } from "./public-releases.js";
import { recordSetItemChange, recordSetUpdate, type SetUpdateApproval } from "./set-history.js";
import { takesSourceUpdatesSql } from "./set-contributors.js";
import { lockCloudKey } from "./cloud-save.js";

export type GroupItemInput = {
  kind: "synced" | "catalog" | "github";
  syncedSkillId?: string | null;
  catalogSkillId?: string | null;
  githubUrl?: string | null;
  name?: string | null;
  description?: string | null;
  note?: string | null;
};

export type GroupItemPublication =
  | {
      kind: "release";
      source: PublicSkillSourceInput;
      coordinates: SkillPackageCoordinates;
      createdBy: string;
    }
  | { kind: "metadata_only"; reason: string }
  /**
   * The owner's own skill: its saved cloud version when there is one, otherwise its public version
   * (`publicFallback`, when it has one), otherwise view-only for `fallback`.
   * `required`: a skill added from My skills by its saved copy alone; without one it isn't added.
   */
  | {
      kind: "cloud";
      ownerUserId: string;
      skillKey: string;
      fallback: string;
      required?: boolean;
      /** With the public SKILL.md's description, which the item shows instead of the owner's local one. */
      publicFallback?: PreparedPublicRelease & { description?: string | null };
    };

type CloudVersion = { sourceId: string; releaseId: string; confirmedSecret: boolean };

/**
 * The owner's current saved version of a skill, locked against a delete until the caller commits.
 * Callers take this before the group lock: a cloud delete locks the saved row first, then groups.
 */
async function lockCurrentCloudVersion(
  client: PoolClient,
  where: { ownerUserId: string; skillKey: string } | { ownerUserId: string; sourceId: string }
): Promise<CloudVersion | null> {
  const bySource = "sourceId" in where;
  const result = await client.query<CloudVersion>(
    `
      SELECT saved.source_id AS "sourceId", saved.current_release_id AS "releaseId",
        COALESCE('confirmed_secret' = ANY(cloud.labels), false) AS "confirmedSecret"
      FROM cloud_saved_skills saved
      JOIN cloud_releases cloud ON cloud.release_id = saved.current_release_id
      WHERE saved.user_id = $1 AND ${bySource ? "saved.source_id = $2::uuid" : "saved.skill_key = $2"}
      FOR SHARE OF saved
    `,
    [where.ownerUserId, bySource ? where.sourceId : where.skillKey]
  );
  return result.rows[0] ?? null;
}

/**
 * Whether the Set already holds this public skill: the library skill (as a library item, or pinned to its release),
 * or the same public GitHub folder. Read with the Set locked. `exceptItemId`: the item being changed.
 */
export async function setHoldsPublicSource(
  client: Pick<PoolClient, "query">,
  groupId: string,
  source: PreparedPublicRelease["source"],
  exceptItemId: string | null = null,
): Promise<boolean> {
  const catalogSkillId = source.kind === "catalog" ? source.catalogSkillId : null;
  const repositoryId = source.kind === "public_github" ? source.repositoryId : null;
  const found = await client.query(
    `
      SELECT 1 FROM skill_group_items item
      LEFT JOIN skill_sources source ON source.id = item.source_id
      WHERE item.group_id = $1 AND ($4::uuid IS NULL OR item.id <> $4::uuid)
        AND (
          ($2::text IS NOT NULL AND (item.catalog_skill_id = $2 OR (source.kind = 'catalog' AND source.catalog_skill_id = $2)))
          OR ($3::text IS NOT NULL AND source.kind = 'public_github' AND source.repository_id = $3 AND source.normalized_root = $5)
        )
      LIMIT 1
    `,
    [groupId, catalogSkillId, repositoryId, exceptItemId, source.normalizedRoot],
  );
  return found.rows.length > 0;
}

export async function addGroupItemWithClient(
  client: PoolClient,
  groupId: string,
  item: GroupItemInput,
  publication?: GroupItemPublication,
  /** `addedBy`: who added it (the owner, or a contributor), kept with it and in the Set's history. */
  options: { incrementRevision?: boolean; addedBy?: string } = {},
) {
  // A public version goes in only while no copy is saved: a first save of this key waits for this to commit (or this
  // sees it), as saves take the same lock. Taken before any row lock, as saves do.
  if (publication?.kind === "cloud" && publication.publicFallback) {
    await lockCloudKey(client, publication.ownerUserId, publication.skillKey);
  }
  const cloud = publication?.kind === "cloud"
    ? await lockCurrentCloudVersion(client, publication)
    : null;
  if (publication?.kind === "cloud" && publication.required && !cloud) {
    throw new Response("Saved skill is unavailable", { status: 409 });
  }
  // Without a shareable copy there's nothing to add it by; the owner confirmed it holds a key or password.
  if (publication?.kind === "cloud" && publication.required && cloud?.confirmedSecret) {
    throw new Response("This skill has a key or password, so it can't be shared in a Set", { status: 409 });
  }
  await lockGroupForMutation(client, groupId);
  let snapshotName = item.name ?? null;
  let snapshotDescription = item.description ?? null;

  // Serialize the identity check with the insert, including saves from other tabs.
  if (item.kind === "catalog" && item.catalogSkillId) {
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM skill_group_items WHERE group_id = $1 AND kind = 'catalog' AND catalog_skill_id = $2 LIMIT 1",
      [groupId, item.catalogSkillId]
    );
    if (existing.rowCount) {
      throw new Response("Skill is already in this group", { status: 409 });
    }
  }

  // A skill shared from its saved copy is in the Set once, whether added from a Mac's copy or the saved one.
  if (cloud && !cloud.confirmedSecret) {
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM skill_group_items WHERE group_id = $1 AND source_id = $2 LIMIT 1",
      [groupId, cloud.sourceId]
    );
    if (existing.rowCount) {
      throw new Response("Skill is already in this group", { status: 409 });
    }
  }
  if (item.syncedSkillId) {
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM skill_group_items WHERE group_id = $1 AND synced_skill_id = $2 LIMIT 1",
      [groupId, item.syncedSkillId]
    );
    if (existing.rowCount) {
      throw new Response("Skill is already in this group", { status: 409 });
    }
    const syncedSkill = await client.query<{ name: string; description: string | null }>(
      "SELECT name, description FROM synced_skills WHERE id = $1 LIMIT 1",
      [item.syncedSkillId]
    );
    snapshotName = snapshotName ?? syncedSkill.rows[0]?.name ?? null;
    snapshotDescription = snapshotDescription ?? syncedSkill.rows[0]?.description ?? null;
  }

  const positionResult = await client.query<{ next_position: number }>(
    "SELECT COALESCE(MAX(position) + 1, 0)::int AS next_position FROM skill_group_items WHERE group_id = $1",
    [groupId]
  );
  const position = positionResult.rows[0]?.next_position ?? 0;
  let sourceId: string | null = null;
  let releaseId: string | null = null;
  let metadataOnlyReason: string | null = null;
  // The public release it's pinned to: one known up front, or the public version of an owner's skill with no saved
  // copy, unless the Set already holds that public skill (it stays view-only rather than appear twice).
  const publicFallback = publication?.kind === "cloud" && !cloud && publication.publicFallback
    && !await setHoldsPublicSource(client, groupId, publication.publicFallback.source)
    ? publication.publicFallback : null;
  const release = publication?.kind === "release" ? publication : publicFallback;
  // Pinned to its public version: it shows that version's description, not the owner's local copy's.
  if (publicFallback) snapshotDescription = publicFallback.description ?? null;
  if (release) {
    sourceId = await upsertPublicSkillSource(client, release.source);
    releaseId = await appendSkillRelease(client, {
      sourceId,
      ...release.coordinates,
      createdBy: release.createdBy,
    });
  } else if (publication?.kind === "metadata_only") {
    metadataOnlyReason = publication.reason.trim();
  } else if (publication?.kind === "cloud") {
    // A version with a key or password the owner confirmed is never shared.
    if (cloud && !cloud.confirmedSecret) {
      sourceId = cloud.sourceId;
      releaseId = cloud.releaseId;
    } else {
      metadataOnlyReason = cloud ? "cloud_confirmed_secret" : publication.fallback;
    }
  }
  // A skill from a Mac pinned to a library release names that library skill, as the Set's manifest checks it by.
  const catalogSkillId = item.catalogSkillId
    ?? (item.kind === "synced" && release?.source.kind === "catalog" ? release.source.catalogSkillId : null);
  const result = await client.query<{ id: string }>(
    `
      INSERT INTO skill_group_items (
        group_id, kind, synced_skill_id, catalog_skill_id, github_url, name,
        description, note, position, source_id, release_id, metadata_only_reason, added_by_user_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id
    `,
    [
      groupId,
      item.kind,
      item.syncedSkillId ?? null,
      catalogSkillId,
      item.githubUrl ?? null,
      snapshotName,
      snapshotDescription,
      item.note ?? null,
      position,
      sourceId,
      releaseId,
      metadataOnlyReason,
      options.addedBy ?? null,
    ]
  );
  if (options.addedBy) {
    await recordSetItemChange(client, { groupId, itemId: result.rows[0].id, event: "item_added", by: options.addedBy });
  }
  if (options.incrementRevision !== false) {
    await incrementGroupRevision(client, groupId);
  }

  return { itemId: result.rows[0].id, position };
}

export async function addGroupItem(
  groupId: string,
  item: GroupItemInput,
  publication?: GroupItemPublication,
) {
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN");
    const result = await addGroupItemWithClient(client, groupId, item, publication);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Takes a skill out of the Set. `removedBy` goes in the Set's history; `onlyAddedBy` limits it to a skill that person
 * added (a contributor takes out only their own).
 */
export async function deleteGroupItemWithClient(
  client: PoolClient,
  groupId: string,
  itemId: string,
  options: { removedBy?: string; onlyAddedBy?: string } = {}
) {
  await lockGroupForMutation(client, groupId);
  const found = await client.query(
    "SELECT 1 FROM skill_group_items WHERE group_id = $1 AND id = $2 AND ($3::uuid IS NULL OR added_by_user_id = $3::uuid)",
    [groupId, itemId, options.onlyAddedBy ?? null]
  );
  if (!found.rowCount) {
    return false;
  }
  if (options.removedBy) {
    await recordSetItemChange(client, { groupId, itemId, event: "item_removed", by: options.removedBy });
  }
  await client.query("DELETE FROM skill_group_items WHERE group_id = $1 AND id = $2", [groupId, itemId]);

  await client.query(
    `
      WITH ordered AS (
        SELECT
          id,
          (row_number() OVER (ORDER BY position ASC, created_at ASC, id ASC) - 1)::int AS position
        FROM skill_group_items
        WHERE group_id = $1
      )
      UPDATE skill_group_items item
      SET position = ordered.position
      FROM ordered
      WHERE item.id = ordered.id
    `,
    [groupId]
  );
  await incrementGroupRevision(client, groupId);
  return true;
}

export async function reorderGroupItemsWithClient(
  client: PoolClient,
  groupId: string,
  requestedItemIds: unknown
) {
  await lockGroupForMutation(client, groupId);
  const current = await client.query<{ id: string }>(
    `
      SELECT id
      FROM skill_group_items
      WHERE group_id = $1
      ORDER BY position ASC, created_at ASC, id ASC
      FOR UPDATE
    `,
    [groupId]
  );
  const itemIds = validateCompleteItemOrder(
    current.rows.map((row) => row.id),
    requestedItemIds
  );
  const changed = itemIds.some((itemId, index) => itemId !== current.rows[index].id);
  if (!changed) {
    return { itemIds, changed: false };
  }

  await client.query(
    `
      UPDATE skill_group_items item
      SET position = requested.position
      FROM (
        SELECT id, (ordinality - 1)::int AS position
        FROM unnest($2::uuid[]) WITH ORDINALITY AS ordered(id, ordinality)
      ) AS requested
      WHERE item.group_id = $1 AND item.id = requested.id
    `,
    [groupId, itemIds]
  );
  await incrementGroupRevision(client, groupId);
  return { itemIds, changed: true };
}

export async function recordAnalytics(eventName: string, fields: {
  groupId?: string | null;
  profileUserId?: string | null;
  skillItemId?: string | null;
}) {
  await getPgPool().query(
    `
      INSERT INTO analytics_events (event_name, group_id, profile_user_id, skill_item_id)
      VALUES ($1, $2, $3, $4)
    `,
    [eventName, fields.groupId ?? null, fields.profileUserId ?? null, fields.skillItemId ?? null]
  );
}

export type CloudGroupItemUpdate = { itemId: string; releaseId: string; updated: boolean };

/**
 * Moves a Set's copy of a saved skill to its newest saved version ("Update Set"): the owner's own saved skill, or one
 * a contributor added while they're still a contributor.
 */
export async function updateCloudGroupItemWithClient(
  client: PoolClient,
  groupId: string,
  itemId: string,
  /** Who approved it (null: auto-update), and the version they reviewed: refused when a newer one was saved since. */
  { reviewedReleaseId, approvedBy }: SetUpdateApproval
): Promise<CloudGroupItemUpdate> {
  const item = await client.query<{ sourceId: string; sourceOwnerId: string }>(
    `
      SELECT item.source_id AS "sourceId", source.owner_user_id AS "sourceOwnerId"
      FROM skill_group_items item
      JOIN skill_groups g ON g.id = item.group_id
      JOIN skill_sources source ON source.id = item.source_id
      WHERE item.id = $1 AND item.group_id = $2 AND source.kind = 'cloud' AND ${takesSourceUpdatesSql("source", "item", "g")}
    `,
    [itemId, groupId]
  );
  const found = item.rows[0];
  if (!found) throw new Response("Saved skill not found in this Set", { status: 404 });
  const current = await lockCurrentCloudVersion(client, { ownerUserId: found.sourceOwnerId, sourceId: found.sourceId });
  if (!current) throw new Response("Saved skill not found in this Set", { status: 404 });
  if (current.confirmedSecret) {
    throw new Response("The newest version has a key or password, so it can't be shared", { status: 409 });
  }
  if (reviewedReleaseId !== undefined && reviewedReleaseId !== current.releaseId) {
    throw new Response("A newer version was saved since you looked. Review it again.", { status: 409 });
  }
  await lockGroupForMutation(client, groupId);
  // The version it had, read with the Set locked, for its history.
  const moved = await client.query<{ fromReleaseId: string }>(
    `
      UPDATE skill_group_items item SET release_id = $3
      FROM (SELECT id, release_id FROM skill_group_items WHERE id = $1) prior, skill_groups g, skill_sources source
      WHERE item.id = prior.id AND item.group_id = $2 AND item.source_id = $4 AND item.release_id IS DISTINCT FROM $3
        AND g.id = item.group_id AND source.id = item.source_id
        -- Read again with the Set locked: a contributor taken off the list meanwhile no longer sends new versions.
        AND ${takesSourceUpdatesSql("source", "item", "g")}
      RETURNING prior.release_id AS "fromReleaseId"
    `,
    [itemId, groupId, current.releaseId, found.sourceId]
  );
  if (moved.rowCount) {
    await incrementGroupRevision(client, groupId);
    await recordSetUpdate(client, { groupId, itemId, fromReleaseId: moved.rows[0].fromReleaseId, toReleaseId: current.releaseId, approvedBy });
  }
  return { itemId, releaseId: current.releaseId, updated: Boolean(moved.rowCount) };
}

/**
 * Puts the owner's synced version of a view-only Set item in the Set, so people can install it: the item was
 * added from a Mac before the skill synced, or while its synced version held a key the owner confirmed.
 */
export async function shareSyncedCopyWithClient(
  client: PoolClient,
  groupId: string,
  itemId: string,
  ownerUserId: string,
  skillKey: string,
): Promise<{ itemId: string; releaseId: string }> {
  const cloud = await lockCurrentCloudVersion(client, { ownerUserId, skillKey });
  if (!cloud) throw new Response("This skill hasn't synced yet. Check it in My skills.", { status: 409 });
  if (cloud.confirmedSecret) {
    throw new Response("Its synced version has a key or password, so it can't be shared", { status: 409 });
  }
  await lockGroupForMutation(client, groupId);
  const duplicate = await client.query(
    "SELECT 1 FROM skill_group_items WHERE group_id = $1 AND source_id = $2 AND id <> $3 LIMIT 1",
    [groupId, cloud.sourceId, itemId]
  );
  if (duplicate.rowCount) throw new Response("Its synced copy is already in this Set", { status: 409 });
  const shared = await client.query(
    `
      UPDATE skill_group_items SET source_id = $3, release_id = $4, metadata_only_reason = NULL
      WHERE id = $1 AND group_id = $2 AND kind = 'synced' AND metadata_only_reason IS NOT NULL
    `,
    [itemId, groupId, cloud.sourceId, cloud.releaseId]
  );
  if (!shared.rowCount) throw new Response("This skill changed. Refresh and try again.", { status: 409 });
  await incrementGroupRevision(client, groupId);
  return { itemId, releaseId: cloud.releaseId };
}
