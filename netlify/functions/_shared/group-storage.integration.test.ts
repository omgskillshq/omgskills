import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg, { type Pool, type PoolClient } from "pg";
import { writeSyncInventory } from "./sync-inventory.js";
import { reconcileSyncedGroupReferences } from "./sync-group-reconciliation.js";
import type { SyncSkill } from "./sync-skill.js";
import {
  addGroupItemWithClient,
  deleteGroupItemWithClient,
  reorderGroupItemsWithClient
} from "./group-items.js";
import {
  readDeviceGroupManifest,
  readDeviceGroupManifestByRoute,
  readMemberGroupManifest,
  readPublicGroupManifestByRoute
} from "./group-manifest-adapters.js";
import {
  appendSkillRelease,
  createSkillSource,
  GroupStorageError,
  selectGroupItemRelease,
  tombstoneSkillSource
} from "./group-storage.js";
import { listSetsFor } from "./library-mcp-sets.js";
import {
  bindGithubBrokerInstallation,
  PrivateSourceError,
  upsertOwnerPrivateSource
} from "./private-sources.js";
import {
  loadOwnerPrivateReleasePackage,
  PrivateReleaseError,
  registerOwnerPrivateRelease
} from "./private-releases.js";
import {
  PrivateReleaseAccessError,
  recordContentFetch,
  requirePrivateReleaseAccess
} from "./private-release-access.js";

const connectionString = process.env.AUTH_TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("AUTH_TEST_DATABASE_URL is required for group storage integration tests");
}

const migrationsDirectory = fileURLToPath(
  new URL("../../database/migrations", import.meta.url)
);
const sharedStorageMigration = "20260827150000_add_shared_skill_release_storage";

