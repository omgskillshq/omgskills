import type { PoolClient } from "pg";

/*
 * A Set's history: who moved which skill to a newer version (the owner approving it, or auto-update), and who changed
 * the Set's updates setting. Written in the same transaction as the change, so a change that's rolled back leaves
 * no entry. The owner reads it on the Set page.
 */

type Queryable = Pick<PoolClient, "query">;

/** Who put a newer version in: the person who approved it, or null for auto-update. */
export type SetUpdateApproval = {
  /** The version the person reviewed: refused when a newer one came in since. */
  reviewedReleaseId?: string;
  approvedBy: string | null;
};

/**
 * Records a skill moved to a newer version: approved by a person, put in by auto-update (approvedBy null), or a shared
 * copy turned into the library skill it matched (`linked`), or a skill from the owner's Mac that couldn't sync now
 * installing from its public GitHub folder (`linked: "public"`). Call it after the move, in its transaction.
 */
export async function recordSetUpdate(client: Queryable, entry: {
  groupId: string; itemId: string; fromReleaseId: string | null; toReleaseId: string; approvedBy: string | null; linked?: boolean | "public";
}) {
  const event = entry.linked === "public" ? "public_linked" : entry.linked ? "library_linked"
    : entry.approvedBy ? "update_approved" : "update_auto";
  await client.query(
    `
      INSERT INTO skill_group_history (group_id, event, actor_user_id, item_id, skill_name, from_release_id, to_release_id)
      SELECT item.group_id, $3, $4, item.id,
        -- The name the Set shows for it (as on the Set page), kept for after it leaves the Set.
        COALESCE(NULLIF(synced.name, ''), NULLIF(item.name, ''), item.catalog_skill_id, item.github_url, 'Skill'), $5, $6
      FROM skill_group_items item
      LEFT JOIN synced_skills synced ON synced.id = item.synced_skill_id
      WHERE item.id = $2 AND item.group_id = $1
    `,
    [entry.groupId, entry.itemId, event, entry.approvedBy, entry.fromReleaseId, entry.toReleaseId],
  );
}

/** Records a skill added to the Set or taken out, and by whom. Call it in the change's transaction, while the item exists. */
export async function recordSetItemChange(client: Queryable, entry: {
  groupId: string; itemId: string; event: "item_added" | "item_removed"; by: string;
}) {
  await client.query(
    `
      INSERT INTO skill_group_history (group_id, event, actor_user_id, item_id, skill_name, to_release_id)
      SELECT item.group_id, $3, $4, CASE WHEN $3 = 'item_added' THEN item.id END,
        COALESCE(NULLIF(synced.name, ''), NULLIF(item.name, ''), item.catalog_skill_id, item.github_url, 'Skill'),
        CASE WHEN $3 = 'item_added' THEN item.release_id END
      FROM skill_group_items item
      LEFT JOIN synced_skills synced ON synced.id = item.synced_skill_id
      WHERE item.id = $2 AND item.group_id = $1
    `,
    [entry.groupId, entry.itemId, entry.event, entry.by],
  );
  // And in the person's own activity: a favorite, or a skill put in or taken out of a Set.
  await client.query(
    `
      INSERT INTO user_activity (user_id, event, skill_name, catalog_skill_id, group_id, set_name)
      SELECT $4,
        CASE WHEN g.is_favorites THEN CASE WHEN $3 = 'item_added' THEN 'skill_favorited' ELSE 'skill_unfavorited' END
          ELSE CASE WHEN $3 = 'item_added' THEN 'set_skill_added' ELSE 'set_skill_removed' END END,
        COALESCE(NULLIF(synced.name, ''), NULLIF(item.name, ''), CASE WHEN item.catalog_skill_id IS NULL THEN COALESCE(item.github_url, 'Skill') END),
        item.catalog_skill_id,
        CASE WHEN NOT g.is_favorites THEN g.id END,
        CASE WHEN NOT g.is_favorites THEN g.name END
      FROM skill_group_items item
      JOIN skill_groups g ON g.id = item.group_id
      LEFT JOIN synced_skills synced ON synced.id = item.synced_skill_id
      WHERE item.id = $2 AND item.group_id = $1
    `,
    [entry.groupId, entry.itemId, entry.event, entry.by],
  );
}

export type SetHistoryEntry = {
  id: string;
  at: string;
  event: "update_approved" | "update_auto" | "library_linked" | "public_linked" | "item_added" | "item_removed" | "policy_changed";
  /** The skill, for updates. */
  skill: string | null;
  /** The new setting, for setting changes. */
  policy: "review" | "auto" | "frozen" | null;
  /** "you", the person's name, or null: auto-update, or a person whose account is gone. */
  by: string | null;
};

/** Most entries shown. */
const MAX_ENTRIES = 100;

/** The Set's history, newest first. `viewerUserId` is shown as "you". The caller checked the viewer may manage the Set. */
export async function readSetHistory(db: Queryable, groupId: string, viewerUserId: string): Promise<SetHistoryEntry[]> {
  const found = await db.query<{
    id: string; at: Date; event: SetHistoryEntry["event"]; skill: string | null; policy: SetHistoryEntry["policy"];
    actorUserId: string | null; actorName: string | null;
  }>(
    `
      SELECT h.id, h.created_at AS at, h.event, h.skill_name AS skill, h.update_policy AS policy,
        h.actor_user_id AS "actorUserId", actor.display_name AS "actorName"
      FROM skill_group_history h
      LEFT JOIN users actor ON actor.id = h.actor_user_id
      WHERE h.group_id = $1
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT $2
    `,
    [groupId, MAX_ENTRIES],
  );
  return found.rows.map((row) => ({
    id: row.id,
    at: new Date(row.at).toISOString(),
    event: row.event,
    skill: row.skill,
    policy: row.policy,
    by: row.actorUserId === null ? null : row.actorUserId === viewerUserId ? "you" : row.actorName || "Someone",
  }));
}
