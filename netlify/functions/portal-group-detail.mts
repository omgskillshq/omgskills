import type { Config, Context } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { assertGroupCanBeDeleted, parseGroupPatch } from "./_shared/group-behavior.js";
import { decideGroupAccess, requireGroupAccess } from "./_shared/group-access.js";
import { errorResponse, jsonResponse, optionsResponse, secretJsonResponse } from "./_shared/http.js";
import { readPortalGroupItems } from "./_shared/portal-group-item.js";
import { requirePortalUser } from "./_shared/user.js";
import { requireJsonObject } from "./_shared/validation.js";
import { publicGroupAppDeepLink } from "./_shared/public-group-routes.js";
import { applyAutoUpdates } from "./_shared/set-update-policy.js";

function groupIdFromPath(req: Request): string | undefined {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  return parts[3];
}

const defaultDependencies: {
  getPgPool: typeof getPgPool; requirePortalUser: typeof requirePortalUser; requireGroupAccess: typeof requireGroupAccess;
  applyAutoUpdates?: typeof applyAutoUpdates;
} = { getPgPool, requirePortalUser, requireGroupAccess, applyAutoUpdates };

export async function portalGroupDetail(req: Request, _context: Context, dependencies = defaultDependencies) {
  const { getPgPool, requirePortalUser, requireGroupAccess } = dependencies;
  const applyAuto = dependencies.applyAutoUpdates ?? applyAutoUpdates;
  if (req.method === "OPTIONS") {
    return optionsResponse(req);
  }
  if (!["GET", "PATCH", "DELETE"].includes(req.method)) {
    return errorResponse(req, 405, "Method not allowed");
  }

  try {
    const user = await requirePortalUser(req);
    const groupId = groupIdFromPath(req);
    if (!groupId) {
      throw new Response("Missing group id", { status: 400 });
    }

    if (req.method === "GET") {
      const pool = getPgPool();
      const access = await requireGroupAccess(user, groupId, "read", pool);
      const groupResult = await pool.query(
        `
          SELECT
            g.id,
            g.name,
            g.description,
            g.slug,
            g.visibility,
            g.is_favorites AS "isFavorites",
            g.disabled_at AS "disabledAt",
            CASE WHEN $2 = 'owner' THEN g.update_policy END AS "updatePolicy",
            owner.display_name AS "ownerDisplayName",
            owner.handle AS "ownerHandle",
            count(DISTINCT i.id)::int AS "itemCount",
            COALESCE(
              jsonb_agg(DISTINCT jsonb_build_object('id', a.id, 'email', a.email, 'canContribute', a.can_contribute)) FILTER (WHERE a.id IS NOT NULL AND $2 = 'owner'),
              '[]'::jsonb
            ) AS "allowedEmails"
          FROM skill_groups g
          JOIN users owner ON owner.id = g.owner_user_id
          LEFT JOIN skill_group_items i ON i.group_id = g.id
          LEFT JOIN skill_group_allowed_emails a ON a.group_id = g.id
          WHERE g.id = $1
          GROUP BY g.id, owner.display_name, owner.handle
        `,
        [groupId, access.accessRole]
      );
      const group = groupResult.rows[0];
      if (!group) {
        throw new Response("Group not found", { status: 404 });
      }
      const { ownerHandle, ...publicGroup } = group;

      const items = await readPortalGroupItems(pool, groupId, access.accessRole, user?.id ?? null);

      return secretJsonResponse(req, {
        group: {
          ...publicGroup,
          allowedEmails: access.accessRole === "owner" ? publicGroup.allowedEmails : [],
          appDeepLink: ownerHandle
            ? publicGroupAppDeepLink(ownerHandle, group.slug)
            : null,
        },
        items,
        accessRole: access.accessRole,
        // An invited person the owner lets add skills.
        ...(user && decideGroupAccess(access, user, "contribute") === "contributor" ? { canContribute: true } : {}),
      });
    }

    const pool = getPgPool();
    const access = await requireGroupAccess(user, groupId, "manage", pool);
    if (req.method === "DELETE") {
      assertGroupCanBeDeleted(access);
      // The person's activity keeps the Set's name (not the Set, which is gone).
      await pool.query(
        `WITH gone AS (DELETE FROM skill_groups WHERE id = $1 RETURNING name, is_favorites)
         INSERT INTO user_activity (user_id, event, set_name) SELECT $2, 'set_deleted', name FROM gone WHERE NOT is_favorites`,
        [groupId, user.id]
      );
      return jsonResponse(req, { groupId: access.id, deleted: true });
    }

    const body = await requireJsonObject(req);
    const patch = parseGroupPatch(body, access);
    const result = await pool.query<{
      name: string;
      description: string | null;
      visibility: string;
      updatePolicy: string;
    }>(
      `
        WITH changed AS (
          UPDATE skill_groups g
          SET
            name = CASE WHEN $2 THEN $3 ELSE g.name END,
            description = CASE WHEN $4 THEN $5 ELSE g.description END,
            visibility = CASE WHEN $6 THEN $7 ELSE g.visibility END,
            update_policy = CASE WHEN $8 THEN $9 ELSE g.update_policy END,
            updated_at = now()
          -- The setting as it was, read with the Set locked (so two changes at once each see the other's result).
          FROM (SELECT id, update_policy, visibility FROM skill_groups WHERE id = $1 FOR UPDATE) prior
          WHERE g.id = prior.id
            -- Contributors' saved skills were shared with the people invited, not the public: a Set holding one isn't
            -- made public (the owner takes those out first).
            AND NOT ($6 AND $7 = 'public' AND EXISTS (
              SELECT 1 FROM skill_group_items item JOIN skill_sources source ON source.id = item.source_id
              WHERE item.group_id = g.id AND source.kind IN ('cloud', 'private_github')
                AND source.owner_user_id <> g.owner_user_id AND source.owner_user_id = item.added_by_user_id
            ))
          RETURNING g.id, g.name, g.description, g.visibility, g.update_policy, prior.update_policy AS prior_policy,
            prior.visibility AS prior_visibility, g.is_favorites
        ), shared AS (
          -- Who can see the Set changed: in the person's own activity.
          INSERT INTO user_activity (user_id, event, group_id, set_name, detail)
          SELECT $10, 'set_visibility', changed.id, changed.name, changed.visibility
          FROM changed
          WHERE changed.visibility IS DISTINCT FROM changed.prior_visibility AND NOT changed.is_favorites
        ), logged AS (
          -- A change to the updates setting goes in the Set's history, with who made it.
          INSERT INTO skill_group_history (group_id, event, actor_user_id, update_policy)
          SELECT $1, 'policy_changed', $10, changed.update_policy
          FROM changed
          WHERE changed.update_policy IS DISTINCT FROM changed.prior_policy
        )
        SELECT name, description, visibility, update_policy AS "updatePolicy" FROM changed
      `,
      [
        groupId,
        patch.hasName,
        patch.name,
        patch.hasDescription,
        patch.description,
        patch.hasVisibility,
        patch.visibility,
        patch.hasUpdatePolicy,
        patch.updatePolicy,
        user.id,
      ]
    );
    if (!result.rows[0]) {
      throw new Response("This set has private skills contributors added. Take them out before making it public.", { status: 409 });
    }
    // Turned to auto: what's ready goes in now rather than at the next background pass. Only a head start: if it
    // fails, that pass does it.
    if (patch.updatePolicy === "auto") {
      try {
        await applyAuto(pool, { groupId });
      } catch (error) {
        console.error("Set auto update on turning it on failed", error instanceof Error ? error.message : error);
      }
    }
    return jsonResponse(req, {
      groupId: access.id,
      slug: access.slug,
      ...result.rows[0],
    });
  } catch (error) {
    if (error instanceof Response) {
      return errorResponse(req, error.status, await error.text());
    }
    return errorResponse(req, 500, "Group update failed");
  }
}

export default async (req: Request, context: Context) => portalGroupDetail(req, context);

export const config: Config = {
  path: "/api/portal/groups/:groupId"
};
