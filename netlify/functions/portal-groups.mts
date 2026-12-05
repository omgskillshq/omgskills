import type { Config, Context } from "@netlify/functions";
import { takesSourceUpdatesSql } from "./_shared/set-contributors.js";
import { getPgPool } from "./_shared/db.js";
import { parseGroupVisibility } from "./_shared/group-behavior.js";
import {
  addGroupItemWithClient,
  type GroupItemPublication,
} from "./_shared/group-items.js";
import { resolveCreateGroupSlug } from "./_shared/group-slug.js";
import { findOwnedGroupIds, requireGroupAccess } from "./_shared/group-access.js";
import { errorResponse, jsonResponse, optionsResponse } from "./_shared/http.js";
import { PublicReleaseResolutionError, resolveCatalogPublicRelease, type PreparedPublicRelease } from "./_shared/public-releases.js";
import {
  cloudSkipReasonOf,
  hasSavedCloudCopy,
  prepareSyncedGroupPublication,
  publicationForSyncedSkill,
  resolveSyncedPublicRelease,
  sameSyncedGroupPublicationIdentity,
  type SyncedGroupPublicationIdentity,
  type SyncedPublicSource,
} from "./_shared/synced-group-publication.js";
import { cloudKeyOf, keyInputs, type KeyInputs } from "./_shared/synced-cloud-key.js";
import { newerLibraryReleaseSql } from "./_shared/set-library-updates.js";
import { scanStatusSql, shownUpdateSql } from "./_shared/set-update-policy.js";
import { requirePortalUser } from "./_shared/user.js";
import { recordActivity } from "./_shared/activity.js";
import { optionalString, requireJsonObject, requireString } from "./_shared/validation.js";

const readDependencies = { getPgPool, requirePortalUser, findOwnedGroupIds, requireGroupAccess };

async function listGroups(req: Request, dependencies = readDependencies) {
  const { getPgPool, requirePortalUser, findOwnedGroupIds, requireGroupAccess } = dependencies;
  const user = await requirePortalUser(req);
  const pool = getPgPool();
  const candidateIds = await findOwnedGroupIds(user.id, pool);
  const accessibleIds = (await Promise.all(
    candidateIds.map(async (groupId) => {
      await requireGroupAccess(user, groupId, "manage", pool);
      return groupId;
    })
  ));
  if (accessibleIds.length === 0) {
    return jsonResponse(req, { groups: [] });
  }
  const result = await pool.query(
    `
      SELECT
        g.id,
        g.name,
        g.description,
        g.slug,
        g.visibility,
        g.is_favorites AS "isFavorites",
        g.disabled_at AS "disabledAt",
        g.update_policy AS "updatePolicy",
        count(DISTINCT i.id)::int AS "itemCount",
        -- The owner's own saved skills (and those contributors added) with a newer saved version than the Set has (same
        -- rule as the item's flag).
        -- Library skills count too, once the library has a newer version. Only what the Set's updates setting asks
        -- the owner about: none when frozen, and under auto only a saved version the scan flagged.
        count(DISTINCT i.id) FILTER (WHERE (${takesSourceUpdatesSql("src", "i", "g")} AND i.metadata_only_reason IS NULL
          AND saved.current_release_id IS DISTINCT FROM i.release_id
          AND NOT COALESCE('confirmed_secret' = ANY(newest_cloud.labels), false)
          AND ${shownUpdateSql("g.update_policy", scanStatusSql("newest_saved.tree_sha"))})
          OR (library.release_id IS NOT NULL AND ${shownUpdateSql("g.update_policy", null)}))::int AS "updateCount",
        count(DISTINCT a.id)::int AS "allowedEmailCount",
        COALESCE(
          jsonb_agg(DISTINCT jsonb_build_object('id', a.id, 'email', a.email, 'canContribute', a.can_contribute)) FILTER (WHERE a.id IS NOT NULL),
          '[]'::jsonb
        ) AS "allowedEmails",
        COALESCE(
          array_agg(DISTINCT i.synced_skill_id) FILTER (WHERE i.synced_skill_id IS NOT NULL),
          ARRAY[]::uuid[]
        ) AS "syncedSkillIds"
      FROM skill_groups g
      LEFT JOIN skill_group_items i ON i.group_id = g.id
      LEFT JOIN skill_sources src ON src.id = i.source_id AND src.kind = 'cloud'
      LEFT JOIN cloud_saved_skills saved ON saved.source_id = i.source_id
      LEFT JOIN cloud_releases newest_cloud ON newest_cloud.release_id = saved.current_release_id
      LEFT JOIN skill_releases newest_saved ON newest_saved.id = saved.current_release_id
      -- Any item holding a library release (one added from a Mac too); Favorites aren't reviewed.
      LEFT JOIN LATERAL (
        SELECT ${newerLibraryReleaseSql("i.source_id", "i.release_id")} AS release_id
        WHERE i.release_id IS NOT NULL AND NOT g.is_favorites
      ) library ON true
      LEFT JOIN skill_group_allowed_emails a ON a.group_id = g.id
      WHERE g.id = ANY($1::uuid[])
      GROUP BY g.id
      ORDER BY g.created_at DESC
    `,
    [accessibleIds]
  );

  return jsonResponse(req, { groups: result.rows });
}

