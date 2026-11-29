import type { Config, Context } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import {
  GithubSkillValidationError,
  groupItemForValidatedGithubSkill,
  validateGithubSkill,
} from "./_shared/github-skill-resolution.js";
import { requireGroupItemId } from "./_shared/group-behavior.js";
import { requireGroupAccess } from "./_shared/group-access.js";
import {
  addGroupItemWithClient,
  deleteGroupItemWithClient,
  type GroupItemInput,
  type GroupItemPublication,
  reorderGroupItemsWithClient,
  updateCloudGroupItemWithClient
} from "./_shared/group-items.js";
import { normalizeSkillKey, readCloudRecordNames, readReportedCloudKeys } from "./_shared/cloud-save.js";
import { cloudSkillKeys } from "./_shared/cloud-skill-keys.js";
import { installationFolderFromKey } from "./_shared/sync-skill.js";
import { errorResponse, jsonResponse, optionsResponse, secretJsonResponse, withTimeout } from "./_shared/http.js";
import { readPortalGroupItems } from "./_shared/portal-group-item.js";
import { readSetItemUpdate } from "./_shared/set-item-update.js";
import { createCloudObjectStore } from "./_shared/cloud-store.js";
import { loadPublishedCatalogIdentity } from "./_shared/published-catalog.js";
import {
  PublicReleaseResolutionError,
  resolveCatalogPublicRelease,
  resolveGithubPublicRelease,
  type PreparedPublicRelease,
} from "./_shared/public-releases.js";
import {
  prepareSyncedGroupPublication,
  sameSyncedGroupPublicationIdentity,
} from "./_shared/synced-group-publication.js";
import { requirePortalUser } from "./_shared/user.js";
import { optionalString, requireJsonObject, requireString } from "./_shared/validation.js";

function groupIdFromPath(req: Request): string | undefined {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  return parts[3];
}

type SyncedSkill = {
  id: string;
  name: string;
  description: string | null;
  identityStatus: string;
  catalogSkillId: string | null;
  skillMdSha: string;
  stableKey: string;
  source: string;
};

/**
 * The cloud save key of one synced skill: the one its Mac reported using, else its folder name, unless another
 * skill in a same-name folder holds that key (see cloud-skill-keys.ts). Its Mac's other current copies and the
 * saved skills decide.
 */
async function cloudKeyOf(client: QueryClient, userId: string, skill: SyncedSkill,
  known: () => Promise<KeyInputs> = () => keyInputs(client, userId)): Promise<string | null> {
  const rows = await client.query<{ id: string; name: string; source: string; stableKey: string; deviceId: string | null;
    isCurrent: boolean }>(
    `SELECT id, name, source, stable_key AS "stableKey", device_id AS "deviceId", is_current AS "isCurrent"
     FROM synced_skills
     WHERE user_id = $1 AND is_current = true
       AND device_id IS NOT DISTINCT FROM (SELECT device_id FROM synced_skills WHERE id = $2 AND user_id = $1)
     ORDER BY lower(name), source, id`,
    [userId, skill.id]
  );
  const copies = rows.rows.map(row => ({ ...row, installationFolder: installationFolderFromKey(row.stableKey, row.source) }));
  const own = copies.find(copy => copy.id === skill.id);
  if (!own) return null;
  const { records, reported } = await known();
  const key = cloudSkillKeys(copies, records, reported).get(own);
  try {
    return key ? normalizeSkillKey(key) : null;
  } catch {
    return null;
  }
}

type QueryClient = Pick<ReturnType<typeof getPgPool>, "query">;

/** What decides keys besides the copies: the saved skills' names and each Mac's reported keys. Read once per request. */
type KeyInputs = { records: Awaited<ReturnType<typeof readCloudRecordNames>>; reported: Awaited<ReturnType<typeof readReportedCloudKeys>> };
async function keyInputs(client: QueryClient, userId: string): Promise<KeyInputs> {
  const [records, reported] = await Promise.all([readCloudRecordNames(client, userId), readReportedCloudKeys(client, userId)]);
  return { records, reported };
}

