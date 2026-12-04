import { normalizeSkillKey } from "./cloud-save.js";
import { installationFolderFromKey } from "./sync-skill.js";
import { cloudSkillKeys } from "./cloud-skill-keys.js";
import { keyInputs, type KeyInputs, type QueryClient } from "./synced-cloud-key.js";

/**
 * Why people in a Set can't install one of its skills, in the few kinds the web explains:
 * not synced from the owner's Mac yet, its synced version holds a key the owner confirmed,
 * its synced copy was deleted, it's too large to sync (and has no public version), or its source can't be found.
 */
export type SetItemViewOnly = "not_synced" | "has_key" | "deleted" | "too_large" | "unavailable";

export function setItemViewOnly(reason: string | null | undefined): SetItemViewOnly | undefined {
  if (!reason) return undefined;
  if (reason === "synced_local_only") return "not_synced";
  if (reason === "cloud_confirmed_secret") return "has_key";
  if (reason === "cloud_deleted") return "deleted";
  if (reason === "cloud_too_large") return "too_large";
  return "unavailable";
}

/**
 * The cloud save keys of the skills Set items were added from on a Mac, by synced skill id. While a Mac has one,
 * its key there (as adding it to a Set works it out); once none does, the one saved skill named like it under its
 * folder's key ("notes", or "notes@codex" when taken). A few queries however many items: one per Mac, not per skill.
 */
export async function savedKeysForSetItems(client: QueryClient, userId: string, syncedSkillIds: string[],
  known: () => Promise<KeyInputs> = () => keyInputs(client, userId)): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  if (!syncedSkillIds.length) return keys;
  type Row = { id: string; name: string; source: string; stableKey: string; deviceId: string | null; isCurrent: boolean };
  const columns = `id, name, source, stable_key AS "stableKey", device_id AS "deviceId", is_current AS "isCurrent"`;
  const rows = (await client.query<Row>(`SELECT ${columns} FROM synced_skills WHERE user_id = $1 AND id = ANY($2::uuid[])`,
    [userId, [...new Set(syncedSkillIds)]])).rows;
  const normalized = (key: string | null | undefined) => {
    try { return key ? normalizeSkillKey(key) : null; } catch { return null; }
  };

  // On a Mac: its current copies decide the keys, read once per Mac.
  const devices = new Map<string | null, Row[]>();
  for (const row of rows.filter(row => row.isCurrent)) devices.set(row.deviceId, [...devices.get(row.deviceId) ?? [], row]);
  for (const [deviceId, own] of devices) {
    const copies = (await client.query<Row>(
      `SELECT ${columns} FROM synced_skills WHERE user_id = $1 AND is_current = true AND device_id IS NOT DISTINCT FROM $2::uuid
       ORDER BY lower(name), source, id`, [userId, deviceId])).rows
      .map(row => ({ ...row, installationFolder: installationFolderFromKey(row.stableKey, row.source) }));
    const { records, reported } = await known();
    const byCopy = cloudSkillKeys(copies, records, reported);
    for (const row of own) {
      const copy = copies.find(candidate => candidate.id === row.id);
      const key = normalized(copy ? byCopy.get(copy) : null);
      if (key) keys.set(row.id, key);
    }
  }

  // On no Mac now: matched by folder key and name among the saved skills, read once.
  const gone = rows.filter(row => !row.isCurrent);
  if (gone.length) {
    const saved = (await client.query<{ key: string; name: string | null }>(
      `SELECT skill_key AS key, skill_name AS name FROM cloud_saved_skills WHERE user_id = $1`, [userId])).rows;
    const lower = (name: string | null) => (name ?? "").normalize("NFC").toLowerCase();
    for (const row of gone) {
      const key = normalized(installationFolderFromKey(row.stableKey, row.source));
      if (!key) continue;
      const matches = saved.filter(item => (item.key === key || item.key.startsWith(`${key}@`)) && lower(item.name) === lower(row.name));
      if (matches.length === 1) keys.set(row.id, matches[0].key);
    }
  }
  return keys;
}

/** One Set item's saved-skill key; see savedKeysForSetItems. */
export async function savedKeyForSetItem(client: QueryClient, userId: string, syncedSkillId: string): Promise<string | null> {
  return (await savedKeysForSetItems(client, userId, [syncedSkillId])).get(syncedSkillId) ?? null;
}

/**
 * The owner's view-only Set items, added from a Mac, that now have a synced version the Set can share:
 * not one with a key the owner confirmed, and not one already in the Set as another item.
 */
export async function itemsWithSyncedCopy(client: QueryClient, ownerUserId: string, groupId: string,
  items: { id: string; syncedSkillId: string }[]): Promise<Set<string>> {
  const ready = new Set<string>();
  if (!items.length) return ready;
  const bySkill = await savedKeysForSetItems(client, ownerUserId, items.map(item => item.syncedSkillId));
  const keys = new Map<string, string>();
  for (const item of items) {
    const key = bySkill.get(item.syncedSkillId);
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
