import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";

import { backupKey, countDumpRows, dumpFailure, pgEnv, save, splitLines, verifyCounts } from "./db-backup.mjs";

test("reads a connection string into libpq settings", () => {
  const env = pgEnv("postgresql://a%40b:p%2Fw@db.example.invalid/main?sslmode=verify-full");
  assert.deepEqual([env.PGHOST, env.PGPORT, env.PGUSER, env.PGPASSWORD, env.PGDATABASE, env.PGSSLMODE],
    ["db.example.invalid", "5432", "a@b", "p/w", "main", "verify-full"]);
  assert.equal(pgEnv("postgres://u:p@h/d").PGSSLMODE, "require");
  assert.equal(pgEnv("postgres://u:p@ep-a-1-pooler.c-2.example.invalid/d").PGHOST, "ep-a-1.c-2.example.invalid");
});

test("a bad connection string fails without repeating it", () => {
  for (const value of ["hunter2", "https://u:hunter2@h/d", "postgresql://u:hunter2@h"]) {
    assert.throws(() => pgEnv(value), (error) => !error.message.includes("hunter2"));
  }
});

test("counts rows per table", async () => {
  const counts = await countDumpRows([
    "SET x = 1;", "COPY public.users (id, name) FROM stdin;", "1\tCOPY public.fake (id) FROM stdin;", "2\t\\\\.", "\\.",
    "COPY public.\"Odd name\" (id) FROM stdin;", "\\.", "SELECT 1;",
  ]);
  assert.deepEqual([...counts], [["public.users", 2], ["public.\"Odd name\"", 0]]);
  await assert.rejects(countDumpRows(["COPY public.users (id) FROM stdin;", "1"]), /middle of a table/);
});

test("odd line characters inside a row do not count as rows", async () => {
  const text = "COPY public.users (id) FROM stdin;\none\u2028two\u2029three\rfour\u0085\n\\.\n";
  const chunks = [...Buffer.from(text)].map((byte) => Buffer.from([byte])); // splits characters too
  assert.deepEqual([...await countDumpRows(splitLines(Readable.from(chunks, { objectMode: false })))], [["public.users", 1]]);
});

test("fails on an empty core table, a missing table or missing rows", () => {
  const good = new Map([["public.users", 2], ["public.skill_groups", 1], ["public.cloud_saved_skills", 1], ["public.other", 0]]);
  verifyCounts(good, new Map(good));
  assert.throws(() => verifyCounts(new Map([...good, ["public.users", 0]]), good), /no rows in public\.users/);
  assert.throws(() => verifyCounts(good, new Map([...good, ["public.users", 1]])), /differs from the dump in public\.users/);
  assert.throws(() => verifyCounts(good, new Map([...good].slice(0, 3))), /public\.other/);
});

test("a failed dump never shows the server, account or password", () => {
  const env = { PGHOST: "db.example.invalid", PGUSER: "owner", PGPASSWORD: "hunter2" };
  const message = dumpFailure('pg_dump: error: connection to server at "db.example.invalid" (10.1.2.3), port 5432 failed: FATAL:  password authentication failed for user "owner"\nmore', env);
  assert.equal(message, 'pg_dump: error: connection to server at "***" (***), port 5432 failed: FATAL:  password authentication failed for user "***"');
  assert.equal(dumpFailure("odd output hunter2", env), "pg_dump failed");
});

test("a retried upload counts as saved only when the file is there", async () => {
  const store = (keys) => ({ put: async () => { throw new Error("R2 upload failed: 409"); }, listKeys: async () => new Set(keys) });
  await save(store(["db/a"]), "db/a", "x");
  await assert.rejects(save(store(["db/a2"]), "db/a", "x"), /409/);
});

test("backups sort by time", () => {
  assert.equal(backupKey(new Date("2026-12-16T04:41:07.123Z")), "db/2026-12-16T04-41-07Z.dump.age");
});

test("the jobs keep the public repo free of backup data and secrets", () => {
  const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  assert.doesNotMatch(read("db-backup.yml"), /upload-artifact|actions\/cache|pull_request|contents: write|services:/);
  assert.doesNotMatch(read("db-backup-test.yml"), /secrets\.|upload-artifact|contents: write/);
});
