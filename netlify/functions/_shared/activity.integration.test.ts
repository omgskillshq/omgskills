import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import type { Context } from "@netlify/functions";
import { handleActivity, readActivity, recordActivity, type ActivityEntry } from "./activity.js";
import { deleteCloudSkills, saveCloudVersion, storeCloudBlob, updateCloudSaveSettings } from "./cloud-save.js";
import type { CloudObjectStore } from "./cloud-store.js";
import { handleMySkills } from "./my-skills.js";
import { recordSetItemChange } from "./set-history.js";
import { gitObjectSha } from "./skill-package.js";
import { portalGroupDetail } from "../portal-group-detail.mjs";
import { portalGroupAllowedEmails } from "../portal-group-allowed-emails.mjs";

const connectionString = process.env.AUTH_TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("AUTH_TEST_DATABASE_URL is required for activity integration tests");
}

const migrationsDirectory = fileURLToPath(new URL("../../database/migrations", import.meta.url));

async function withMigratedSchema(run: (pool: Pool) => Promise<void>) {
  const schema = `activity_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString });
  const client = await admin.connect();
  try {
    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}", public`);
    const entries = (await readdir(migrationsDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^\d{14}_/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of entries) {
      await client.query(await readFile(path.join(migrationsDirectory, name, "migration.sql"), "utf8"));
    }
  } finally {
    client.release();
  }
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},public`, connectionTimeoutMillis: 2000 });
  try {
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
}

class MemoryStore implements CloudObjectStore {
  readonly objects = new Map<string, Buffer>();
  async put(key: string, body: Uint8Array) { this.objects.set(key, Buffer.from(body)); }
  async get(key: string) { return this.objects.get(key)!; }
  async deleteMany(keys: string[]) { for (const key of keys) this.objects.delete(key); return []; }
}

async function createUser(pool: Pool) {
  const id = randomUUID();
  await pool.query("INSERT INTO users (id, clerk_user_id, email, display_name) VALUES ($1, $2, $3, 'Ada')",
    [id, `clerk-${id}`, `${id}@example.com`]);
  return { id, clerkUserId: `clerk-${id}`, email: `${id}@example.com`, displayName: "Ada" };
}

async function createSet(pool: Pool, ownerUserId: string, name: string, favorites = false) {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO skill_groups (owner_user_id, name, slug, visibility, is_favorites) VALUES ($1, $2, $3, 'private', $4) RETURNING id",
    [ownerUserId, name, `${name.toLowerCase().replaceAll(" ", "-")}-${randomUUID().slice(0, 8)}`, favorites],
  );
  return result.rows[0].id;
}

const ownerAccess = (id: string, isFavorites = false) => async () => ({
  id, slug: "set", accessRole: "owner", isFavorites, visibility: "private", ownerUserId: "",
}) as never;
const context = {} as Context;
const json = (method: string, url: string, body?: unknown) => new Request(url, {
  method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const lines = (entries: ActivityEntry[]) => entries.map((entry) =>
  [entry.event, entry.skill, entry.set?.name, entry.set?.id ? "linked" : entry.set ? "gone" : null, entry.detail]
    .filter((part) => part !== null && part !== undefined).join(" | ")).reverse();

test("the main actions land in the person's activity, in the same statement or transaction as the change", async () => {
  await withMigratedSchema(async (pool) => {
    const user = await createUser(pool);
    const deps = { getPgPool: () => pool, requirePortalUser: async () => user };

    // My skills: a library skill added (a repeat add is not a second entry), then removed (named as when added).
    const catalog = { loadPublishedSkills: async () => [{ id: "ann/tools:notes", name: "Notes" }] as never };
    const add = () => handleMySkills(json("POST", "https://omgskills.com/api/portal/my-skills", { catalogSkillId: "ann/tools:notes" }),
      { ...deps, ...catalog });
    assert.equal((await add()).status, 200);
    assert.equal((await add()).status, 200);
    // Another entry for the same skill under another name (a Set's copy, say) doesn't name the removal.
    await recordActivity(pool, user.id, { event: "skill_favorited", catalogSkillId: "ann/tools:notes", skillName: "Notes fork" });
    const removeUrl = "https://omgskills.com/api/portal/my-skills?catalogSkillId=ann%2Ftools%3Anotes";
    assert.equal((await handleMySkills(new Request(removeUrl, { method: "DELETE" }), deps)).status, 200);
    // Removing what's not there leaves no entry.
    assert.equal((await handleMySkills(new Request(removeUrl, { method: "DELETE" }), deps)).status, 200);

    // A skill added on the web (from GitHub or a folder) and then taken out of My skills.
    const store = new MemoryStore();
    await updateCloudSaveSettings(pool, user.id, { enabled: true });
    const text = "---\nname: drafts\ndescription: Draft things.\n---\n# Drafts\n";
    const data = Buffer.from(text);
    await storeCloudBlob(pool, store, { userId: user.id, blobSha: gitObjectSha("blob", data), data });
    const saved = await saveCloudVersion(pool, { userId: user.id, deviceId: null, skillKey: "drafts", skillName: "drafts",
      files: [{ path: "SKILL.md", mode: "100644", blobSha: gitObjectSha("blob", data), byteSize: data.byteLength }] });
    assert.equal(saved.status, "saved");
    await deleteCloudSkills(pool, store, { userId: user.id, skillKey: "drafts" });

    // A Set: created, a skill in and out, shared, an invite sent and taken back, then deleted.
    const setId = await createSet(pool, user.id, "Writing");
    await recordActivity(pool, user.id, { event: "set_created", groupId: setId, setName: "Writing" });
    const item = await pool.query<{ id: string }>(
      "INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name) VALUES ($1, 'catalog', 'ann/tools:notes', 'Notes') RETURNING id",
      [setId]);
    await recordSetItemChange(pool, { groupId: setId, itemId: item.rows[0].id, event: "item_added", by: user.id });
    await recordSetItemChange(pool, { groupId: setId, itemId: item.rows[0].id, event: "item_removed", by: user.id });
    const groupDeps = { ...deps, requireGroupAccess: ownerAccess(setId) } as never;
    const detailUrl = `https://omgskills.com/api/portal/groups/${setId}`;
    assert.equal((await portalGroupDetail(json("PATCH", detailUrl, { visibility: "restricted" }), context, groupDeps)).status, 200);
    // A change that leaves who can see it as it was is not an entry.
    assert.equal((await portalGroupDetail(json("PATCH", detailUrl, { name: "Writing tools" }), context, groupDeps)).status, 200);
    const emailsUrl = `${detailUrl}/allowed-emails`;
    assert.equal((await portalGroupAllowedEmails(json("POST", emailsUrl, { email: "Friend@Example.com" }), context, groupDeps)).status, 201);
    assert.equal((await portalGroupAllowedEmails(json("POST", emailsUrl, { email: "friend@example.com" }), context, groupDeps)).status, 201);
    const emailId = (await pool.query<{ id: string }>("SELECT id FROM skill_group_allowed_emails WHERE group_id = $1", [setId])).rows[0].id;
    assert.equal((await portalGroupAllowedEmails(json("DELETE", emailsUrl, { emailId }), context, groupDeps)).status, 200);

    // A favorite: no Set named, and Favorites isn't a Set the person made.
    const favoritesId = await createSet(pool, user.id, "Favorite Skills", true);
    const favorite = await pool.query<{ id: string }>(
      "INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name) VALUES ($1, 'catalog', 'ann/tools:notes', 'Notes') RETURNING id",
      [favoritesId]);
    await recordSetItemChange(pool, { groupId: favoritesId, itemId: favorite.rows[0].id, event: "item_added", by: user.id });

    // An update setting changed is read from the Set's own history.
    await pool.query("INSERT INTO skill_group_history (group_id, event, actor_user_id, update_policy) VALUES ($1, 'policy_changed', $2, 'review')",
      [setId, user.id]);

    let entries = await readActivity(pool, user.id);
    assert.deepEqual(lines(entries), [
      "skill_added | Notes",
      "skill_favorited | Notes fork",
      "skill_removed | Notes",
      "skill_added | drafts",
      "skill_removed | drafts",
      "set_created | Writing tools | linked",
      "set_skill_added | Notes | Writing tools | linked",
      "set_skill_removed | Notes | Writing tools | linked",
      "set_visibility | Writing tools | linked | restricted",
      "set_invited | Writing tools | linked | friend@example.com",
      "set_uninvited | Writing tools | linked | friend@example.com",
      "skill_favorited | Notes",
      "set_policy_changed | Writing tools | linked | review",
    ]);

    // Deleting the Set: its entries keep the name they had, and no longer link to it. Favorites aren't deleted.
    assert.equal((await portalGroupDetail(new Request(detailUrl, { method: "DELETE" }), context, groupDeps)).status, 200);
    entries = await readActivity(pool, user.id);
    assert.deepEqual(lines(entries).slice(-3), [
      "set_uninvited | Writing tools | gone | friend@example.com",
      "skill_favorited | Notes",
      "set_deleted | Writing tools | gone",
    ]);
    assert.ok(!lines(entries).some((line) => line.includes("linked")));

    // Another person sees none of it; the endpoint returns the signed-in person's entries.
    const other = await createUser(pool);
    assert.deepEqual(await readActivity(pool, other.id), []);
    const response = await handleActivity(new Request("https://omgskills.com/api/portal/activity"), deps);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { entries: unknown[] }).entries.length, entries.length);
    // A skill they put in someone else's Set keeps that Set's name from then, not a later rename.
    const theirs = await createSet(pool, other.id, "Team");
    const added = await pool.query<{ id: string }>(
      "INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name) VALUES ($1, 'catalog', 'a/b:c', 'C') RETURNING id", [theirs]);
    await recordSetItemChange(pool, { groupId: theirs, itemId: added.rows[0].id, event: "item_added", by: user.id });
    await pool.query("UPDATE skill_groups SET name = 'Renamed' WHERE id = $1", [theirs]);
    assert.deepEqual((await readActivity(pool, user.id))[0].set, { id: null, name: "Team" });
    await pool.query("DELETE FROM skill_groups WHERE id = $1", [theirs]);

    // Entries older than a year are dropped as the page is read.
    await pool.query("UPDATE user_activity SET created_at = now() - interval '13 months' WHERE user_id = $1 AND event = 'skill_favorited'", [user.id]);
    entries = await readActivity(pool, user.id);
    assert.ok(!entries.some((entry) => entry.event === "skill_favorited"));
    assert.equal((await pool.query("SELECT 1 FROM user_activity WHERE user_id = $1 AND event = 'skill_favorited'", [user.id])).rowCount, 0);

    // Deleting the account takes its activity with it: see account-delete.integration.test.ts.
  });
});

test("a change that's rolled back leaves no entry", async () => {
  await withMigratedSchema(async (pool) => {
    const user = await createUser(pool);
    const setId = await createSet(pool, user.id, "Drafts");
    const item = await pool.query<{ id: string }>(
      "INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name) VALUES ($1, 'catalog', 'a/b:c', 'C') RETURNING id", [setId]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await recordSetItemChange(client, { groupId: setId, itemId: item.rows[0].id, event: "item_added", by: user.id });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    assert.deepEqual(await readActivity(pool, user.id), []);
  });
});

test("entries written in one transaction (a Set made with its skills) read in the order they happened", async () => {
  await withMigratedSchema(async (pool) => {
    const user = await createUser(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await recordActivity(client, user.id, { event: "set_created", setName: "Batch" });
      for (const skillName of ["one", "two", "three", "four", "five"]) {
        await recordActivity(client, user.id, { event: "set_skill_added", setName: "Batch", skillName });
      }
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    assert.deepEqual(lines(await readActivity(pool, user.id)), ["set_created | Batch | gone",
      ...["one", "two", "three", "four", "five"].map((skill) => `set_skill_added | ${skill} | Batch | gone`)]);
  });
});
