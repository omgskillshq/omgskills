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
  shareSyncedCopyWithClient,
  updateCloudGroupItemWithClient
} from "./_shared/group-items.js";
import { savedKeyForSetItem, setItemViewOnly } from "./_shared/set-item-view-only.js";
import { normalizeSkillKey } from "./_shared/cloud-save.js";
import { cloudKeyOf, getSyncedSkill, keyInputs, type KeyInputs, type QueryClient, type SyncedSkill } from "./_shared/synced-cloud-key.js";
import { installationFolderFromKey } from "./_shared/sync-skill.js";
import { errorResponse, jsonResponse, optionsResponse, secretJsonResponse, withTimeout } from "./_shared/http.js";
import { readPortalGroupItems } from "./_shared/portal-group-item.js";
import { readLibraryItemUpdate, readSetItemUpdate, type LibraryFileReader } from "./_shared/set-item-update.js";
import { updateLibraryGroupItemWithClient } from "./_shared/set-library-updates.js";
import { assertSetTakesUpdates } from "./_shared/set-update-policy.js";
import { readSetHistory } from "./_shared/set-history.js";
import { createCloudObjectStore } from "./_shared/cloud-store.js";
import { loadCatalogSkillDetails, loadPublishedCatalogIdentity } from "./_shared/published-catalog.js";
import {
  PublicReleaseResolutionError,
  readPublicBlob,
  readPublicSkillTree,
  resolveCatalogPublicRelease,
  resolveGithubPublicRelease,
  type PreparedPublicRelease,
} from "./_shared/public-releases.js";
import {
  cloudSkipReasonOf,
  hasSavedCloudCopy,
  prepareSyncedGroupPublication,
  publicationForSyncedSkill,
  resolveSyncedPublicRelease,
  sameSyncedGroupPublicationIdentity,
} from "./_shared/synced-group-publication.js";
import { requirePortalUser } from "./_shared/user.js";
import { optionalString, requireJsonObject, requireString } from "./_shared/validation.js";

function groupIdFromPath(req: Request): string | undefined {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  return parts[3];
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
    const access = await requireGroupAccess(user, groupId, "contribute", client);
    // A contributor adds their own saved skills and library skills; anything else is the owner's.
    if (access.accessRole !== "owner" && !(publication.kind === "cloud" || (item.kind === "catalog" && publication.kind === "release"))) {
      throw new Response("Contributors can add their saved skills and library skills", { status: 409 });
    }
    if (syncedSnapshot) {
      const current = await getSyncedSkill(client, user.id, syncedSnapshot.id, true);
      if (!current || !sameSyncedGroupPublicationIdentity(current, syncedSnapshot)) {
        throw new Response("Synced skill changed; try again", { status: 409 });
      }
    }
    const result = await addGroupItemWithClient(client, groupId, item, publication, { addedBy: user.id });
    // Read again with the Set locked by the add: taken off the list, or the Set no longer invite-only, meanwhile.
    if (access.accessRole !== "owner") await requireGroupAccess(user, groupId, "contribute", client);
    const { metadataOnlyReason } = (await client.query<{ metadataOnlyReason: string | null }>(
      `SELECT metadata_only_reason AS "metadataOnlyReason" FROM skill_group_items WHERE id = $1`, [result.itemId])).rows[0] ?? {};
    await client.query("COMMIT");
    // Said right away, so the owner learns people can't install it while they're adding it.
    const viewOnly = setItemViewOnly(metadataOnlyReason);
    return viewOnly ? { ...result, viewOnly } : result;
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

  const items = await readPortalGroupItems(pool, groupId, access.accessRole, user?.id ?? null);

  return secretJsonResponse(req, { items });
}

const libraryFiles: LibraryFileReader = {
  repoSlug: async (catalogSkillId) => (await loadCatalogSkillDetails([catalogSkillId])).get(catalogSkillId)?.repoSlug ?? null,
  tree: (repoSlug, treeSha) => readPublicSkillTree(repoSlug, treeSha),
  blob: (repoSlug, blobSha, maxBytes) => readPublicBlob(repoSlug, blobSha, maxBytes),
};

const reviewDependencies = { ...defaultReadDependencies, store: () => createCloudObjectStore(), library: libraryFiles };

/** Whether a Set item is a library skill (its newer versions come from the library, not the owner's saves). */
async function isLibraryItem(client: QueryClient, groupId: string, itemId: string) {
  const found = await client.query<{ kind: string }>(
    `SELECT source.kind FROM skill_group_items item JOIN skill_sources source ON source.id = item.source_id
     WHERE item.id = $1 AND item.group_id = $2`,
    [itemId, groupId]
  );
  return found.rows[0]?.kind === "catalog";
}

/** The owner's look at a newer version of a skill in the Set (one they saved, or the library's), before it goes in. */
export async function reviewItemUpdate(req: Request, groupId: string, itemId: string, dependencies = reviewDependencies) {
  const user = await dependencies.requirePortalUser(req);
  const pool = dependencies.getPgPool();
  await dependencies.requireGroupAccess(user, groupId, "manage", pool);
  const id = requireGroupItemId(itemId);
  let update;
  try {
    update = await isLibraryItem(pool, groupId, id)
      ? await readLibraryItemUpdate(pool, dependencies.library, { groupId, itemId: id })
      : await readSetItemUpdate(pool, dependencies.store(), { groupId, itemId: id, ownerUserId: user.id });
  } catch (error) {
    if (error instanceof PublicReleaseResolutionError) {
      if (error.code === "rate_limited" || error.code === "upstream_unavailable") {
        throw new Response("Couldn't read the library's files from GitHub right now. Try again in a minute.", { status: 503 });
      }
      throw new Response("This skill's files on GitHub moved or are gone, so its changes can't be shown. Remove it, or add it again from the library.", { status: 409 });
    }
    throw error;
  }
  if (!update) throw new Response("No newer version of this skill to review", { status: 404 });
  return secretJsonResponse(req, update);
}

