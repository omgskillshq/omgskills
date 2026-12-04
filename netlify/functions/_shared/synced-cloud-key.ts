import { normalizeSkillKey, readCloudRecordNames, readReportedCloudKeys } from "./cloud-save.js";
import { cloudSkillKeys } from "./cloud-skill-keys.js";
import { installationFolderFromKey } from "./sync-skill.js";
import type { getPgPool } from "./db.js";

export type SyncedSkill = {
  id: string;
  name: string;
  description: string | null;
  identityStatus: string;
  catalogSkillId: string | null;
  skillMdSha: string;
  stableKey: string;
  source: string;
  /** The repository its Mac's git remote names, and the skill's folder in it: where its public version may be. */
  githubUrl?: string | null;
  gitRelativePath?: string | null;
  /** The Mac it's on: its skip report says why it didn't sync. */
  deviceId?: string | null;
};

/**
 * The cloud save key of one synced skill: the one its Mac reported using, else its folder name, unless another
 * skill in a same-name folder holds that key (see cloud-skill-keys.ts). Its Mac's other current copies and the
 * saved skills decide.
 */
export async function cloudKeyOf(client: QueryClient, userId: string, skill: SyncedSkill,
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

export type QueryClient = Pick<ReturnType<typeof getPgPool>, "query">;

/** What decides keys besides the copies: the saved skills' names and each Mac's reported keys. Read once per request. */
export type KeyInputs = { records: Awaited<ReturnType<typeof readCloudRecordNames>>; reported: Awaited<ReturnType<typeof readReportedCloudKeys>> };
export async function keyInputs(client: QueryClient, userId: string): Promise<KeyInputs> {
  const [records, reported] = await Promise.all([readCloudRecordNames(client, userId), readReportedCloudKeys(client, userId)]);
  return { records, reported };
}

export async function getSyncedSkill(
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
        source,
        github_url AS "githubUrl",
        git_relative_path AS "gitRelativePath",
        device_id AS "deviceId"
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

