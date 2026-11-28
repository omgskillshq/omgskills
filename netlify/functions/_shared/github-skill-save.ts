// Saves a skill read from GitHub (github-skill-import.ts) into the person's My skills, as if their Mac had
// synced it: no device, a new key of its own. Their Macs then list it as not installed and can install it.
import type { Pool } from "pg";
import { CloudSaveError, readCloudRecordNames, readCloudSaveSettings, saveCloudVersion, storeCloudBlobs, MAX_BLOB_BATCH_FILES,
  normalizeSkillKey } from "./cloud-save.js";
import type { CloudObjectStore } from "./cloud-store.js";
import { candidateKey, cloudNameKey } from "./cloud-skill-keys.js";
import { addSkillTrust, type AddSkillTrust } from "./add-skill-trust.js";
import { GithubImportError, manifestOf, type GithubSkill } from "./github-skill-import.js";
import { parseGithubSource, type GithubSource } from "./github-source.js";

/** The first free key for the skill: its folder name, then "<folder>@agents", "@agents-2", …; null when none is valid. */
export function githubSkillKey(skill: Pick<GithubSkill, "folder" | "repo" | "name">, taken: Set<string>): string | null {
  const valid = (key: string) => { try { return normalizeSkillKey(key) === key; } catch { return false; } };
  const folder = cloudNameKey(skill.folder.split("/").filter(Boolean).at(-1) ?? skill.repo.split("/")[1] ?? skill.name);
  const named = cloudNameKey(skill.name).replace(/[/\\]/g, "-").replace(/^\.+/, "").trim();
  const base = [folder, named].find(candidate => candidate && valid(candidate) && valid(candidateKey(candidate, "agents", 1)));
  if (!base) return null;
  for (let index = 0; index < 1000; index += 1) {
    const key = candidateKey(base, "agents", index);
    if (!taken.has(key)) return key;
  }
  return null;
}

/** Where a skill read from GitHub came from; an upload (no repo) has none. */
function sourceOf(skill: GithubSkill): GithubSource | null {
  if (!skill.repo) return null;
  return parseGithubSource({ repo: skill.fullName ?? skill.repo, folder: skill.folder, commitSha: skill.commitSha, stars: skill.stars });
}

const SYNC_OFF = "Sync is off. Turn on Sync My skills (menu → Sync) to add skills here.";
const MAX_SKILL_MD_CHARS = 20_000;
const MAX_LISTED_FILES = 100;
const MAX_LISTED_SECRET_FILES = 20;
const MAX_FINDINGS_PER_FILE = 5;
const MAX_LINE_CHARS = 160;

/**
 * The line with anything that could be the key itself shown by its ends only (runs of key-like characters
 * with a digit, or long ones), so words and placeholders like YOUR_API_KEY stay readable.
 */
export function maskedLine(line: string): string {
  const text = line.trim().slice(0, MAX_LINE_CHARS * 2);
  const masked = text.replace(/[A-Za-z0-9_+/=.-]{8,}/g, (run) => !/\d/.test(run) && run.length < 20 ? run
    : run.length >= 16 ? `${run.slice(0, 4)}…${run.slice(-4)}` : `${run.slice(0, 2)}…${run.slice(-2)}`);
  return masked.length > MAX_LINE_CHARS ? `${masked.slice(0, MAX_LINE_CHARS)}…` : masked;
}

/** Each file that looks like it holds a key or password, with the lines that did, for the person to check. */
export function secretsPreview(skill: Pick<GithubSkill, "files" | "secrets">) {
  return skill.secrets.slice(0, MAX_LISTED_SECRET_FILES).map((held) => {
    const data = skill.files.find((file) => file.blobSha === held.blobSha && file.path === held.path)?.data;
    const lines = data ? new TextDecoder("utf-8").decode(data).split("\n") : [];
    return {
      path: held.path, blobSha: held.blobSha, findingCount: held.findings.length,
      findings: held.findings.slice(0, MAX_FINDINGS_PER_FILE).map((finding) => ({
        line: finding.line, kind: finding.kind, text: maskedLine(lines[finding.line - 1] ?? ""),
      })),
    };
  });
}

/** The first file the person hasn't confirmed, as a sentence; null when every one is confirmed. */
function unconfirmedSecret(skill: Pick<GithubSkill, "secrets">, confirmed: ReadonlySet<string>): string | null {
  const held = skill.secrets.find((file) => !confirmed.has(file.blobSha));
  if (!held) return null;
  return `"${held.path}" line ${held.findings[0]?.line ?? 1} looks like a password or key (${held.findings[0]?.kind ?? "key"}). `
    + "Check it, then confirm it's safe to add.";
}

/** The blob hashes a request says the person confirmed; anything else in the list is dropped. */
export function confirmedSecretsOf(value: unknown): string[] {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value)
    ? [...new Set(value.slice(0, 512).filter((sha): sha is string => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)))]
    : [];
}

export type SkillPreviewOptions = { trust?: (skill: GithubSkill) => Promise<AddSkillTrust> };

