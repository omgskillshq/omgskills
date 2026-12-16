#!/usr/bin/env node
// Nightly copy of the production database, kept outside Netlify. How it works, setup and
// restore: scripts/db-backup.md.
//
//   run           dump, encrypt, upload, then prove the dump restores (the nightly job)
//   check-db      the connection string can read everything we back up (setup)
//   check-bucket  the storage key can write to the backup bucket (setup)
//
// The repo and its job logs are public: never print rows, counts, hosts or tool output.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createR2Client } from "./data-store.mjs";

export const BACKUP_BUCKET = "omgskills-db-backups";
// A backup without these is not our database, whatever else is in it.
export const CORE_TABLES = ["public.users", "public.skill_groups", "public.cloud_saved_skills"];

// Netlify's record of which migrations ran. The read-only login may not see it, and a login that
// can also change the database is too much to keep in GitHub for a list that git can rebuild.
const SKIPPED_SCHEMA = "netlify";

/** libpq settings for a connection string, so the password never appears in a process list. */
export function pgEnv(connectionString) {
  let url;
  try { url = new URL(connectionString); } catch { throw new Error("The database connection string is not a valid URL"); }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname || !url.username || url.pathname.length < 2) {
    throw new Error("The database connection string must look like postgresql://user:password@host/database");
  }
  return {
    // Neon's pooled address shares sessions with the live app, which pg_dump must not touch. The
    // direct address is the same without "-pooler".
    PGHOST: url.hostname.replace(/^([^.]+)-pooler\./, "$1."),
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get("sslmode") ?? "require",
    PGCONNECT_TIMEOUT: "30",
  };
}

export const backupKey = (now = new Date()) => `db/${now.toISOString().slice(0, 19).replaceAll(":", "-")}Z.dump.age`;

/** Lines split on \n alone; readline would also split on characters people paste into text. */
export async function* splitLines(stream) {
  stream.setEncoding("utf8");
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    yield* lines;
  }
  if (rest) yield rest;
}

/** Rows per table in a plain-text dump. COPY escapes line breaks, so one line is one row. */
export async function countDumpRows(lines) {
  const counts = new Map();
  let table = null;
  for await (const line of lines) {
    if (table === null) {
      table = /^COPY (.+?) (?:\(.*\) )?FROM stdin;$/.exec(line)?.[1] ?? null;
      if (table !== null) counts.set(table, 0);
    } else if (line === "\\.") table = null;
    else counts.set(table, counts.get(table) + 1);
  }
  if (table !== null) throw new Error("The dump ends in the middle of a table");
  return counts;
}

export function verifyCounts(dumped, restored) {
  const empty = CORE_TABLES.filter((table) => !dumped.get(table));
  if (empty.length) throw new Error(`The dump has no rows in ${empty.join(", ")}`);
  const different = [...dumped].filter(([table, rows]) => restored.get(table) !== rows).map(([table]) => table);
  if (different.length) throw new Error(`The restored copy differs from the dump in ${different.join(", ")}`);
}

function start(command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-20_000); });
  const done = new Promise((resolve, reject) => {
    child.on("error", (error) => reject(new Error(`${command} could not start (${error.code})`)));
    child.on("close", (code) => resolve({ code, errors }));
  });
  done.catch(() => {}); // reported where it is awaited
  return { stdout: child.stdout, done };
}

async function run(command, args, env) {
  const { stdout, done } = start(command, args, env);
  const chunks = [];
  stdout.on("data", (chunk) => chunks.push(chunk));
  return { ...(await done), output: Buffer.concat(chunks).toString("utf8") };
}

/** Why pg_dump failed, without the server's address or account. */
export function dumpFailure(errors, env) {
  const line = errors.split("\n").find((text) => text.startsWith("pg_dump: error:")) ?? "pg_dump failed";
  return [env.PGPASSWORD, env.PGHOST, env.PGUSER].filter(Boolean)
    .reduce((text, secret) => text.replaceAll(secret, "***"), line).replace(/\([\da-f.:]+\)/g, "(***)");
}

