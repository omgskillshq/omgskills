import type { Config, Context } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { requireGroupAccess } from "./_shared/group-access.js";
import { errorResponse, jsonResponse, optionsResponse } from "./_shared/http.js";
import { requirePortalUser } from "./_shared/user.js";
import { normalizeEmail, requireJsonObject, requireString } from "./_shared/validation.js";

function groupIdFromPath(req: Request): string | undefined {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  return parts[3];
}

const defaultDependencies = { getPgPool, requirePortalUser, requireGroupAccess };

export async function portalGroupAllowedEmails(req: Request, _context: Context, dependencies = defaultDependencies) {
  const { getPgPool, requirePortalUser, requireGroupAccess } = dependencies;
  if (req.method === "OPTIONS") {
    return optionsResponse(req);
  }
  if (!["POST", "PATCH", "DELETE"].includes(req.method)) {
    return errorResponse(req, 405, "Method not allowed");
  }

  try {
    const user = await requirePortalUser(req);
    const groupId = groupIdFromPath(req);
    if (!groupId) {
      throw new Response("Missing group id", { status: 400 });
    }
    const pool = getPgPool();
    const access = await requireGroupAccess(user, groupId, "manage", pool);
    const body = await requireJsonObject(req);

    // Lets an invited person add skills (their own saved skills and library skills), or stops them.
    if (req.method === "PATCH") {
      const emailId = requireString(body?.emailId, "emailId", 100);
      if (typeof body.canContribute !== "boolean") throw new Response("canContribute must be true or false", { status: 400 });
      if (access.isFavorites) throw new Response("Favorites can't have contributors", { status: 409 });
      const changed = await pool.query(
        // With the Set locked, as its changes are: a version going in meanwhile sees the change, or comes first.
        `WITH locked AS (SELECT id FROM skill_groups WHERE id = $2 FOR UPDATE)
         UPDATE skill_group_allowed_emails SET can_contribute = $3 WHERE id = $1 AND group_id = (SELECT id FROM locked) RETURNING id`,
        [emailId, groupId, body.canContribute]
      );
      if (!changed.rowCount) throw new Response("Email not found", { status: 404 });
      return jsonResponse(req, { emailId, canContribute: body.canContribute });
    }

    if (req.method === "DELETE") {
      const emailId = requireString(body?.emailId, "emailId", 100);
      await pool.query(
        `WITH locked AS (SELECT id, name FROM skill_groups WHERE id = $2 FOR UPDATE),
         removed AS (DELETE FROM skill_group_allowed_emails WHERE id = $1 AND group_id = (SELECT id FROM locked) RETURNING email)
         INSERT INTO user_activity (user_id, event, group_id, set_name, detail)
         SELECT $3, 'set_uninvited', locked.id, locked.name, removed.email FROM removed, locked`,
        [emailId, groupId, user.id]
      );
      return jsonResponse(req, { emailId });
    }

    const email = normalizeEmail(body.email);
    await pool.query(
      `
        WITH invited AS (
          INSERT INTO skill_group_allowed_emails (group_id, email)
          VALUES ($1, $2)
          ON CONFLICT (group_id, email) DO NOTHING
          RETURNING group_id, email
        )
        INSERT INTO user_activity (user_id, event, group_id, set_name, detail)
        SELECT $3, 'set_invited', g.id, g.name, invited.email FROM invited JOIN skill_groups g ON g.id = invited.group_id
      `,
      [groupId, email, user.id]
    );

    return jsonResponse(req, { email }, { status: 201 });
  } catch (error) {
    if (error instanceof Response) {
      return errorResponse(req, error.status, await error.text());
    }
    return errorResponse(req, 500, "Failed to update allowed email");
  }
}

export default async (req: Request, context: Context) => portalGroupAllowedEmails(req, context);

export const config: Config = {
  path: "/api/portal/groups/:groupId/allowed-emails"
};
