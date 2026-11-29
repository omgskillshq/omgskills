import { normalizeSkillKey } from "./cloud-save.js";
import { installationFolderFromKey } from "./sync-skill.js";
import { cloudKeyOf, getSyncedSkill, keyInputs, type KeyInputs, type QueryClient } from "./synced-cloud-key.js";

/**
 * Why people in a Set can't install one of its skills, in the few kinds the web explains:
 * not synced from the owner's Mac yet, its synced version holds a key the owner confirmed,
 * its synced copy was deleted, or its source can't be found.
 */
export type SetItemViewOnly = "not_synced" | "has_key" | "deleted" | "unavailable";

export function setItemViewOnly(reason: string | null | undefined): SetItemViewOnly | undefined {
  if (!reason) return undefined;
  if (reason === "synced_local_only") return "not_synced";
  if (reason === "cloud_confirmed_secret") return "has_key";
  if (reason === "cloud_deleted") return "deleted";
  return "unavailable";
}

/**
 * The cloud save key of the skill a Set item was added from on a Mac. While a Mac has it, its key there;
 * once none does, the one saved skill named like it under its folder's key ("notes", or "notes@codex" when taken).
 */
export async function savedKeyForSetItem(client: QueryClient, userId: string, syncedSkillId: string,
  known: () => Promise<KeyInputs> = () => keyInputs(client, userId)): Promise<string | null> {
  const current = await getSyncedSkill(client, userId, syncedSkillId);
  if (current) return cloudKeyOf(client, userId, current, known);
  const old = (await client.query<{ stableKey: string; source: string; name: string }>(
    `SELECT stable_key AS "stableKey", source, name FROM synced_skills WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [syncedSkillId, userId]
  )).rows[0];
  const folder = old ? installationFolderFromKey(old.stableKey, old.source) : null;
  let key: string | null = null;
  try { key = folder ? normalizeSkillKey(folder) : null; } catch { key = null; }
  if (!key || !old) return null;
  const saved = await client.query<{ key: string; name: string | null }>(
    `SELECT skill_key AS key, skill_name AS name FROM cloud_saved_skills
     WHERE user_id = $1 AND (skill_key = $2 OR left(skill_key, length($2) + 1) = $2 || '@')`,
    [userId, key]
  );
  const name = old.name.normalize("NFC").toLowerCase();
  const matches = saved.rows.filter(row => (row.name ?? "").normalize("NFC").toLowerCase() === name);
  return matches.length === 1 ? matches[0].key : null;
}

/**
 * The owner's view-only Set items, added from a Mac, that now have a synced version the Set can share:
 * not one with a key the owner confirmed, and not one already in the Set as another item.
 */
export async function itemsWithSyncedCopy(client: QueryClient, ownerUserId: string, groupId: string,
  items: { id: string; syncedSkillId: string }[]): Promise<Set<string>> {
  const ready = new Set<string>();
  if (!items.length) return ready;
  let read: Promise<KeyInputs> | undefined;
  const known = () => (read ??= keyInputs(client, ownerUserId));
  const keys = new Map<string, string>();
  for (const item of items) {
    const key = await savedKeyForSetItem(client, ownerUserId, item.syncedSkillId, known);
    if (key) keys.set(item.id, key);
  }
  if (!keys.size) return ready;
  const shareable = await client.query<{ key: string }>(
    `SELECT saved.skill_key AS key
     FROM cloud_saved_skills saved
     JOIN cloud_releases cloud ON cloud.release_id = saved.current_release_id
     WHERE saved.user_id = $1 AND saved.skill_key = ANY($2::text[])
       AND NOT COALESCE('confirmed_secret' = ANY(cloud.labels), false)
       AND NOT EXISTS (SELECT 1 FROM skill_group_items other WHERE other.group_id = $3 AND other.source_id = saved.source_id)`,
    [ownerUserId, [...new Set(keys.values())], groupId]
  );
  const keysReady = new Set(shareable.rows.map(row => row.key));
  for (const [itemId, key] of keys) if (keysReady.has(key)) ready.add(itemId);
  return ready;
}