async function migrationFiles() {
  const entries = await readdir(migrationsDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && /^\d{14}_/.test(entry.name))
    .map((entry) => ({
      name: entry.name,
      path: path.join(migrationsDirectory, entry.name, "migration.sql")
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function schemaName() {
  return `group_storage_${randomUUID().replaceAll("-", "")}`;
}

async function createSchema(client: PoolClient, schema: string) {
  await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.query(`SET search_path TO "${schema}", public`);
}

async function applyMigrations(
  client: PoolClient,
  predicate: (name: string) => boolean = () => true
) {
  for (const migration of await migrationFiles()) {
    if (predicate(migration.name)) {
      await client.query(await readFile(migration.path, "utf8"));
    }
  }
}

async function withMigratedSchema(run: (pool: Pool, schema: string) => Promise<void>) {
  const schema = schemaName();
  const admin = new pg.Pool({ connectionString });
  const client = await admin.connect();
  try {
    await createSchema(client, schema);
    await applyMigrations(client);
  } finally {
    client.release();
  }

  const pool = new pg.Pool({
    connectionString,
    options: `-c search_path=${schema},public`
  });
  try {
    await run(pool, schema);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
}

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function createUser(pool: Pool, label: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id, clerk_user_id, email, display_name) VALUES ($1, $2, $3, $4)`,
    [id, `storage-${label}-${id}`, `${id}@example.com`, label]
  );
  return id;
}

async function createGroup(pool: Pool, userId: string, slug: string = randomUUID()) {
  const result = await pool.query<{ id: string }>(
    `
      INSERT INTO skill_groups (owner_user_id, name, slug)
      VALUES ($1, 'Storage group', $2)
      RETURNING id
    `,
    [userId, slug]
  );
  return result.rows[0].id;
}

const sha = {
  commit: "1111111111111111111111111111111111111111",
  tree: "2222222222222222222222222222222222222222",
  skill: "3333333333333333333333333333333333333333"
};

test("legacy synced references repair transactionally without changing snapshots, pins, or access", async () => {
  await withMigratedSchema(async (pool) => {
    const owner = await createUser(pool, "migration-owner");
    const other = await createUser(pool, "migration-other");
    const group = await createGroup(pool, owner);
    const otherGroup = await createGroup(pool, other);
    const legacy: SyncSkill = {
      stableKey: "Codex:/Users/test/.codex/skills/example", skillMdSha: sha.skill,
      identityStatus: "ambiguous", name: "Original title", description: "Original description",
      catalogSkillId: null, githubUrl: null, isLocalOnly: false, source: "Codex",
    };
    await transaction(pool, (client) => writeSyncInventory(client, owner, [legacy]));
    const oldId = (await pool.query("SELECT id FROM synced_skills WHERE user_id = $1", [owner])).rows[0].id;
    await transaction(pool, async (client) => {
      await addGroupItemWithClient(client, group, { kind: "synced", syncedSkillId: oldId, note: "Keep this note" }, {
        kind: "release", source: { kind: "catalog", normalizedRoot: "skills/original", catalogSkillId: "owner/repo:original" },
        coordinates: { commitSha: sha.commit, treeSha: sha.tree, skillMdSha: sha.skill }, createdBy: "test",
      });
      // Even an anomalous cross-owner reference must never be repaired by this owner's sync.
      await addGroupItemWithClient(client, otherGroup, { kind: "synced", syncedSkillId: oldId });
    });
    const before = (await pool.query("SELECT * FROM skill_group_items WHERE group_id = $1", [group])).rows[0];
    const groupBefore = (await pool.query("SELECT * FROM skill_groups WHERE id = $1", [group])).rows[0];
    const replacement: SyncSkill = { ...legacy, stableKey: "location:v1:codex:example", name: "New title",
      description: "New description", identityStatus: "resolved", catalogSkillId: "new/repo:example", isLocalOnly: false };
    // A failed upload rolls back both its inventory and its reference repairs.
    await assert.rejects(transaction(pool, async (client) => {
      await writeSyncInventory(client, owner, [replacement]);
      assert.notEqual((await client.query("SELECT synced_skill_id FROM skill_group_items WHERE id = $1", [before.id])).rows[0].synced_skill_id, oldId);
      throw new Error("rollback fixture");
    }), /rollback fixture/);
    assert.deepEqual((await pool.query("SELECT * FROM skill_group_items WHERE id = $1", [before.id])).rows[0], before);
    await transaction(pool, (client) => writeSyncInventory(client, owner, [replacement, {
      ...replacement, source: "Claude", stableKey: "location:v1:claude:example",
    }]));
    const currentId = (await pool.query("SELECT id FROM synced_skills WHERE user_id = $1 AND stable_key = $2", [owner, replacement.stableKey])).rows[0].id;
    const after = (await pool.query("SELECT * FROM skill_group_items WHERE id = $1", [before.id])).rows[0];
    assert.deepEqual(after, { ...before, synced_skill_id: currentId });
    const groupAfter = (await pool.query("SELECT * FROM skill_groups WHERE id = $1", [group])).rows[0];
    assert.deepEqual(groupAfter, { ...groupBefore, revision: groupBefore.revision + 1, updated_at: groupAfter.updated_at });
    assert.equal((await pool.query("SELECT synced_skill_id FROM skill_group_items WHERE group_id = $1", [otherGroup])).rows[0].synced_skill_id, oldId);
    await transaction(pool, (client) => writeSyncInventory(client, owner, [replacement]));
    assert.equal((await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [group])).rows[0].revision, groupAfter.revision);

    // Reproduce an already-stale reference to verify a genuinely read-only dry run.
    await pool.query("UPDATE skill_group_items SET synced_skill_id = $1 WHERE id = $2", [oldId, before.id]);
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN READ ONLY");
      const repairs = await reconcileSyncedGroupReferences(reader, owner, { dryRun: true, groupId: group });
      assert.deepEqual(repairs, [{ id: before.id, groupId: group, syncedSkillId: oldId, replacementId: currentId }]);
      await reader.query("ROLLBACK");
    } finally { reader.release(); }
    assert.equal((await pool.query("SELECT synced_skill_id FROM skill_group_items WHERE id = $1", [before.id])).rows[0].synced_skill_id, oldId);
    await transaction(pool, (client) => addGroupItemWithClient(client, group, { kind: "synced", syncedSkillId: currentId }));
    assert.deepEqual(await transaction(pool, (client) => reconcileSyncedGroupReferences(client, owner)), []);
  });
});

test("Sets switch to updating automatically, with a history line; Favorites and frozen Sets stay as they are", async () => {
  const automatic = "20261201130000_sets_update_automatically";
  const schema = schemaName();
  const pool = new pg.Pool({ connectionString });
  const client = await pool.connect();
  try {
    await createSchema(client, schema);
    await applyMigrations(client, (name) => name < automatic);
    const userId = randomUUID();
    await client.query("INSERT INTO users (id, clerk_user_id, email) VALUES ($1, $2, $3)", [userId, `auto-${userId}`, `${userId}@example.com`]);
    const make = async (slug: string, policy: string | null, favorites = false) => (await client.query<{ id: string }>(
      `INSERT INTO skill_groups (owner_user_id, name, slug, is_favorites, update_policy)
       VALUES ($1, $2, $2, $3, COALESCE($4, 'review')) RETURNING id`, [userId, slug, favorites, policy],
    )).rows[0].id;
    const review = await make("review", null);
    const frozen = await make("frozen", "frozen");
    const auto = await make("auto", "auto");
    const favorites = await make("favorites", null, true);
    // An owner who chose "review" themselves keeps it.
    const chosen = await make("chosen", null);
    await client.query("INSERT INTO skill_group_history (group_id, event, update_policy, actor_user_id) VALUES ($1, 'policy_changed', 'review', $2)", [chosen, userId]);

    await applyMigrations(client, (name) => name === automatic);
    const policies = Object.fromEntries((await client.query<{ id: string; update_policy: string }>(
      "SELECT id, update_policy FROM skill_groups")).rows.map((row) => [row.id, row.update_policy]));
    assert.deepEqual([policies[review], policies[frozen], policies[auto], policies[favorites], policies[chosen]],
      ["auto", "frozen", "auto", "review", "review"]);
    // Only the switched Set gets a line, with no person (omgskills did it).
    const history = await client.query("SELECT group_id, event, update_policy, actor_user_id FROM skill_group_history WHERE actor_user_id IS NULL");
    assert.deepEqual(history.rows, [{ group_id: review, event: "policy_changed", update_policy: "auto", actor_user_id: null }]);
  } finally {
    await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    client.release();
    await pool.end();
  }
});

test("shared storage migration preserves production-shaped legacy groups", async () => {
  const schema = schemaName();
  const pool = new pg.Pool({ connectionString });
  const client = await pool.connect();
  try {
    await createSchema(client, schema);
    await applyMigrations(client, (name) => name < sharedStorageMigration);
    const userId = randomUUID();
    const groupId = randomUUID();
    const itemId = randomUUID();
    await client.query(
      `INSERT INTO users (id, clerk_user_id, email) VALUES ($1, $2, $3)`,
      [userId, `legacy-${userId}`, `${userId}@example.com`]
    );
    await client.query(
      `INSERT INTO skill_groups (id, owner_user_id, name, slug) VALUES ($1, $2, 'Legacy', 'legacy')`,
      [groupId, userId]
    );
    await client.query(
      `
        INSERT INTO skill_group_items (id, group_id, kind, catalog_skill_id, position)
        VALUES ($1, $2, 'catalog', 'owner/repo:legacy', 0)
      `,
      [itemId, groupId]
    );

    await applyMigrations(client, (name) => name === sharedStorageMigration);
    const group = await client.query<{ revision: number }>(
      "SELECT revision FROM skill_groups WHERE id = $1",
      [groupId]
    );
    const item = await client.query<{
      catalog_skill_id: string;
      source_id: string | null;
      release_id: string | null;
      metadata_only_reason: string | null;
    }>(
      `
        SELECT catalog_skill_id, source_id, release_id, metadata_only_reason
        FROM skill_group_items
        WHERE id = $1
      `,
      [itemId]
    );

    assert.equal(group.rows[0].revision, 1);
    assert.deepEqual(item.rows[0], {
      catalog_skill_id: "owner/repo:legacy",
      source_id: null,
      release_id: null,
      metadata_only_reason: null
    });
  } finally {
    await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    client.release();
    await pool.end();
  }
});

test("sources preserve repository identity and releases are append-only", async () => {
  await withMigratedSchema(async (pool) => {
    const userId = await createUser(pool, "owner");
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: userId,
      installationId: "123456789",
      accountId: "7001",
      accountLogin: "owner",
      accountType: "User"
    });
    const client = await pool.connect();
    try {
      const catalogSourceId = await createSkillSource(client, {
        kind: "catalog",
        normalizedRoot: "skills/review",
        catalogSkillId: "owner/repo:review"
      });
      const repositoryId = "900719925474099312345";
      const publicSourceId = await createSkillSource(client, {
        kind: "public_github",
        normalizedRoot: "skills/public",
        repositoryId,
        repositorySlug: "owner/repo"
      });
      await createSkillSource(client, {
        kind: "private_github",
        normalizedRoot: "skills/private",
        repositoryId: "987654321",
        repositorySlug: "owner/private-skills",
        ownerUserId: userId,
        brokerInstallationId: "123456789"
      });
      const storedRepo = await client.query<{ repository_id: string }>(
        "SELECT repository_id FROM skill_sources WHERE id = $1",
        [publicSourceId]
      );
      assert.equal(storedRepo.rows[0].repository_id, repositoryId);

      await assert.rejects(
        client.query(
          `INSERT INTO skill_sources (kind, normalized_root) VALUES ('catalog', 'skills/invalid')`
        ),
        (error: any) => error.code === "23514"
      );
      await assert.rejects(
        client.query(
          `
            INSERT INTO skill_sources (kind, normalized_root, catalog_skill_id)
            VALUES ('catalog', 'skills\\invalid', 'owner/repo:backslash')
          `
        ),
        (error: any) => error.code === "23514"
      );

      const releaseId = await appendSkillRelease(client, {
        sourceId: catalogSourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:review"
      });
      const duplicateId = await appendSkillRelease(client, {
        sourceId: catalogSourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:review"
      });
      assert.equal(duplicateId, releaseId);
      await assert.rejects(
        client.query("UPDATE skill_releases SET created_by = 'changed' WHERE id = $1", [releaseId]),
        (error: any) => error.code === "55000"
      );
      await assert.rejects(
        client.query("DELETE FROM skill_releases WHERE id = $1", [releaseId]),
        (error: any) => error.code === "55000"
      );
      await assert.rejects(
        client.query("DELETE FROM skill_sources WHERE id = $1", [publicSourceId]),
        (error: any) => error.code === "55000"
      );
      await assert.rejects(
        client.query(
          `
            INSERT INTO skill_group_items (group_id, kind, source_id)
            VALUES ($1, 'catalog', $2)
          `,
          [await createGroup(pool, userId), catalogSourceId]
        ),
        (error: any) => error.code === "23514"
      );
    } finally {
      client.release();
    }
  });
});

test("owner release registration is idempotent and opaque release loading stays owner-scoped", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerUserId = await createUser(pool, "release-owner");
    const otherUserId = await createUser(pool, "release-other");
    await bindGithubBrokerInstallation(pool, {
      ownerUserId,
      installationId: "123456789",
      accountId: "7001",
      accountLogin: "owner",
      accountType: "User"
    });
    const source = await upsertOwnerPrivateSource(pool, {
      ownerUserId,
      installationId: "123456789",
      repositoryId: "987654321",
      repositorySlug: "owner/private-skills",
      normalizedRoot: "skills/example"
    });
    const skillPackage = {
      coordinates: {
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill
      },
      entries: []
    };
    let pinnedCoordinates: unknown;
    const broker = {
      async listRepositories() {
        return [{
          id: "987654321",
          fullName: "renamed/private-skills",
          name: "private-skills",
          isPrivate: true,
          defaultBranch: "main"
        }];
      },
      async fetchCurrentSkillPackage() { return skillPackage; },
      async fetchPinnedSkillPackage(
        _installationId: string,
        _repository: unknown,
        _root: string,
        expected: unknown
      ) {
        pinnedCoordinates = expected;
        return skillPackage;
      }
    };

    const first = await registerOwnerPrivateRelease(pool, broker, {
      ownerUserId,
      sourceId: source.id
    });
    const duplicate = await registerOwnerPrivateRelease(pool, broker, {
      ownerUserId,
      sourceId: source.id
    });
    assert.equal(duplicate.id, first.id);
    assert.equal(
      Number((await pool.query(
        "SELECT count(*) FROM skill_releases WHERE source_id = $1",
        [source.id]
      )).rows[0].count),
      1
    );
    assert.deepEqual(
      (await pool.query("SELECT release_id, tree_sha FROM scan_jobs")).rows,
      [{ release_id: first.id, tree_sha: sha.tree }],
      "a private version is queued for scanning once"
    );

    const loaded = await loadOwnerPrivateReleasePackage(pool, broker, {
      ownerUserId,
      releaseId: first.id
    });
    assert.equal(loaded.release.sourceId, source.id);
    assert.deepEqual(pinnedCoordinates, skillPackage.coordinates);

    await assert.rejects(
      loadOwnerPrivateReleasePackage(pool, broker, {
        ownerUserId: otherUserId,
        releaseId: first.id
      }),
      (error: unknown) => error instanceof PrivateReleaseError
        && error.code === "release_unavailable"
    );
  });
});

test("group and item deletion preserve reusable sources and immutable releases", async () => {
  await withMigratedSchema(async (pool) => {
    const userId = await createUser(pool, "deletion");
    const groupId = await createGroup(pool, userId);
    const client = await pool.connect();
    let sourceId: string;
    let releaseId: string;
    try {
      sourceId = await createSkillSource(client, {
        kind: "catalog",
        normalizedRoot: "skills/delete-test",
        catalogSkillId: "owner/repo:delete-test"
      });
      releaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:delete-test"
      });
    } finally {
      client.release();
    }
    const item = await pool.query<{ id: string }>(
      `
        INSERT INTO skill_group_items (
          group_id, kind, catalog_skill_id, source_id, release_id, position
        ) VALUES ($1, 'catalog', 'owner/repo:delete-test', $2, $3, 0)
        RETURNING id
      `,
      [groupId, sourceId, releaseId]
    );
    await pool.query(
      "INSERT INTO skill_group_allowed_emails (group_id, email) VALUES ($1, 'member@example.com')",
      [groupId]
    );

    await assert.rejects(
      transaction(pool, (transactionClient) => tombstoneSkillSource(transactionClient, sourceId)),
      (error) => error instanceof GroupStorageError && error.code === "source_in_use"
    );
    await transaction(pool, async (transactionClient) => {
      assert.equal(
        await deleteGroupItemWithClient(transactionClient, groupId, item.rows[0].id),
        true
      );
    });
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_releases WHERE id = $1", [releaseId])).rows[0].count),
      1
    );
    assert.equal(
      await transaction(pool, (transactionClient) => tombstoneSkillSource(transactionClient, sourceId)),
      true
    );
    await assert.rejects(
      transaction(pool, (transactionClient) => appendSkillRelease(transactionClient, {
        sourceId,
        commitSha: "4444444444444444444444444444444444444444",
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:delete-test"
      })),
      (error) => error instanceof GroupStorageError && error.code === "source_not_found"
    );

    const secondGroupId = await createGroup(pool, userId);
    const secondClient = await pool.connect();
    let secondSourceId: string;
    let secondReleaseId: string;
    try {
      secondSourceId = await createSkillSource(secondClient, {
        kind: "catalog",
        normalizedRoot: "skills/group-delete",
        catalogSkillId: "owner/repo:group-delete"
      });
      secondReleaseId = await appendSkillRelease(secondClient, {
        sourceId: secondSourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:group-delete"
      });
    } finally {
      secondClient.release();
    }
    await pool.query(
      `
        INSERT INTO skill_group_items (
          group_id, kind, catalog_skill_id, source_id, release_id, position
        ) VALUES ($1, 'catalog', 'owner/repo:group-delete', $2, $3, 0)
      `,
      [secondGroupId, secondSourceId, secondReleaseId]
    );
    await pool.query(
      "INSERT INTO skill_group_allowed_emails (group_id, email) VALUES ($1, 'other@example.com')",
      [secondGroupId]
    );
    await pool.query("DELETE FROM skill_groups WHERE id = $1", [secondGroupId]);

    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_sources WHERE id = $1", [secondSourceId])).rows[0].count),
      1
    );
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_releases WHERE id = $1", [secondReleaseId])).rows[0].count),
      1
    );
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_group_allowed_emails WHERE group_id = $1", [secondGroupId])).rows[0].count),
      0
    );
  });
});

test("publishable group changes increment revisions exactly once", async () => {
  await withMigratedSchema(async (pool) => {
    const userId = await createUser(pool, "revision");
    const groupId = await createGroup(pool, userId);
    const add = (name: string) => transaction(pool, (client) => addGroupItemWithClient(
      client,
      groupId,
      { kind: "catalog", catalogSkillId: `owner/repo:${name}`, name }
    ));
    await Promise.all([add("one"), add("two")]);

    const ordered = await pool.query<{ id: string; position: number }>(
      "SELECT id, position FROM skill_group_items WHERE group_id = $1 ORDER BY position",
      [groupId]
    );
    assert.deepEqual(ordered.rows.map((row) => row.position), [0, 1]);
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      3
    );

    const originalOrder = ordered.rows.map((row) => row.id);
    const unchanged = await transaction(pool, (client) => reorderGroupItemsWithClient(
      client,
      groupId,
      originalOrder
    ));
    assert.equal(unchanged.changed, false);
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      3
    );

    const reversed = [...originalOrder].reverse();
    const changed = await transaction(pool, (client) => reorderGroupItemsWithClient(
      client,
      groupId,
      reversed
    ));
    assert.equal(changed.changed, true);
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      4
    );

    const deleted = await transaction(pool, (client) => deleteGroupItemWithClient(
      client,
      groupId,
      reversed[1]
    ));
    assert.equal(deleted, true);
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      5
    );

    const client = await pool.connect();
    let sourceId: string;
    let releaseId: string;
    try {
      sourceId = await createSkillSource(client, {
        kind: "catalog",
        normalizedRoot: "skills/one",
        catalogSkillId: "owner/repo:release-one"
      });
      releaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "catalog:owner/repo:release-one"
      });
    } finally {
      client.release();
    }
    assert.equal(
      await transaction(pool, (transactionClient) => selectGroupItemRelease(
        transactionClient,
        groupId,
        reversed[0],
        { kind: "release", sourceId, releaseId }
      )),
      true
    );
    assert.equal(
      await transaction(pool, (transactionClient) => selectGroupItemRelease(
        transactionClient,
        groupId,
        reversed[0],
        { kind: "release", sourceId, releaseId }
      )),
      false
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      6
    );

    const otherClient = await pool.connect();
    let otherSourceId: string;
    try {
      otherSourceId = await createSkillSource(otherClient, {
        kind: "catalog",
        normalizedRoot: "skills/other",
        catalogSkillId: "owner/repo:other"
      });
    } finally {
      otherClient.release();
    }
    await assert.rejects(
      transaction(pool, (transactionClient) => selectGroupItemRelease(
        transactionClient,
        groupId,
        reversed[0],
        { kind: "release", sourceId: otherSourceId, releaseId }
      )),
      (error: any) => error.code === "23503"
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      6
    );

    assert.equal(
      await transaction(pool, (transactionClient) => selectGroupItemRelease(
        transactionClient,
        groupId,
        reversed[0],
        { kind: "metadata_only", sourceId, reason: "catalog coordinates unavailable" }
      )),
      true
    );
    assert.equal(
      await transaction(pool, (transactionClient) => selectGroupItemRelease(
        transactionClient,
        groupId,
        reversed[0],
        { kind: "metadata_only", sourceId, reason: "catalog coordinates unavailable" }
      )),
      false
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [groupId])).rows[0].revision,
      7
    );
  });
});

test("adding a materialized public item atomically reuses its source and release", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "public-publication");
    const firstGroupId = await createGroup(pool, ownerId);
    const secondGroupId = await createGroup(pool, ownerId);
    const initialSnapshotGroupId = await createGroup(pool, ownerId);
    const mismatchedGroupId = await createGroup(pool, ownerId);
    const publication = {
      kind: "release" as const,
      source: {
        kind: "catalog" as const,
        normalizedRoot: "skills/example",
        catalogSkillId: "owner/repo:skills/example",
      },
      coordinates: {
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
      },
      createdBy: "catalog:owner/repo:skills/example",
    };

    const first = await transaction(pool, (client) => addGroupItemWithClient(
      client,
      firstGroupId,
      {
        kind: "synced",
        syncedSkillId: null,
        name: "Example",
        description: "Resolved synced skill",
      },
      publication,
    ));
    await transaction(pool, (client) => addGroupItemWithClient(
      client,
      secondGroupId,
      {
        kind: "catalog",
        catalogSkillId: "owner/repo:skills/example",
        name: "Example",
      },
      publication,
    ));
    await transaction(pool, (client) => addGroupItemWithClient(
      client,
      initialSnapshotGroupId,
      {
        kind: "catalog",
        catalogSkillId: "owner/repo:skills/example",
        name: "Initial example",
      },
      publication,
      { incrementRevision: false },
    ));

    const item = await pool.query<{
      source_id: string;
      release_id: string;
      metadata_only_reason: string | null;
    }>(
      "SELECT source_id, release_id, metadata_only_reason FROM skill_group_items WHERE id = $1",
      [first.itemId],
    );
    assert.ok(item.rows[0].source_id);
    assert.ok(item.rows[0].release_id);
    assert.equal(item.rows[0].metadata_only_reason, null);
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_sources WHERE catalog_skill_id = $1", [
        "owner/repo:skills/example",
      ])).rows[0].count),
      1,
    );
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_releases")).rows[0].count),
      1,
    );
    assert.equal((await pool.query("SELECT 1 FROM scan_jobs")).rowCount, 0, "public versions aren't queued yet");
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [firstGroupId])).rows[0].revision,
      2,
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [secondGroupId])).rows[0].revision,
      2,
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [initialSnapshotGroupId])).rows[0].revision,
      1,
    );

    await assert.rejects(
      transaction(pool, (client) => addGroupItemWithClient(
        client,
        mismatchedGroupId,
        {
          kind: "catalog",
          catalogSkillId: "owner/repo:skills/example",
          name: "Moved example",
        },
        {
          ...publication,
          source: { ...publication.source, normalizedRoot: "skills/moved" },
        },
      )),
      (error: unknown) => error instanceof GroupStorageError
        && error.code === "source_mismatch",
    );
    assert.equal(
      Number((await pool.query("SELECT count(*) FROM skill_group_items WHERE group_id = $1", [
        mismatchedGroupId,
      ])).rows[0].count),
      0,
    );
    assert.equal(
      (await pool.query("SELECT revision FROM skill_groups WHERE id = $1", [mismatchedGroupId])).rows[0].revision,
      1,
    );
  });
});

test("authorized adapters read pinned releases from one migrated snapshot", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "manifest-owner");
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: ownerId,
      installationId: "456123",
      accountId: "7002",
      accountLogin: "manifest-owner",
      accountType: "User"
    });
    await pool.query(
      `UPDATE users SET handle = 'manifest-owner', profile_published = true WHERE id = $1`,
      [ownerId]
    );
    const groupId = await createGroup(pool, ownerId, "shared-manifest");
    await pool.query(
      `UPDATE skill_groups SET visibility = 'public', revision = 12 WHERE id = $1`,
      [groupId]
    );

    const client = await pool.connect();
    let sourceId: string;
    let releaseId: string;
    try {
      sourceId = await createSkillSource(client, {
        kind: "private_github",
        normalizedRoot: "skills/private-review",
        repositoryId: "987654321",
        repositorySlug: "secret/private-skills",
        ownerUserId: ownerId,
        brokerInstallationId: "456123"
      });
      releaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: "github:secret/private-skills"
      });
    } finally {
      client.release();
    }
    await pool.query(
      `
        INSERT INTO skill_group_items (
          group_id, kind, github_url, name, description, position, source_id, release_id
        ) VALUES (
          $1, 'github', 'https://github.com/secret/private-skills/tree/main/skills/private-review',
          'Private review', 'Private review workflow.', 0, $2, $3
        )
      `,
      [groupId, sourceId, releaseId]
    );

    const member = await readMemberGroupManifest(
      pool,
      { id: ownerId, email: "owner@example.com" },
      groupId
    );
    assert.equal(member.manifest.group.revision, 12);
    assert.equal(member.manifest.items[0].installability.status, "installable");
    assert.equal(JSON.stringify(member.manifest).includes("secret/private-skills"), false);

    const deviceOwner = await readDeviceGroupManifestByRoute(
      pool,
      { id: ownerId, email: `${ownerId}@example.com` },
      "MANIFEST-OWNER",
      "shared-manifest"
    );
    assert.deepEqual(deviceOwner.manifest, member.manifest);

    const devicePublic = await readDeviceGroupManifestByRoute(
      pool,
      { id: randomUUID(), email: "reader@example.com" },
      "manifest-owner",
      "shared-manifest"
    );
    assert.deepEqual(devicePublic.manifest.items[0].installability, {
      status: "metadata_only",
      reason: "source_unavailable"
    });
    assert.equal(JSON.stringify(devicePublic).includes("secret/private-skills"), false);

    const publicView = await readPublicGroupManifestByRoute(
      pool,
      "manifest-owner",
      "shared-manifest"
    );
    assert.deepEqual(publicView.manifest.items[0].installability, {
      status: "metadata_only",
      reason: "source_unavailable"
    });
    assert.equal(JSON.stringify(publicView).includes("secret/private-skills"), false);
  });
});

test("private release access follows live restricted-group ACLs and records metadata-only audit", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "access-owner");
    const recipientId = await createUser(pool, "access-recipient");
    const outsiderId = await createUser(pool, "access-outsider");
    const recipientEmail = `${recipientId}@example.com`;
    const outsiderEmail = `${outsiderId}@example.com`;
    await pool.query(
      "UPDATE users SET handle = 'access-owner' WHERE id = $1",
      [ownerId]
    );
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: ownerId,
      installationId: "888001",
      accountId: "9101",
      accountLogin: "access-owner",
      accountType: "User"
    });
    const groupId = await createGroup(pool, ownerId, "private-access");
    await pool.query("UPDATE skill_groups SET visibility = 'restricted' WHERE id = $1", [groupId]);
    await pool.query(
      "INSERT INTO skill_group_allowed_emails (group_id, email) VALUES ($1, $2)",
      [groupId, recipientEmail]
    );

    const client = await pool.connect();
    let sourceId: string;
    let releaseId: string;
    try {
      sourceId = await createSkillSource(client, {
        kind: "private_github",
        normalizedRoot: "skills/private-access",
        repositoryId: "991001",
        repositorySlug: "access-owner/private-skills",
        ownerUserId: ownerId,
        brokerInstallationId: "888001"
      });
      releaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: ownerId
      });
    } finally {
      client.release();
    }
    const item = await pool.query<{ id: string }>(
      `
        INSERT INTO skill_group_items (
          group_id, kind, github_url, name, description, position, source_id, release_id
        ) VALUES (
          $1, 'github', 'https://github.com/access-owner/private-skills/tree/main/skills/private-access',
          'Private access', 'Private access fixture.', 0, $2, $3
        )
        RETURNING id
      `,
      [groupId, sourceId, releaseId]
    );
    const itemId = item.rows[0].id;

    const ownerManifest = await readDeviceGroupManifestByRoute(
      pool,
      { id: ownerId, email: `${ownerId}@example.com` },
      "access-owner",
      "private-access"
    );
    assert.equal(ownerManifest.manifest.items[0].installability.status, "installable");

    const recipientManifest = await readDeviceGroupManifestByRoute(
      pool,
      { id: recipientId, email: recipientEmail },
      "access-owner",
      "private-access"
    );
    assert.equal(recipientManifest.manifest.items[0].installability.status, "installable");

    await assert.rejects(
      readDeviceGroupManifestByRoute(
        pool,
        { id: outsiderId, email: outsiderEmail },
        "access-owner",
        "private-access"
      ),
      (error: unknown) => error instanceof Response && error.status === 404
    );

    const ownerGrant = await requirePrivateReleaseAccess(
      pool,
      { userId: ownerId, email: `${ownerId}@example.com` },
      releaseId
    );
    assert.equal(ownerGrant.accessRole, "owner");

    const recipientGrant = await requirePrivateReleaseAccess(
      pool,
      { userId: recipientId, email: recipientEmail },
      releaseId
    );
    assert.equal(recipientGrant.accessRole, "invited");
    assert.equal(recipientGrant.groupId, groupId);
    assert.equal(recipientGrant.skillItemId, itemId);

    await assert.rejects(
      requirePrivateReleaseAccess(
        pool,
        { userId: outsiderId, email: outsiderEmail },
        releaseId
      ),
      (error: unknown) => error instanceof PrivateReleaseAccessError
    );

    await recordContentFetch(pool, recipientGrant);
    const audit = await pool.query(
      `
        SELECT
          event_name, group_id, skill_item_id, actor_user_id, source_id, release_id,
          device_id, created_at
        FROM analytics_events
        WHERE event_name = 'content_fetch'
      `
    );
    assert.equal(audit.rowCount, 1);
    assert.deepEqual(
      {
        eventName: audit.rows[0].event_name,
        groupId: audit.rows[0].group_id,
        skillItemId: audit.rows[0].skill_item_id,
        actorUserId: audit.rows[0].actor_user_id,
        sourceId: audit.rows[0].source_id,
        releaseId: audit.rows[0].release_id,
        deviceId: audit.rows[0].device_id,
        hasTime: audit.rows[0].created_at instanceof Date
      },
      {
        eventName: "content_fetch",
        groupId,
        skillItemId: itemId,
        actorUserId: recipientId,
        sourceId,
        releaseId,
        deviceId: null,
        hasTime: true
      }
    );
    // A content fetch names both its source and release, or neither (once that content is deleted); never one.
    await assert.rejects(
      pool.query("INSERT INTO analytics_events (event_name, source_id) VALUES ('content_fetch', $1)", [sourceId]),
      (error: any) => error.code === "23514"
    );

    await pool.query(
      "DELETE FROM skill_group_allowed_emails WHERE group_id = $1 AND email = $2",
      [groupId, recipientEmail]
    );
    await assert.rejects(
      requirePrivateReleaseAccess(pool, { userId: recipientId, email: recipientEmail }, releaseId),
      (error: unknown) => error instanceof PrivateReleaseAccessError
    );
    await assert.rejects(
      readDeviceGroupManifestByRoute(
        pool,
        { id: recipientId, email: recipientEmail },
        "access-owner",
        "private-access"
      ),
      (error: unknown) => error instanceof Response && error.status === 404
    );

    await pool.query(
      "INSERT INTO skill_group_allowed_emails (group_id, email) VALUES ($1, $2)",
      [groupId, recipientEmail]
    );
    await pool.query("UPDATE skill_groups SET disabled_at = now() WHERE id = $1", [groupId]);
    await assert.rejects(
      requirePrivateReleaseAccess(pool, { userId: recipientId, email: recipientEmail }, releaseId),
      (error: unknown) => error instanceof PrivateReleaseAccessError
    );
    await assert.rejects(
      readDeviceGroupManifestByRoute(
        pool,
        { id: recipientId, email: recipientEmail },
        "access-owner",
        "private-access"
      ),
      (error: unknown) => error instanceof Response && error.status === 404
    );
    await pool.query("UPDATE skill_groups SET disabled_at = NULL, visibility = 'public' WHERE id = $1", [groupId]);
    await assert.rejects(
      requirePrivateReleaseAccess(pool, { userId: recipientId, email: recipientEmail }, releaseId),
      (error: unknown) => error instanceof PrivateReleaseAccessError
    );
    await pool.query("UPDATE skill_groups SET visibility = 'restricted' WHERE id = $1", [groupId]);
    assert.equal(
      (await requirePrivateReleaseAccess(
        pool,
        { userId: recipientId, email: recipientEmail },
        releaseId
      )).accessRole,
      "invited"
    );

    await pool.query("DELETE FROM users WHERE id = $1", [recipientId]);
    assert.equal(
      (await pool.query(
        "SELECT actor_user_id FROM analytics_events WHERE event_name = 'content_fetch'"
      )).rows[0].actor_user_id,
      null
    );
  });
});

test("private release access rejects unlinked releases and cross-owner group substitution", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "substitution-owner");
    const otherOwnerId = await createUser(pool, "substitution-other-owner");
    const recipientId = await createUser(pool, "substitution-recipient");
    const recipientEmail = `${recipientId}@example.com`;
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: ownerId,
      installationId: "888002",
      accountId: "9102",
      accountLogin: "substitution-owner",
      accountType: "User"
    });
    const otherGroupId = await createGroup(pool, otherOwnerId, "cross-owner");
    await pool.query("UPDATE skill_groups SET visibility = 'restricted' WHERE id = $1", [otherGroupId]);
    await pool.query(
      "INSERT INTO skill_group_allowed_emails (group_id, email) VALUES ($1, $2)",
      [otherGroupId, recipientEmail]
    );

    const client = await pool.connect();
    let sourceId: string;
    let linkedReleaseId: string;
    let unlinkedReleaseId: string;
    try {
      sourceId = await createSkillSource(client, {
        kind: "private_github",
        normalizedRoot: "skills/substitution",
        repositoryId: "991002",
        repositorySlug: "substitution-owner/private-skills",
        ownerUserId: ownerId,
        brokerInstallationId: "888002"
      });
      linkedReleaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: sha.commit,
        treeSha: sha.tree,
        skillMdSha: sha.skill,
        createdBy: ownerId
      });
      unlinkedReleaseId = await appendSkillRelease(client, {
        sourceId,
        commitSha: "4".repeat(40),
        treeSha: "5".repeat(40),
        skillMdSha: "6".repeat(40),
        createdBy: ownerId
      });
    } finally {
      client.release();
    }
    await pool.query(
      `
        INSERT INTO skill_group_items (
          group_id, kind, github_url, name, description, position, source_id, release_id
        ) VALUES (
          $1, 'github', 'https://github.com/substitution-owner/private-skills/tree/main/skills/substitution',
          'Substitution', 'Cross-owner fixture.', 0, $2, $3
        )
      `,
      [otherGroupId, sourceId, linkedReleaseId]
    );

    for (const releaseId of [linkedReleaseId, unlinkedReleaseId]) {
      await assert.rejects(
        requirePrivateReleaseAccess(
          pool,
          { userId: recipientId, email: recipientEmail },
          releaseId
        ),
        (error: unknown) => error instanceof PrivateReleaseAccessError
      );
    }
    assert.equal(
      (await requirePrivateReleaseAccess(
        pool,
        { userId: ownerId, email: `${ownerId}@example.com` },
        unlinkedReleaseId
      )).accessRole,
      "owner"
    );
  });
});

test("private source bindings enforce owner identity and preserve repository identity", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "private-owner");
    const otherOwnerId = await createUser(pool, "other-owner");
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: ownerId,
      installationId: "555001",
      accountId: "8001",
      accountLogin: "private-owner",
      accountType: "User"
    });
    await assert.rejects(
      pool.query(
        `
          INSERT INTO skill_sources (
            kind, normalized_root, repository_id, repository_slug, owner_user_id,
            broker_installation_id
          ) VALUES ('private_github', 'skills/../other', '99000', 'private-owner/skills', $1, '555001')
        `,
        [ownerId]
      ),
      (error: any) => error.code === "23514"
    );
    await assert.rejects(
      bindGithubBrokerInstallation(pool, {
        ownerUserId: otherOwnerId,
        installationId: "555001",
        accountId: "8001",
        accountLogin: "private-owner",
        accountType: "User"
      }),
      (error: unknown) => error instanceof PrivateSourceError
        && error.code === "installation_conflict"
    );
    await bindGithubBrokerInstallation(pool, {
      ownerUserId: otherOwnerId,
      installationId: "555002",
      accountId: "8002",
      accountLogin: "other-owner",
      accountType: "User"
    });
    await assert.rejects(
      pool.query(
        `
          INSERT INTO skill_sources (
            kind, normalized_root, repository_id, repository_slug, owner_user_id,
            broker_installation_id
          ) VALUES ('private_github', 'skills/wrong-owner', '99003', 'other-owner/skills', $1, '555002')
        `,
        [ownerId]
      ),
      (error: any) => error.code === "23503"
    );

    const source = await upsertOwnerPrivateSource(pool, {
      ownerUserId: ownerId,
      installationId: "555001",
      repositoryId: "99001",
      repositorySlug: "private-owner/skills",
      normalizedRoot: "skills/example"
    });
    const renamed = await upsertOwnerPrivateSource(pool, {
      ownerUserId: ownerId,
      installationId: "555001",
      repositoryId: "99001",
      repositorySlug: "private-owner/renamed-skills",
      normalizedRoot: "skills/example"
    });
    assert.equal(renamed.id, source.id);
    assert.equal(renamed.repositorySlug, "private-owner/renamed-skills");

    await assert.rejects(
      pool.query(
        `
          INSERT INTO skill_sources (
            kind, normalized_root, repository_id, repository_slug, owner_user_id,
            broker_installation_id
          ) VALUES ('private_github', 'skills/missing', '99002', 'other/repo', $1, '999999')
        `,
        [ownerId]
      ),
      (error: any) => error.code === "23503"
    );
  });
});

test("a library skill's current release shows as an update for the owner only, and Update in Set moves to it", async () => {
  const { readPortalGroupItems } = await import("./portal-group-item.js");
  const { updateLibraryGroupItemWithClient } = await import("./set-library-updates.js");
  const { readLibraryItemUpdate } = await import("./set-item-update.js");
  const { portalGroups } = await import("../portal-groups.mjs");
  await withMigratedSchema(async (pool) => {
    const owner = await createUser(pool, "library-owner");
    const groupId = await createGroup(pool, owner);
    // The owner reviews this Set's updates ("Ask me first"); Favorites are made that way too.
    await pool.query("UPDATE skill_groups SET update_policy = 'review' WHERE id = $1", [groupId]);
    const favorites = (await pool.query<{ id: string }>(
      `INSERT INTO skill_groups (owner_user_id, name, slug, is_favorites, update_policy) VALUES ($1, 'Favorites', 'favorites', true, 'review') RETURNING id`,
      [owner]
    )).rows[0].id;
    const source = (await pool.query<{ id: string }>(
      `INSERT INTO skill_sources (kind, normalized_root, catalog_skill_id) VALUES ('catalog', 'skills/notes', 'a/notes') RETURNING id`
    )).rows[0].id;
    // Every library release comes from the library's current version, so appending one makes it current.
    const release = (tree: string, commit: string) => transaction(pool, (client) => appendSkillRelease(client, {
      sourceId: source, commitSha: commit, treeSha: tree, skillMdSha: sha.skill, createdBy: "catalog:a/notes",
    }));
    const pinned = await release(sha.tree, sha.commit);
    const addItem = async (group: string, kind: "catalog" | "synced") => (await pool.query<{ id: string }>(
      `INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name, source_id, release_id, position)
       VALUES ($1, $2, $3, 'notes', $4, $5, $6) RETURNING id`,
      [group, kind, kind === "catalog" ? "a/notes" : null, source, pinned, kind === "catalog" ? 0 : 1]
    )).rows[0].id;
    const item = await addItem(groupId, "catalog");
    // A library skill added from a Mac holds the library's release too.
    const fromMac = await addItem(groupId, "synced");
    await addItem(favorites, "catalog");
    const flags = async (group: string, role: "owner" | "invited") =>
      (await readPortalGroupItems(pool, group, role)).map((row) => (row as { updateAvailable?: boolean }).updateAvailable ?? false);
    const counts = async () => {
      const response = await portalGroups(new Request("https://example.test/api/portal/groups"), {} as never, {
        getPgPool: () => pool,
        requirePortalUser: async () => ({ id: owner, email: "owner@example.com" }) as never,
        findOwnedGroupIds: async () => [groupId, favorites],
        requireGroupAccess: async () => ({}) as never,
      } as never);
      const body = (await response.json()) as { groups: { id: string; updateCount: number }[] };
      return [groupId, favorites].map((id) => body.groups.find((group) => group.id === id)!.updateCount);
    };
    assert.deepEqual(await flags(groupId, "owner"), [false, false]);
    assert.deepEqual(await counts(), [0, 0]);

    // A new commit with the same folder isn't an update.
    await release(sha.tree, "4444444444444444444444444444444444444444");
    assert.deepEqual(await flags(groupId, "owner"), [false, false]);

    const newer = await release("7777777777777777777777777777777777777777", "8888888888888888888888888888888888888888");
    assert.deepEqual(await flags(groupId, "owner"), [true, true]);
    assert.deepEqual(await flags(groupId, "invited"), [false, false]);
    assert.deepEqual(await flags(favorites, "owner"), [false], "Favorites aren't reviewed");
    assert.deepEqual(await counts(), [2, 0]);
    const library = {
      repoSlug: async () => "a/notes",
      tree: async (_slug: string, tree: string) => [{ path: "SKILL.md", blobSha: tree === sha.tree ? "a".repeat(40) : "b".repeat(40) }],
      blob: async (_slug: string, blob: string) => new TextEncoder().encode(blob.startsWith("a") ? "old" : "new"),
    };
    const review = await readLibraryItemUpdate(pool, library, { groupId, itemId: fromMac });
    assert.equal(review?.newest.releaseId, newer);
    assert.equal(review?.name, "notes");

    // The library went back to the Set's version: nothing to update any more.
    await release(sha.tree, sha.commit);
    assert.deepEqual(await flags(groupId, "owner"), [false, false]);
    assert.equal(await readLibraryItemUpdate(pool, library, { groupId, itemId: item }), null);

    await release("7777777777777777777777777777777777777777", "8888888888888888888888888888888888888888");
    const updated = await transaction(pool, (client) => updateLibraryGroupItemWithClient(client, groupId, item, { reviewedReleaseId: newer, approvedBy: null }));
    assert.deepEqual(updated, { itemId: item, releaseId: newer, updated: true });
    assert.deepEqual(await flags(groupId, "owner"), [false, true]);
    assert.deepEqual(await counts(), [1, 0]);
    const revision = await pool.query<{ revision: number }>("SELECT revision FROM skill_groups WHERE id = $1", [groupId]);
    assert.equal(revision.rows[0].revision, 2);
  });
});

test("a Set's updates setting: auto moves library skills and clean saved versions, flagged ones wait, frozen offers nothing", async () => {
  const { readPortalGroupItems } = await import("./portal-group-item.js");
  const { applyAutoUpdates, assertSetTakesUpdates } = await import("./set-update-policy.js");
  const { portalGroups } = await import("../portal-groups.mjs");
  await withMigratedSchema(async (pool) => {
    const owner = await createUser(pool, "policy-owner");
    const groupId = await createGroup(pool, owner);
    const tree = (digit: string) => digit.repeat(40);
    // A library skill, pinned to an older version than the library's.
    const library = (await pool.query<{ id: string }>(
      `INSERT INTO skill_sources (kind, normalized_root, catalog_skill_id) VALUES ('catalog', 'skills/notes', 'a/notes') RETURNING id`
    )).rows[0].id;
    const libraryRelease = (treeSha: string) => transaction(pool, (client) => appendSkillRelease(client, {
      sourceId: library, commitSha: treeSha, treeSha, skillMdSha: sha.skill, createdBy: "catalog:a/notes",
    }));
    const libraryPinned = await libraryRelease(tree("4"));
    const libraryNewer = await libraryRelease(tree("5"));
    // The owner's saved skill, pinned to its first version; a second one is saved.
    const saved = (await pool.query<{ id: string }>(
      `INSERT INTO skill_sources (kind, normalized_root, owner_user_id) VALUES ('cloud', 'draft', $1) RETURNING id`, [owner]
    )).rows[0].id;
    const savedRelease = async (treeSha: string) => {
      const id = await transaction(pool, (client) => appendSkillRelease(client, {
        sourceId: saved, commitSha: treeSha, treeSha, skillMdSha: sha.skill, createdBy: owner,
      }));
      await pool.query("INSERT INTO cloud_releases (release_id, source_id, file_count, total_bytes) VALUES ($1, $2, 1, 10)", [id, saved]);
      await pool.query(
        `INSERT INTO cloud_saved_skills (source_id, user_id, skill_key, current_release_id) VALUES ($1, $2, 'draft', $3)
         ON CONFLICT (source_id) DO UPDATE SET current_release_id = EXCLUDED.current_release_id`,
        [saved, owner, id]
      );
      return id;
    };
    const savedPinned = await savedRelease(tree("6"));
    await pool.query(
      `INSERT INTO skill_group_items (group_id, kind, catalog_skill_id, name, source_id, release_id, position)
       VALUES ($1, 'catalog', 'a/notes', 'notes', $2, $3, 0), ($1, 'synced', NULL, 'draft', $4, $5, 1)`,
      [groupId, library, libraryPinned, saved, savedPinned]
    );
    const savedNewer = await savedRelease(tree("7"));
    const scanned = (treeSha: string, severity: string | null) => pool.query(
      `INSERT INTO skill_scans (tree_sha, scanner, scanner_version, status, findings, started_at) VALUES ($1, 'omg-rules', '1', 'complete', $2, now())`,
      [treeSha, JSON.stringify(severity ? [{ rule: "r", label: "l", severity, path: "SKILL.md", line: 1 }] : [])]
    );
    const flags = async () =>
      (await readPortalGroupItems(pool, groupId, "owner")).map((row) => (row as { updateAvailable?: boolean }).updateAvailable ?? false);
    const count = async () => {
      const response = await portalGroups(new Request("https://example.test/api/portal/groups"), {} as never, {
        getPgPool: () => pool,
        requirePortalUser: async () => ({ id: owner, email: "owner@example.com" }) as never,
        findOwnedGroupIds: async () => [groupId],
        requireGroupAccess: async () => ({}) as never,
      } as never);
      const body = (await response.json()) as { groups: { updateCount: number; updatePolicy: string }[] };
      return [body.groups[0].updatePolicy, body.groups[0].updateCount];
    };
    const pinned = async () => (await pool.query<{ release_id: string }>(
      "SELECT release_id FROM skill_group_items WHERE group_id = $1 ORDER BY position", [groupId]
    )).rows.map((row) => row.release_id);
    const setPolicy = (policy: string) => pool.query("UPDATE skill_groups SET update_policy = $2 WHERE id = $1", [groupId, policy]);

    // Ask me first: both are offered; nothing moves on its own.
    await setPolicy("review");
    assert.deepEqual(await flags(), [true, true]);
    assert.deepEqual(await count(), ["review", 2]);
    assert.deepEqual(await applyAutoUpdates(pool), { found: 0, updated: 0, skipped: 0, failed: 0 });

    // Frozen: nothing offered, and Update in Set is refused.
    await setPolicy("frozen");
    assert.deepEqual(await flags(), [false, false]);
    assert.deepEqual(await count(), ["frozen", 0]);
    await assert.rejects(assertSetTakesUpdates(pool, groupId), (error: Response) => error.status === 409);
    assert.deepEqual((await applyAutoUpdates(pool)).found, 0);

    // Auto: the library skill moves now; the saved version waits for its scan, hidden meanwhile.
    await setPolicy("auto");
    await assertSetTakesUpdates(pool, groupId);
    assert.deepEqual(await flags(), [false, false]);
    assert.deepEqual(await applyAutoUpdates(pool), { found: 1, updated: 1, skipped: 0, failed: 0 });
    assert.deepEqual(await pinned(), [libraryNewer, savedPinned]);

    // A flagged scan: the owner is asked, and it doesn't move.
    await scanned(tree("7"), "high");
    assert.deepEqual(await flags(), [false, true]);
    assert.deepEqual(await count(), ["auto", 1]);
    assert.equal((await applyAutoUpdates(pool)).found, 0);

    // The next saved version scans clean: it goes in on its own.
    const savedClean = await savedRelease(tree("8"));
    await scanned(tree("8"), "low");
    assert.deepEqual(await flags(), [false, false]);
    assert.deepEqual(await applyAutoUpdates(pool), { found: 1, updated: 1, skipped: 0, failed: 0 });
    assert.deepEqual(await pinned(), [libraryNewer, savedClean]);
    const revision = await pool.query<{ revision: number }>("SELECT revision FROM skill_groups WHERE id = $1", [groupId]);
    assert.equal(revision.rows[0].revision, 3);
    assert.equal(savedNewer.length, 36);
    // Each move is in the Set's history, as put in by auto-update.
    const { readSetHistory } = await import("./set-history.js");
    const history = async () => (await readSetHistory(pool, groupId, owner)).map((entry) => [entry.event, entry.skill ?? entry.policy, entry.by]);
    assert.deepEqual(await history(), [["update_auto", "draft", null], ["update_auto", "notes", null]]);
    const moved = await pool.query("SELECT from_release_id, to_release_id FROM skill_group_history WHERE group_id = $1 ORDER BY created_at, skill_name", [groupId]);
    assert.deepEqual(moved.rows.map((row) => [row.from_release_id, row.to_release_id]).sort(),
      [[libraryPinned, libraryNewer], [savedPinned, savedClean]].sort());

    // A version the scan couldn't fully read isn't scanned again: the owner is asked instead.
    await savedRelease(tree("9"));
    await pool.query(
      `INSERT INTO skill_scans (tree_sha, scanner, scanner_version, status, started_at) VALUES ($1, 'omg-rules', '1', 'partial', now())`,
      [tree("9")]
    );
    assert.deepEqual(await flags(), [false, true]);
    assert.deepEqual(await count(), ["auto", 1]);
    assert.equal((await applyAutoUpdates(pool)).found, 0);

    // Only these three values are allowed.
    await assert.rejects(setPolicy("sometimes"));

    // The owner changing the setting goes in the history, once per real change; a frozen Set refuses an update and
    // leaves no entry.
    const { portalGroupDetail } = await import("../portal-group-detail.mjs");
    const patch = (updatePolicy: string) => portalGroupDetail(new Request(`https://example.test/api/portal/groups/${groupId}`, {
      method: "PATCH", body: JSON.stringify({ updatePolicy }), headers: { "content-type": "application/json" },
    }), {} as never, {
      getPgPool: () => pool,
      requirePortalUser: async () => ({ id: owner, email: "owner@example.com" }) as never,
      requireGroupAccess: async () => ({ id: groupId, accessRole: "owner", isFavorites: false }) as never,
      applyAutoUpdates: async () => ({ found: 0, updated: 0, skipped: 0, failed: 0 }),
    });
    assert.equal((await patch("frozen")).status, 200);
    assert.equal((await patch("frozen")).status, 200);
    const entries = await history();
    assert.deepEqual(entries[0], ["policy_changed", "frozen", "you"]);
    assert.equal(entries.filter((entry) => entry[0] === "policy_changed").length, 1);
    const { updateLibraryGroupItemWithClient } = await import("./set-library-updates.js");
    await libraryRelease(tree("a"));
    const libraryItem = (await pool.query<{ id: string }>(
      "SELECT id FROM skill_group_items WHERE group_id = $1 AND position = 0", [groupId])).rows[0].id;
    await assert.rejects(transaction(pool, async (client) => {
      await updateLibraryGroupItemWithClient(client, groupId, libraryItem, { approvedBy: owner });
      await assertSetTakesUpdates(client, groupId);
    }), (error: Response) => error.status === 409 && error instanceof Response);
    assert.equal((await history()).length, entries.length);
  });
});