/**
 * Whether the Set already holds this saved skill as a name-only item from a Mac's copy (added when nothing
 * was shareable). Matched by the same saved-skill key the Mac's copy saves under, not by name.
 */
export async function savedSkillInSetFromMac(client: QueryClient, userId: string, groupId: string, skillKey: string,
  savedName: string | null = null) {
  const items = await client.query<{ syncedSkillId: string }>(
    `SELECT synced_skill_id AS "syncedSkillId" FROM skill_group_items
     WHERE group_id = $1 AND kind = 'synced' AND source_id IS NULL AND synced_skill_id IS NOT NULL`,
    [groupId]
  );
  // Read once, only when a copy needs it (and awaited right then, so a failure is never left unhandled).
  let read: Promise<KeyInputs> | undefined;
  const known = () => (read ??= keyInputs(client, userId));
  for (const { syncedSkillId } of items.rows) {
    const skill = await getSyncedSkill(client, userId, syncedSkillId);
    if (skill) {
      if (await cloudKeyOf(client, userId, skill, known) === skillKey) return true;
      continue;
    }
    // No Mac has it now: its folder name is the key it saved under ("notes", or "notes@codex" when taken).
    // Same-folder skills get different keys only when their SKILL.md names differ, so the name must match too.
    const old = await client.query<{ stableKey: string; source: string; name: string }>(
      `SELECT stable_key AS "stableKey", source, name FROM synced_skills WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [syncedSkillId, userId]
    );
    const row = old.rows[0];
    const folder = row ? installationFolderFromKey(row.stableKey, row.source) : null;
    let key: string | null = null;
    try { key = folder ? normalizeSkillKey(folder) : null; } catch { key = null; }
    const sameName = !savedName || row!.name.normalize("NFC").toLowerCase() === savedName.normalize("NFC").toLowerCase();
    if (key && sameName && (skillKey === key || skillKey.startsWith(`${key}@`))) return true;
  }
  return false;
}

async function getSyncedSkill(
  client: QueryClient,
  userId: string,
  syncedSkillId: string,
  lock = false,
): Promise<SyncedSkill | null> {
  const result = await client.query<SyncedSkill>(
    `
      SELECT
        id,
        name,
        description,
        identity_status AS "identityStatus",
        catalog_skill_id AS "catalogSkillId",
        skill_md_sha AS "skillMdSha",
        stable_key AS "stableKey",
        source
      FROM synced_skills
      WHERE id = $1
        AND user_id = $2
        AND is_current = true
      LIMIT 1
      ${lock ? "FOR SHARE" : ""}
    `,
    [syncedSkillId, userId]
  );
  return result.rows[0] ?? null;
}

function publicReleasePublication(release: PreparedPublicRelease): GroupItemPublication {
  return { kind: "release", ...release };
}

async function persistGroupItem(
  user: Awaited<ReturnType<typeof requirePortalUser>>,
  groupId: string,
  item: GroupItemInput,
  publication: GroupItemPublication,
  syncedSnapshot?: SyncedSkill,
) {
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN");
    await requireGroupAccess(user, groupId, "manage", client);
    if (syncedSnapshot) {
      const current = await getSyncedSkill(client, user.id, syncedSnapshot.id, true);
      if (!current || !sameSyncedGroupPublicationIdentity(current, syncedSnapshot)) {
        throw new Response("Synced skill changed; try again", { status: 409 });
      }
    }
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

const defaultReadDependencies = { getPgPool, requirePortalUser, requireGroupAccess };

export async function listGroupItems(req: Request, groupId: string, dependencies = defaultReadDependencies) {
  const { getPgPool, requirePortalUser, requireGroupAccess } = dependencies;
  const user = await requirePortalUser(req);
  const pool = getPgPool();
  const access = await requireGroupAccess(user, groupId, "read", pool);

  const items = await readPortalGroupItems(pool, groupId, access.accessRole);

  return secretJsonResponse(req, { items });
}

const reviewDependencies = { ...defaultReadDependencies, store: () => createCloudObjectStore() };

/** The owner's look at a newer saved version of one of their skills in the Set, before it goes in. */
export async function reviewItemUpdate(req: Request, groupId: string, itemId: string, dependencies = reviewDependencies) {
  const user = await dependencies.requirePortalUser(req);
  const pool = dependencies.getPgPool();
  await dependencies.requireGroupAccess(user, groupId, "manage", pool);
  const update = await readSetItemUpdate(pool, dependencies.store(), { groupId, itemId: requireGroupItemId(itemId), ownerUserId: user.id });
  if (!update) throw new Response("No newer version of this skill to review", { status: 404 });
  return secretJsonResponse(req, update);
}

export default async (req: Request, _context: Context) => {
  if (req.method === "OPTIONS") {
    return optionsResponse(req);
  }
  if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) {
    return errorResponse(req, 405, "Method not allowed");
  }

  try {
    const groupId = groupIdFromPath(req);
    if (!groupId) {
      throw new Response("Missing group id", { status: 400 });
    }
    if (req.method === "GET") {
      const reviewItemId = new URL(req.url).searchParams.get("update");
      return reviewItemId !== null ? await reviewItemUpdate(req, groupId, reviewItemId) : await listGroupItems(req, groupId);
    }

    const user = await requirePortalUser(req);

    if (req.method === "PATCH" || req.method === "DELETE") {
      const pool = getPgPool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await requireGroupAccess(user, groupId, "manage", client);

        if (req.method === "DELETE") {
          const body = await requireJsonObject(req);
          const itemId = requireGroupItemId(body.itemId);
          const deleted = await deleteGroupItemWithClient(client, groupId, itemId);
          if (!deleted) {
            throw new Response("Group item not found", { status: 404 });
          }
          await client.query("COMMIT");
          return jsonResponse(req, { itemId, deleted: true });
        }

        const body = await requireJsonObject(req);
        if (body.updateItemId !== undefined) {
          // The version the owner reviewed; a newer save since then needs its own look.
          if (body.releaseId !== undefined && (typeof body.releaseId !== "string"
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.releaseId))) {
            throw new Response("releaseId is invalid", { status: 400 });
          }
          const reviewed = body.releaseId as string | undefined;
          const update = await updateCloudGroupItemWithClient(
            client, groupId, requireGroupItemId(body.updateItemId), user.id, reviewed);
          await client.query("COMMIT");
          return jsonResponse(req, update);
        }
        const { itemIds } = await reorderGroupItemsWithClient(client, groupId, body.itemIds);
        await client.query("COMMIT");
        return jsonResponse(req, { itemIds });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    await requireGroupAccess(user, groupId, "manage");

    const body = await requireJsonObject(req);
    const kind = body?.kind;
    // A skill in My skills that no Mac has now: added by its saved copy (cloud save key).
    if (kind === "synced" && body?.syncedSkillId === undefined && body?.cloudKey !== undefined) {
      let skillKey: string;
      try {
        skillKey = normalizeSkillKey(requireString(body.cloudKey, "cloudKey", 200));
      } catch {
        throw new Response("cloudKey is invalid", { status: 400 });
      }
      const saved = await getPgPool().query<{ name: string | null; description: string | null }>(
        `SELECT skill_name AS name, skill_description AS description FROM cloud_saved_skills
         WHERE user_id = $1 AND skill_key = $2 LIMIT 1`,
        [user.id, skillKey]
      );
      if (!saved.rows[0]) {
        throw new Response("Saved skill is unavailable", { status: 400 });
      }
      if (await savedSkillInSetFromMac(getPgPool(), user.id, groupId, skillKey, saved.rows[0].name)) {
        throw new Response("Skill is already in this group", { status: 409 });
      }
      const item = await persistGroupItem(
        user,
        groupId,
        { kind: "synced", name: saved.rows[0].name ?? skillKey, description: saved.rows[0].description,
          note: optionalString(body?.note, 1000) },
        { kind: "cloud", ownerUserId: user.id, skillKey, fallback: "synced_local_only", required: true },
      );
      return jsonResponse(req, item, { status: 201 });
    }
    if (kind === "synced") {
      const syncedSkillId = requireString(body?.syncedSkillId, "syncedSkillId", 80);
      const available = await getSyncedSkill(getPgPool(), user.id, syncedSkillId);
      if (!available) {
        throw new Response("Synced skill is unavailable", { status: 400 });
      }
      const note = optionalString(body?.note, 1000);
      const prepared = await prepareSyncedGroupPublication(available);
      // A skill only on the owner's Macs is shared from its cloud save copy, when there is one.
      const cloudKey = prepared.kind === "metadata_only" ? await cloudKeyOf(getPgPool(), user.id, available) : null;
      const publication: GroupItemPublication = prepared.kind === "metadata_only" && cloudKey
        ? { kind: "cloud", ownerUserId: user.id, skillKey: cloudKey, fallback: prepared.reason }
        : prepared;
      const item = await persistGroupItem(
        user,
        groupId,
        { kind: "synced", syncedSkillId, note },
        publication,
        available,
      );
      return jsonResponse(req, item, { status: 201 });
    }
    if (kind === "catalog") {
      const catalogSkillId = requireString(body?.catalogSkillId, "catalogSkillId", 500);
      const name = optionalString(body?.name, 200);
      const description = optionalString(body?.description, 2000);
      const note = optionalString(body?.note, 1000);
      const publication = publicReleasePublication(
        await resolveCatalogPublicRelease(catalogSkillId),
      );
      const item = await persistGroupItem(
        user,
        groupId,
        { kind: "catalog", catalogSkillId, name, description, note },
        publication,
      );
      return jsonResponse(req, item, { status: 201 });
    }
    if (kind === "github") {
      const githubUrl = requireString(body?.githubUrl, "githubUrl", 500);
      const validated = await validateGithubSkill(githubUrl);
      const note = optionalString(body?.note, 1000);
      // GitHub validation succeeded, so catalog enrichment remains non-blocking.
      const catalogIdentity = await withTimeout(loadPublishedCatalogIdentity(), 5_000)
        .catch(() => null);
      const resolvedItem = groupItemForValidatedGithubSkill(validated, catalogIdentity);
      const release = resolvedItem.kind === "catalog"
        ? await resolveCatalogPublicRelease(resolvedItem.catalogSkillId)
        : await resolveGithubPublicRelease(validated);
      const item = await persistGroupItem(user, groupId, {
        ...resolvedItem,
        note
      }, publicReleasePublication(release));
      return jsonResponse(req, item, { status: 201 });
    }

    throw new Response("kind must be synced, catalog, or github", { status: 400 });
  } catch (error) {
    if (error instanceof Response) {
      return errorResponse(req, error.status, await error.text());
    }
    if (error instanceof GithubSkillValidationError) {
      return errorResponse(req, 400, error.message);
    }
    if (error instanceof PublicReleaseResolutionError) {
      const status = error.code === "rate_limited" || error.code === "upstream_unavailable"
        ? 503
        : error.code === "skill_changed" || error.code === "catalog_unavailable"
          ? 409
          : 400;
      return jsonResponse(req, { error: error.message }, {
        status,
        headers: error.retryAfterSeconds
          ? { "Retry-After": String(error.retryAfterSeconds) }
          : undefined,
      });
    }
    return errorResponse(req, 500, "Failed to add group item");
  }
};

export const config: Config = {
  path: "/api/portal/groups/:groupId/items"
};
