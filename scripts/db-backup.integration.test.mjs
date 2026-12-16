// Needs DB_BACKUP_TEST_URL (a disposable Postgres server; this only adds databases to it), the
// Postgres tools and age.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { backup, checkDatabase, pgEnv } from "./db-backup.mjs";

const base = process.env.DB_BACKUP_TEST_URL;
if (!base) throw new Error("DB_BACKUP_TEST_URL is required; use a disposable local database server");
const migrations = fileURLToPath(new URL("../netlify/database/migrations", import.meta.url));
const psql = (url, ...args) => execFileSync("psql", ["-XAtq", "-v", "ON_ERROR_STOP=1", ...args],
  { env: { ...process.env, ...pgEnv(url) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let created = 0;
const newDatabase = () => {
  const name = `backup_test_${process.pid}_${Date.now()}_${++created}`;
  psql(base, "-c", `CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.href;
};
const newAppDatabase = () => {
  const url = newDatabase();
  for (const name of readdirSync(migrations).sort()) psql(url, "-f", join(migrations, name, "migration.sql"));
  return url;
};

/** The same database as Netlify's read-only login sees it: our tables, but not Netlify's own schema. */
const asReadOnly = (url) => {
  const role = `backup_reader_${process.pid}_${Date.now()}`;
  psql(url, "-c", `CREATE SCHEMA netlify; CREATE TABLE netlify.migrations (name text);
    CREATE ROLE ${role} LOGIN PASSWORD 'made-up';
    GRANT USAGE ON SCHEMA public TO ${role};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role};`);
  const readOnly = new URL(url);
  readOnly.username = role;
  readOnly.password = "made-up";
  return readOnly.href;
};

const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const MADE_UP_ROWS = `
  INSERT INTO users (id, clerk_user_id, email, display_name) VALUES
    ('${id(1)}', 'made-up-1', 'one@example.invalid', E'made-up\\n\\\\.\\n\\ttext\\u2028more'),
    ('${id(2)}', 'made-up-2', 'two@example.invalid', NULL);
  INSERT INTO skill_groups (owner_user_id, name, slug) VALUES ('${id(1)}', 'made-up', 'made-up');
  INSERT INTO skill_sources (id, kind, normalized_root, owner_user_id) VALUES ('${id(3)}', 'cloud', 'made-up', '${id(1)}');
  INSERT INTO skill_releases (id, source_id, commit_sha, tree_sha, skill_md_sha, created_by)
    VALUES ('${id(4)}', '${id(3)}', repeat('a', 40), repeat('a', 40), repeat('a', 40), 'made-up');
  INSERT INTO cloud_saved_skills (source_id, user_id, skill_key, current_release_id)
    VALUES ('${id(3)}', '${id(1)}', 'made-up', '${id(4)}');`;

test("a backup of our real schema encrypts, uploads, decrypts and restores", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "backup-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = newAppDatabase();
  const readOnly = asReadOnly(source);
  await checkDatabase(readOnly);
  psql(source, "-c", MADE_UP_ROWS);

  const identity = join(folder, "key.txt");
  execFileSync("age-keygen", ["-o", identity], { stdio: "ignore" });
  const recipient = execFileSync("age-keygen", ["-y", identity], { encoding: "utf8" }).trim();
  const uploads = new Map();
  const lines = [];
  const options = { client: { put: async (key, body) => uploads.set(key, body) }, log: (line) => lines.push(line) };
  const key = await backup({ DB_BACKUP_DATABASE_URL: readOnly, DB_BACKUP_AGE_RECIPIENT: recipient, DB_BACKUP_CHECK_URL: newDatabase() }, options);

  assert.deepEqual(lines, [`Saved ${key}`, "Test restore passed: every table matches"]);
  const encrypted = uploads.get(key);
  assert.ok(encrypted.toString("latin1").startsWith("age-encryption.org/v1"));
  assert.ok(!encrypted.includes("made-up"));

  // The two commands in db-backup.md, from the uploaded file and the bare key line.
  writeFileSync(join(folder, "backup.age"), encrypted);
  const open = (restore, env = {}) => execFileSync("bash", ["-o", "pipefail", "-c",
    `grep '^AGE-SECRET-KEY-' key.txt | tr -d '\\n' | age --decrypt --identity - backup.age | ${restore}`],
    { cwd: folder, env: { ...process.env, ...env }, encoding: "utf8" });
  assert.match(open("pg_restore --list"), /TABLE DATA public users/);
  const target = newDatabase();
  open('pg_restore --exit-on-error --no-owner --no-acl --dbname "$NEW_DATABASE_URL"', { NEW_DATABASE_URL: target });
  for (const table of ["users", "skill_groups", "skill_releases", "cloud_saved_skills"]) {
    const rows = `SELECT to_jsonb(t) FROM ${table} t ORDER BY 1`;
    assert.equal(psql(target, "-c", rows), psql(source, "-c", rows), table);
  }
});

test("an empty database or somebody else's is refused", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "backup-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const identity = join(folder, "key.txt");
  execFileSync("age-keygen", ["-o", identity], { stdio: "ignore" });
  const recipient = execFileSync("age-keygen", ["-y", identity], { encoding: "utf8" }).trim();
  const env = { DB_BACKUP_DATABASE_URL: newAppDatabase(), DB_BACKUP_AGE_RECIPIENT: recipient, DB_BACKUP_CHECK_URL: newDatabase() };
  await assert.rejects(backup(env, { client: { put: async () => {} }, log: () => {} }), /no rows in public\.users/);
  await assert.rejects(checkDatabase(newDatabase()), /not the omgskills one/);
});