test("an agent lists the Sets its person owns or was invited to, and opens only those", async () => {
  await withMigratedSchema(async (pool) => {
    const ownerId = await createUser(pool, "mcp-owner");
    const memberId = await createUser(pool, "mcp-member");
    const outsiderId = await createUser(pool, "mcp-outsider");
    const memberEmail = `${memberId}@example.com`;
    await pool.query("UPDATE users SET handle = 'mcp-owner' WHERE id = $1", [ownerId]);
    const set = async (owner: string, name: string, visibility: string, extra = "") => {
      const id = await createGroup(pool, owner);
      await pool.query(`UPDATE skill_groups SET name = $2, visibility = $3 ${extra} WHERE id = $1`, [id, name, visibility]);
      return id;
    };
    const team = await set(ownerId, "Team", "restricted");
    const builders = await set(ownerId, "Builders", "restricted");
    const secret = await set(ownerId, "Secret", "private");
    const taken = await set(ownerId, "Taken down", "restricted", ", disabled_at = now()");
    const mine = await set(memberId, "Mine", "private");
    for (const [group, contribute] of [[team, false], [builders, true], [secret, false], [taken, false]] as const) {
      await pool.query("INSERT INTO skill_group_allowed_emails (group_id, email, can_contribute) VALUES ($1, $2, $3)",
        [group, memberEmail, contribute]);
    }

    const listed = await listSetsFor(pool, memberId);
    await pool.query("UPDATE users SET display_name = 'Olive Owner' WHERE id = $1", [ownerId]);
    assert.deepEqual(listed.map(row => [row.name, row.role]),
      [["Mine", "owner"], ["Builders", "contributor"], ["Team", "invited"]],
      "Own Sets first; a private or taken-down Set isn't listed even with an invite");
    assert.equal(listed[0].id, mine);
    // Who shared a Set: the owner's name; with no name (an account's name is then its email) the handle they chose;
    // with neither, the email the people invited already see on the Sets page.
    const sharedBy = async () => (await listSetsFor(pool, memberId)).find(row => row.id === team)?.sharedBy;
    assert.equal(await sharedBy(), "Olive Owner");
    for (const noName of ["email", "'  '", "NULL"]) {
      await pool.query(`UPDATE users SET display_name = ${noName} WHERE id = $1`, [ownerId]);
      assert.equal(await sharedBy(), "mcp-owner", `no name (${noName}): the handle`);
    }
    await pool.query("UPDATE users SET display_name = email, handle = NULL WHERE id = $1", [ownerId]);
    assert.equal(await sharedBy(), `${ownerId}@example.com`);
    await pool.query("UPDATE users SET display_name = 'Olive Owner', handle = 'mcp-owner' WHERE id = $1", [ownerId]);
    assert.deepEqual((await listSetsFor(pool, ownerId)).map(row => row.name).sort(),
      ["Builders", "Secret", "Taken down", "Team"], "The owner sees all of theirs");
    assert.deepEqual(await listSetsFor(pool, outsiderId), []);

    const member = { id: memberId, email: memberEmail };
    assert.equal((await readDeviceGroupManifest(pool, member, team)).manifest.group.name, "Team");
    for (const hidden of [secret, taken]) {
      await assert.rejects(readDeviceGroupManifest(pool, member, hidden),
        (error: Response) => error instanceof Response && error.status === 404);
    }
    await assert.rejects(readDeviceGroupManifest(pool, { id: outsiderId, email: `${outsiderId}@example.com` }, team),
      (error: Response) => error instanceof Response && error.status === 404);
  });
});