const PUBLIC_LOOKUPS_AT_ONCE = 4;

/**
 * Runs the tasks, at most `limit` at once. Rejects with the first failure once every started task has settled, so no
 * task's failure goes unhandled; tasks not started yet are skipped after one fails.
 */
export async function runLimited(tasks: (() => Promise<void>)[], limit: number): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | null = null;
  const worker = async () => {
    while (!failed && next < tasks.length) {
      const task = tasks[next++];
      try {
        await task();
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  if (failed) throw (failed as { error: unknown }).error;
}

const createDependencies = {
  getPgPool, requirePortalUser, prepareSyncedGroupPublication,
  resolveCatalogPublicRelease, addGroupItemWithClient, cloudKeyOf,
  resolveSyncedPublicRelease: resolveSyncedPublicRelease as (skill: SyncedPublicSource) => Promise<PreparedPublicRelease | null>,
};

export async function createGroup(req: Request, dependencies = createDependencies) {
  const { getPgPool, requirePortalUser, prepareSyncedGroupPublication,
    resolveCatalogPublicRelease, addGroupItemWithClient, cloudKeyOf, resolveSyncedPublicRelease } = dependencies;
  const user = await requirePortalUser(req);
  const body = await requireJsonObject(req);
  const name = requireString(body?.name, "name", 120);
  const description = optionalString(body?.description, 1000);
  const isFavorites = body?.isFavorites === true;
  const visibility = isFavorites
    ? "public"
    : body?.visibility === undefined
      ? "private"
      : parseGroupVisibility(body.visibility);
  const syncedSkillIds = Array.isArray(body?.syncedSkillIds) ? body.syncedSkillIds : [];
  const catalogSkillId = body.catalogSkillId === undefined
    ? undefined : requireString(body.catalogSkillId, "catalogSkillId", 500);
  if (catalogSkillId && (!isFavorites || syncedSkillIds.length > 0)) {
    throw new Response("catalogSkillId requires Favorites without synced skills", { status: 400 });
  }
  if (isFavorites && syncedSkillIds.length === 0 && !catalogSkillId) {
    throw new Response("Select at least one synced skill or one catalog skill", { status: 400 });
  }
  if (syncedSkillIds.some((id: unknown) => typeof id !== "string")) {
    throw new Response("syncedSkillIds must be strings", { status: 400 });
  }

  const slug = resolveCreateGroupSlug(name, body?.slug, isFavorites);

  const pool = getPgPool();
  type OwnedSkill = SyncedGroupPublicationIdentity & {
    name: string;
    description: string | null;
    stableKey: string;
    source: string;
    githubUrl?: string | null;
    gitRelativePath?: string | null;
    deviceId?: string | null;
  };
  const ownedSkills = await pool.query<OwnedSkill>(
    `
      SELECT
        id,
        name,
        description,
        identity_status AS "identityStatus",
        catalog_skill_id AS "catalogSkillId",
        skill_md_sha AS "skillMdSha",
        stable_key AS "stableKey",
        source,
        github_url AS "githubUrl",
        git_relative_path AS "gitRelativePath",
        device_id AS "deviceId"
      FROM synced_skills
      WHERE user_id = $1
        AND is_current = true
        AND id = ANY($2::uuid[])
    `,
    [user.id, syncedSkillIds],
  );
  if (ownedSkills.rows.length !== syncedSkillIds.length) {
    throw new Response("One or more synced skills are unavailable", { status: 400 });
  }
  const ownedSkillById = new Map(ownedSkills.rows.map((skill) => [skill.id, skill]));
  const publicationById = new Map<string, GroupItemPublication>();
  // As when adding to a Set: a skill only on the owner's Macs is shared from its synced copy, when there is one,
  // else from its public version.
  let read: Promise<KeyInputs> | undefined;
  const known = () => (read ??= keyInputs(pool, user.id));
  // Two picks can be the same synced skill (copies on two Macs): it's shared once, the other stays name only,
  // since a Set holds a saved skill once.
  const sharedKeys = new Set<string>();
  const deciding: (() => Promise<void>)[] = [];
  for (const syncedSkillId of syncedSkillIds) {
    const skill = ownedSkillById.get(syncedSkillId)!;
    const prepared = await prepareSyncedGroupPublication(skill);
    const cloudKey = prepared.kind === "metadata_only" ? await cloudKeyOf(pool, user.id, skill, known) : null;
    if (cloudKey !== null && sharedKeys.has(cloudKey)) {
      publicationById.set(syncedSkillId, prepared);
      continue;
    }
    if (cloudKey !== null) sharedKeys.add(cloudKey);
    deciding.push(async () => {
      publicationById.set(syncedSkillId, await publicationForSyncedSkill({
        prepared,
        ownerUserId: user.id,
        cloudKey,
        hasSavedCopy: (key) => hasSavedCloudCopy(pool, user.id, key),
        skipReason: (key) => cloudSkipReasonOf(pool, user.id, key, skill.deviceId),
        publicRelease: () => resolveSyncedPublicRelease(skill),
      }));
    });
  }
  // A few at a time (public versions are looked up only for skills that can't sync), so a Set of many skills isn't
  // held up one GitHub lookup at a time, nor floods GitHub.
  await runLimited(deciding, PUBLIC_LOOKUPS_AT_ONCE);
  const catalogPublication: GroupItemPublication | undefined = catalogSkillId
    ? { kind: "release", ...await resolveCatalogPublicRelease(catalogSkillId) }
    : undefined;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const groupResult = await client.query<{ id: string }>(
      `
        INSERT INTO skill_groups (owner_user_id, name, description, slug, visibility, is_favorites, update_policy)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id
      `,
      // Sets update automatically; Favorites don't take automatic updates, so the owner reviews them. (Named here: the
      // column's default is "review".)
      [user.id, isFavorites ? "Favorite Skills" : name, description, slug, visibility, isFavorites, isFavorites ? "review" : "auto"]
    );
    const groupId = groupResult.rows[0].id;
    if (!isFavorites) await recordActivity(client, user.id, { event: "set_created", groupId, setName: name });

    const currentSkills = await client.query<OwnedSkill>(
      `
        SELECT
          id,
          name,
          description,
          identity_status AS "identityStatus",
          catalog_skill_id AS "catalogSkillId",
          skill_md_sha AS "skillMdSha"
        FROM synced_skills
        WHERE user_id = $1
          AND is_current = true
          AND id = ANY($2::uuid[])
        FOR SHARE
      `,
      [user.id, syncedSkillIds]
    );
    if (currentSkills.rows.length !== syncedSkillIds.length) {
      throw new Response("One or more synced skills are unavailable", { status: 400 });
    }
    const currentSkillById = new Map(currentSkills.rows.map((skill) => [skill.id, skill]));

    for (const syncedSkillId of syncedSkillIds) {
      const syncedSkill = ownedSkillById.get(syncedSkillId);
      const currentSkill = currentSkillById.get(syncedSkillId);
      if (!syncedSkill || !currentSkill
        || !sameSyncedGroupPublicationIdentity(syncedSkill, currentSkill)) {
        throw new Response("One or more synced skills changed; try again", { status: 409 });
      }
      const publication = publicationById.get(syncedSkillId);
      if (!publication) {
        throw new Response("One or more synced skills are unavailable", { status: 400 });
      }
      await addGroupItemWithClient(
        client,
        groupId,
        {
          kind: "synced",
          syncedSkillId,
          name: syncedSkill.name,
          description: syncedSkill.description,
        },
        publication,
        { incrementRevision: false, addedBy: user.id },
      );
    }

    if (catalogSkillId && catalogPublication) {
      await addGroupItemWithClient(client, groupId,
        { kind: "catalog", catalogSkillId }, catalogPublication,
        { incrementRevision: false, addedBy: user.id });
    }

    // Said right away, so the owner learns which skills people can't install while making the Set.
    const viewOnly = syncedSkillIds.length ? (await client.query<{ syncedSkillId: string }>(
      `SELECT synced_skill_id AS "syncedSkillId" FROM skill_group_items
       WHERE group_id = $1 AND metadata_only_reason IS NOT NULL AND synced_skill_id IS NOT NULL`,
      [groupId]
    )).rows.map(row => row.syncedSkillId) : [];
    await client.query("COMMIT");
    return jsonResponse(req, viewOnly.length ? { groupId, slug, viewOnlySkillIds: viewOnly } : { groupId, slug }, { status: 201 });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof Response) {
      throw error;
    }
    if (error instanceof PublicReleaseResolutionError) {
      throw new Response(error.message, {
        status: error.code === "rate_limited" || error.code === "upstream_unavailable" ? 503 : 409,
        headers: error.retryAfterSeconds
          ? { "Retry-After": String(error.retryAfterSeconds) }
          : undefined,
      });
    }
    if ((error as { code?: string }).code === "23505") {
      throw new Response("Group slug is already used", { status: 409 });
    }
    throw new Response("Failed to create group", { status: 500 });
  } finally {
    client.release();
  }
}

export async function portalGroups(req: Request, _context: Context, dependencies = readDependencies) {
  if (req.method === "OPTIONS") {
    return optionsResponse(req);
  }

  try {
    if (req.method === "GET") {
      return await listGroups(req, dependencies);
    }
    if (req.method === "POST") {
      return await createGroup(req);
    }
    return errorResponse(req, 405, "Method not allowed");
  } catch (error) {
    if (error instanceof Response) {
      return errorResponse(req, error.status, await error.text());
    }
    if (error instanceof PublicReleaseResolutionError) {
      return jsonResponse(req, { error: error.message }, {
        status: error.code === "rate_limited" || error.code === "upstream_unavailable" ? 503 : 409,
        headers: error.retryAfterSeconds
          ? { "Retry-After": String(error.retryAfterSeconds) }
          : undefined,
      });
    }
    return errorResponse(req, 500, "Group request failed");
  }
}

export default (req: Request, context: Context) => portalGroups(req, context);

export const config: Config = {
  path: "/api/portal/groups"
};