/** What the web shows before adding: the skill, its files, what we know of where it's from, and anything to check. */
export async function skillPreview(pool: Pool, userId: string, skill: GithubSkill, options: SkillPreviewOptions = {}) {
  const [settings, records, trust] = await Promise.all([readCloudSaveSettings(pool, userId), readCloudRecordNames(pool, userId),
    (options.trust ?? addSkillTrust)(skill).catch((): AddSkillTrust => ({ creator: null, library: null }))]);
  const blocker = !settings.enabled ? SYNC_OFF
    : records.some(record => record.name === cloudNameKey(skill.name)) ? `You already have a skill named "${skill.name}" in My skills.`
    : null;
  return {
    repo: skill.repo, commitSha: skill.commitSha, folder: skill.folder, name: skill.name, description: skill.description,
    skillMd: skill.skillMd.slice(0, MAX_SKILL_MD_CHARS), skillMdTruncated: skill.skillMd.length > MAX_SKILL_MD_CHARS,
    labels: skill.labels, fileCount: skill.files.length, totalBytes: skill.totalBytes,
    files: skill.files.slice(0, MAX_LISTED_FILES).map(file => ({ path: file.path, bytes: file.data.byteLength })),
    secrets: secretsPreview(skill), secretFileCount: skill.secrets.length, trust,
    blocker,
  };
}

/**
 * Refusals use 409, never 403: the web treats 403 as lost access.
 * `confirmedSecrets`: the files (blob hashes) the person checked and confirmed are safe, from the preview they saw.
 * A key-looking file not among them stops the add, so nothing is saved that they weren't shown.
 */
export async function saveGithubSkill(pool: Pool, store: CloudObjectStore, userId: string, skill: GithubSkill,
  options: { confirmedSecrets?: readonly string[] } = {}) {
  const settings = await readCloudSaveSettings(pool, userId);
  if (!settings.enabled) throw new GithubImportError("sync_off", SYNC_OFF, 409);
  const confirmed = new Set(options.confirmedSecrets ?? []);
  const unconfirmed = unconfirmedSecret(skill, confirmed);
  if (unconfirmed) throw new GithubImportError("secret", unconfirmed, 409);
  const confirmBlobShas = new Set(skill.secrets.map((file) => file.blobSha));
  const records = await readCloudRecordNames(pool, userId);
  const name = cloudNameKey(skill.name);
  const alreadyAdded = () => new GithubImportError("already_added", `You already have a skill named "${skill.name}" in My skills.`, 409);
  if (records.some(record => record.name === name)) throw alreadyAdded();
  // Keys held by saved skills, skills left out of sync, and Mac saves waiting for review are all taken.
  const reviews = await pool.query<{ key: string }>("SELECT skill_key AS key FROM cloud_skill_reviews WHERE user_id = $1", [userId]);
  const taken = new Set([...records.map(record => record.key), ...settings.excludedSkillKeys, ...reviews.rows.map(row => row.key)]);
  try {
    for (let start = 0; start < skill.files.length; start += MAX_BLOB_BATCH_FILES) {
      const results = await storeCloudBlobs(pool, store, { userId, deviceId: null, confirmBlobShas,
        files: skill.files.slice(start, start + MAX_BLOB_BATCH_FILES).map(({ blobSha, data }) => ({ blobSha, data })) });
      // The import's scan and the store's agree, so a held file here is only a backstop.
      if (results.some(result => result.status === "needs_review")) {
        throw new GithubImportError("secret", "A file looks like it holds a password or key, so the skill wasn't added.");
      }
    }
    // Another add can take the chosen key first; then the next free key is tried.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const key = githubSkillKey(skill, taken);
      if (!key) throw new GithubImportError("unsupported_file", "This skill's folder name can't be used as a skill name.", 422);
      try {
        const saved = await saveCloudVersion(pool, { userId, deviceId: null, skillKey: key, files: manifestOf(skill.files), skillName: skill.name,
          skillDescription: skill.description, githubSource: sourceOf(skill) });
        if (saved.status !== "saved") throw new GithubImportError("unavailable", "The skill couldn't be saved. Try again.", 503);
        return { key: saved.skill.key, name: skill.name };
      } catch (error) {
        if (!(error instanceof CloudSaveError && error.code === "name_taken")) throw error;
        // The key was taken meanwhile: by this same skill (a second tab or click), or by another one.
        if ((await readCloudRecordNames(pool, userId)).some(record => record.name === name)) throw alreadyAdded();
        taken.add(key);
      }
    }
    throw new GithubImportError("unavailable", "The skill couldn't be saved. Try again.", 503);
  } catch (error) {
    if (!(error instanceof CloudSaveError)) throw error;
    const messages: Partial<Record<CloudSaveError["code"], [string, number]>> = {
      disabled: [SYNC_OFF, 409],
      quota_exceeded: ["Your My skills storage is full (1 GB). Delete some synced skills, then try again.", 413],
      file_too_large: ["A file in this skill is too big to save.", 413],
      invalid_package: ["This skill's files can't be saved.", 422],
      invalid_skill_key: ["This skill's folder name can't be used as a skill name.", 422],
      needs_review: ["A file looks like it holds a password or key, so the skill wasn't added.", 422],
    };
    const known = messages[error.code];
    throw new GithubImportError(error.code === "disabled" ? "sync_off" : "unavailable",
      known?.[0] ?? "The skill couldn't be saved. Try again.", known?.[1] ?? 503);
  }
}
