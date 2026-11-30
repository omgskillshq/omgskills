/*
 * Contributors: people the Set's owner invited by email and let add skills. A contributor adds their own saved skills
 * and library skills, and takes out what they added. Their saved skill is shared through the Set because they added
 * it; its newer versions come to the Set (under the Set's updates setting) while they're still a contributor. Once
 * they aren't (taken off the list, or no longer allowed to add), what they added stays at the version the Set has,
 * and the owner can take it out.
 *
 * The SQL below takes SQL expressions (table aliases and columns), never user input.
 */

/**
 * SQL condition: the item's private source may be shared through the Set: the Set's owner owns it, or the person
 * who owns it added it (a contributor). A copied Set's items keep no adder, so someone else's skill isn't shared there.
 */
export function sharedSourceSql(source: string, item: string, group: string) {
  return `(${source}.owner_user_id = ${group}.owner_user_id OR ${source}.owner_user_id = ${item}.added_by_user_id)`;
}

/**
 * SQL condition: `userId` may add skills to the Set now: on its invite list, allowed to add, and the Set live and
 * invite-only (as the "contribute" access check).
 */
export function activeContributorSql(group: string, userId: string) {
  return `${group}.visibility = 'restricted' AND ${group}.disabled_at IS NULL AND EXISTS (
    SELECT 1 FROM skill_group_allowed_emails contributor_email
    JOIN users contributor ON contributor.email = contributor_email.email
    WHERE contributor_email.group_id = ${group}.id AND contributor_email.can_contribute AND contributor.id = ${userId}
  )`;
}

/**
 * SQL condition: the newer saved versions of the item's skill come to the Set: it's the owner's own skill, or a
 * contributor's that they added while they're still a contributor.
 */
export function takesSourceUpdatesSql(source: string, item: string, group: string) {
  return `(${source}.owner_user_id = ${group}.owner_user_id
    OR (${source}.owner_user_id = ${item}.added_by_user_id AND (${activeContributorSql(group, `${item}.added_by_user_id`)})))`;
}