async function dump(env, args) {
  const result = await run("pg_dump", ["--no-owner", "--no-acl", `--exclude-schema=${SKIPPED_SCHEMA}`, ...args], env);
  if (result.code !== 0) throw new Error(dumpFailure(result.errors, env));
  return result.output;
}

export async function checkDatabase(connectionString) {
  const schema = await dump(pgEnv(connectionString), ["--schema-only"]);
  const missing = CORE_TABLES.filter((table) => !schema.includes(`CREATE TABLE ${table} (`));
  if (missing.length) throw new Error(`This database has no ${missing.join(", ")}, so it is not the omgskills one`);
}

/** Restores the dump into an empty throwaway database and compares every table. */
export async function verifyRestore(file, connectionString) {
  const env = pgEnv(connectionString);
  // Errors here can quote row values, so only say that there were some. Netlify's own extensions
  // may not exist in the throwaway server; the row comparison below is what decides.
  const restore = await run("pg_restore", ["--no-owner", "--no-acl", "--dbname", env.PGDATABASE, file], env);
  const data = start("pg_restore", ["--data-only", "--file", "-", file]);
  const dumped = await countDumpRows(splitLines(data.stdout));
  if ((await data.done).code !== 0) throw new Error("The dump cannot be read back");
  const restored = new Map();
  for (const table of dumped.keys()) {
    const { code, output } = await run("psql", ["-XAtqc", `SELECT count(*) FROM ${table}`], env);
    if (code === 0) restored.set(table, Number(output.trim()));
  }
  verifyCounts(dumped, restored);
  return { cleanRestore: restore.code === 0 };
}

async function encrypt(source, target, recipient) {
  const { code } = await run("age", ["--encrypt", "--recipient", recipient, "--output", target, source]);
  if (code !== 0) throw new Error("age could not encrypt the dump; check DB_BACKUP_AGE_RECIPIENT");
}

/** The bucket refuses to replace a file, so a retry fails when the first try did arrive. */
export async function save(store, key, body) {
  try { await store.put(key, body); } catch (error) {
    if (!(await store.listKeys(key)).has(key)) throw error;
  }
}

function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export async function backup(env = process.env, { client, log = console.log, now = new Date() } = {}) {
  const source = pgEnv(required(env, "DB_BACKUP_DATABASE_URL"));
  const recipient = required(env, "DB_BACKUP_AGE_RECIPIENT");
  const checkUrl = required(env, "DB_BACKUP_CHECK_URL");
  const store = client ?? createR2Client({ ...env, R2_BUCKET: BACKUP_BUCKET });
  const folder = mkdtempSync(join(tmpdir(), "db-backup-"));
  try {
    const plain = join(folder, "db.dump");
    await dump(source, ["--format", "custom", "--file", plain]);
    await encrypt(plain, `${plain}.age`, recipient);
    const key = backupKey(now);
    await save(store, key, readFileSync(`${plain}.age`));
    log(`Saved ${key}`);
    // After the upload: a copy with a problem is still better than no copy.
    const { cleanRestore } = await verifyRestore(plain, checkUrl);
    log("Test restore passed: every table matches");
    if (!cleanRestore) log("::warning::Something other than rows (an extension, index or link between tables) did not restore cleanly");
    return key;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function main(command) {
  if (command === "run") await backup();
  else if (command === "check-db") {
    await checkDatabase(required(process.env, "DB_BACKUP_DATABASE_URL"));
    console.log("Database: OK");
  } else if (command === "check-bucket") {
    const store = createR2Client({ ...process.env, R2_BUCKET: BACKUP_BUCKET });
    const key = `setup/${new Date().toISOString()}.txt`; // a new name each time: the bucket blocks replacing files
    await save(store, key, Buffer.from("setup check\n"));
    if (!(await store.listKeys("setup/")).has(key)) throw new Error("The test file is not in the backup bucket");
    console.log("Backup bucket: OK");
  } else throw new Error("Usage: node scripts/db-backup.mjs run | check-db | check-bucket");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main(process.argv[2]).catch((error) => {
    console.error(`db-backup: ${error.message}`);
    process.exitCode = 1;
  });
}
