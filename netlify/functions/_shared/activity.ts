import type { PoolClient } from "pg";
import { getPgPool } from "./db.js";
import { errorResponse, optionsResponse, secretJsonResponse } from "./http.js";
import { requirePortalUser } from "./user.js";

/*
 * A person's own activity: the main things they did (skills added and removed, favorites, Sets made, deleted, shared,
 * and what went in and out of them). Each entry is written in the same transaction as the change, so a change that's
 * rolled back leaves no entry. Their Activity page reads it, with the updates they approved and the update settings
 * they changed from the Sets' own history.
 */

type Queryable = Pick<PoolClient, "query">;

export type ActivityEvent =
  | "skill_added" | "skill_removed" | "skill_favorited" | "skill_unfavorited"
  | "set_created" | "set_deleted" | "set_skill_added" | "set_skill_removed"
  | "set_visibility" | "set_invited" | "set_uninvited";

/** Records something the person did. Call it in the change's transaction (or the same statement). */
export async function recordActivity(db: Queryable, userId: string, entry: {
  event: ActivityEvent; skillName?: string | null; catalogSkillId?: string | null;
  groupId?: string | null; setName?: string | null; detail?: string | null;
}) {
  await db.query(
    `
      INSERT INTO user_activity (user_id, event, skill_name, catalog_skill_id, group_id, set_name, detail)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `,
    [userId, entry.event, entry.skillName ?? null, entry.catalogSkillId ?? null, entry.groupId ?? null,
      entry.setName ?? null, entry.detail ?? null],
  );
}

export type ActivityEntry = {
  id: string;
  at: string;
  event: ActivityEvent | "set_update_approved" | "set_policy_changed";
  /** The skill's name, for skill entries. */
  skill: string | null;
  /** The library skill, when it's one: its page can be opened. */
  catalogSkillId: string | null;
  /** The Set, for Set entries; id (to open it) only for the person's own Set while it's there. */
  set: { id: string | null; name: string } | null;
  /** The Set's new visibility or update setting, or the email invited or no longer invited. */
  detail: string | null;
};

/** Most entries shown. */
const MAX_ENTRIES = 200;

/** A library skill's name from its id (`owner/repo` or `owner/repo:skill`), for an entry saved without one. */
export function catalogSkillName(catalogSkillId: string): string {
  const skill = catalogSkillId.split(":").slice(1).join(":");
  return skill || catalogSkillId.split("/").pop() || catalogSkillId;
}

/** The person's activity, newest first, from the last year. Older entries are dropped as it's read. */
export async function readActivity(db: Queryable, userId: string): Promise<ActivityEntry[]> {
  await db.query("DELETE FROM user_activity WHERE user_id = $1 AND created_at < now() - interval '1 year'", [userId]);
  const found = await db.query<{
    id: string; at: Date; event: ActivityEntry["event"]; skill: string | null; catalogSkillId: string | null;
    groupId: string | null; setName: string | null; detail: string | null;
  }>(
    `
      (
        -- The person's own Set shows its name now and links to it; someone else's Set (they added to it) shows the
        -- name it had then, unlinked, so a person taken off it doesn't see it renamed or land on a Set they can't open.
        SELECT a.id, a.created_at AS at, a.event, a.skill_name AS skill, a.catalog_skill_id AS "catalogSkillId",
          g.id AS "groupId", COALESCE(g.name, a.set_name) AS "setName", a.detail
        FROM user_activity a
        LEFT JOIN skill_groups g ON g.id = a.group_id AND g.owner_user_id = a.user_id
        WHERE a.user_id = $1
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT $2
      )
      UNION ALL
      (
        -- From the Sets' own history: updates this person approved and update settings they changed.
        SELECT h.id, h.created_at, CASE h.event WHEN 'update_approved' THEN 'set_update_approved' ELSE 'set_policy_changed' END,
          h.skill_name, NULL, h.group_id, g.name, h.update_policy
        FROM skill_group_history h
        JOIN skill_groups g ON g.id = h.group_id
        WHERE h.actor_user_id = $1 AND h.event IN ('update_approved', 'policy_changed') AND NOT g.is_favorites
          AND h.created_at >= now() - interval '1 year'
        ORDER BY h.created_at DESC, h.id DESC
        LIMIT $2
      )
      ORDER BY at DESC, id DESC
      LIMIT $2
    `,
    [userId, MAX_ENTRIES],
  );
  return found.rows.map((row) => ({
    id: row.id,
    at: new Date(row.at).toISOString(),
    event: row.event,
    skill: row.skill ?? (row.catalogSkillId ? catalogSkillName(row.catalogSkillId) : null),
    catalogSkillId: row.catalogSkillId,
    set: row.setName === null ? null : { id: row.groupId, name: row.setName },
    detail: row.detail,
  }));
}

const defaultDependencies = {
  getPgPool: (): Queryable => getPgPool(),
  requirePortalUser: (req: Request) => requirePortalUser(req),
};
export type ActivityDependencies = typeof defaultDependencies;

/** GET /api/portal/activity: the signed-in person's activity. */
export async function handleActivity(req: Request, overrides: Partial<ActivityDependencies> = {}): Promise<Response> {
  if (req.method === "OPTIONS") return optionsResponse(req);
  const deps = { ...defaultDependencies, ...overrides };
  try {
    if (req.method !== "GET") return errorResponse(req, 405, "Method not allowed");
    const user = await deps.requirePortalUser(req);
    return secretJsonResponse(req, { entries: await readActivity(deps.getPgPool(), user.id) });
  } catch (error) {
    if (error instanceof Response) return errorResponse(req, error.status, await error.text());
    return errorResponse(req, 500, "Activity could not be loaded");
  }
}