/** The Set's history (who updated which skill, and changes to its updates setting), for the owner. */
export async function readGroupHistory(req: Request, groupId: string, dependencies: Pick<typeof reviewDependencies, "requirePortalUser" | "getPgPool" | "requireGroupAccess"> = reviewDependencies) {
  const user = await dependencies.requirePortalUser(req);
  const pool = dependencies.getPgPool();
  await dependencies.requireGroupAccess(user, groupId, "manage", pool);
  return secretJsonResponse(req, { entries: await readSetHistory(pool, groupId, user.id) });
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
      const params = new URL(req.url).searchParams;
      if (params.has("history")) return await readGroupHistory(req, groupId);
      const reviewItemId = params.get("update");
      return reviewItemId !== null ? await reviewItemUpdate(req, groupId, reviewItemId) : await listGroupItems(req, groupId);
    }

    const user = await requirePortalUser(req);

    if (req.method === "PATCH" || req.method === "DELETE") {
      const pool = getPgPool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        if (req.method === "DELETE") {
          // The owner takes out anything; anyone else only what they added (also once they're no longer a contributor).
          const access = await requireGroupAccess(user, groupId, "read", client);
          const body = await requireJsonObject(req);
          const itemId = requireGroupItemId(body.itemId);
          const deleted = await deleteGroupItemWithClient(client, groupId, itemId,
            { removedBy: user.id, ...(access.accessRole === "owner" ? {} : { onlyAddedBy: user.id }) });
          if (!deleted) {
            throw new Response("Group item not found", { status: 404 });
          }
          await client.query("COMMIT");
          return jsonResponse(req, { itemId, deleted: true });
        }
        await requireGroupAccess(user, groupId, "manage", client);

        const body = await requireJsonObject(req);
        if (body.updateItemId !== undefined) {
          // The version the owner reviewed; a newer save since then needs its own look.
          if (body.releaseId !== undefined && (typeof body.releaseId !== "string"
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.releaseId))) {
            throw new Response("releaseId is invalid", { status: 400 });
          }
          const reviewed = body.releaseId as string | undefined;
          const itemId = requireGroupItemId(body.updateItemId);
          const update = await isLibraryItem(client, groupId, itemId)
            ? await updateLibraryGroupItemWithClient(client, groupId, itemId, { reviewedReleaseId: reviewed, approvedBy: user.id })
            : await updateCloudGroupItemWithClient(client, groupId, itemId, { reviewedReleaseId: reviewed, approvedBy: user.id });
          // Read with the Set locked by the move, so freezing it meanwhile is seen (and the move rolled back).
          await assertSetTakesUpdates(client, groupId);
          await client.query("COMMIT");
          return jsonResponse(req, update);
        }
        if (body.shareSyncedItemId !== undefined) {
          const itemId = requireGroupItemId(body.shareSyncedItemId);
          const found = await client.query<{ syncedSkillId: string | null }>(
            // Managing the Set (checked above) is the owner's; the skill is looked up among their own below.
            `SELECT synced_skill_id AS "syncedSkillId" FROM skill_group_items
             WHERE id = $1 AND group_id = $2 AND kind = 'synced' AND metadata_only_reason IS NOT NULL`,
            [itemId, groupId]
          );
          const syncedSkillId = found.rows[0]?.syncedSkillId;
          if (!syncedSkillId) throw new Response("Nothing to share for this skill", { status: 404 });
          const key = await savedKeyForSetItem(client, user.id, syncedSkillId);
          if (!key) throw new Response("This skill hasn't synced yet. Check it in My skills.", { status: 409 });
          const shared = await shareSyncedCopyWithClient(client, groupId, itemId, user.id, key);
          await client.query("COMMIT");
          return jsonResponse(req, shared);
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

    const access = await requireGroupAccess(user, groupId, "contribute");

    const body = await requireJsonObject(req);
    const kind = body?.kind;
    // Contributors add their saved skills (by saved copy) and library skills; the rest is the owner's.
    const fromSavedCopy = kind === "synced" && body?.syncedSkillId === undefined && body?.cloudKey !== undefined;
    if (access.accessRole !== "owner" && !fromSavedCopy && kind !== "catalog") {
      throw new Response("Contributors can add their saved skills and library skills", { status: 409 });
    }
    // A skill in My skills that no Mac has now: added by its saved copy (cloud save key).
    if (fromSavedCopy) {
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
      // A skill only on the owner's Macs is shared from its cloud save copy, when there is one, else its public
      // version (the library's or its GitHub folder's), so people can install it.
      const pool = getPgPool();
      const cloudKey = prepared.kind === "metadata_only" ? await cloudKeyOf(pool, user.id, available) : null;
      const publication = await publicationForSyncedSkill({
        prepared,
        ownerUserId: user.id,
        cloudKey,
        hasSavedCopy: (key) => hasSavedCloudCopy(pool, user.id, key),
        skipReason: (key) => cloudSkipReasonOf(pool, user.id, key, available.deviceId),
        publicRelease: () => resolveSyncedPublicRelease(available),
      });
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
