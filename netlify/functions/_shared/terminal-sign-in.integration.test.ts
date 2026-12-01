import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import pg, { type Pool } from "pg";
import { codeChallengeForVerifier, hashToken, normalizeUserCode } from "./crypto.js";
import { DeviceAuthError, listUserDevices, MAC_APP_ONLY, requireDeviceActor, requireDeviceToken } from "./device-auth.js";
import { exchangePairingCode, issuePairingCode, MAX_ACTIVE_DEVICES, MAX_PAIRING_CODES_PER_HOUR, PairingError } from "./device-pairing.js";
import { readSyncInventory } from "./sync-inventory-read.js";
import {
  decideTerminalSignIn,
  describeTerminalSignIn,
  pollTerminalSignIn,
  startTerminalSignIn,
  TERMINAL_SCOPES,
  TerminalSignInError
} from "./terminal-sign-in.js";

const connectionString = process.env.AUTH_TEST_DATABASE_URL;
if (!connectionString) throw new Error("AUTH_TEST_DATABASE_URL must name a disposable local test database");
const target = new URL(connectionString);
if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) || !/test/i.test(target.pathname)) {
  throw new Error("Terminal sign-in tests require a loopback test database");
}
const migrationRoot = new URL("../../database/migrations/", import.meta.url);
const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~";
const challenge = codeChallengeForVerifier(verifier);

async function withSchema(run: (pool: Pool) => Promise<void>) {
  const schema = `terminal_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString, max: 1 });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},public`, max: 6 });
  try {
    await admin.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const names = (await readdir(migrationRoot)).filter(name => /^\d{14}_/.test(name)).sort();
    for (const name of names) await pool.query(await readFile(new URL(`${name}/migration.sql`, migrationRoot), "utf8"));
    await run(pool);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await admin.end(); }
  }
}

async function user(pool: Pool) {
  const id = randomUUID();
  await pool.query("INSERT INTO users(id, clerk_user_id, email) VALUES ($1, $2, $3)", [id, `terminal-${id}`, `${id}@example.test`]);
  return id;
}

const notFound = (error: unknown) => error instanceof TerminalSignInError && error.status === 404;

test("a terminal signs in after the person approves its code, and is listed as a terminal", async () => {
  await withSchema(async pool => {
    const owner = await user(pool);
    const started = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: " build-box ", platform: "linux" });
    assert.match(started.userCode, /^[A-Z]{4}-[A-Z]{4}$/);
    const stored = (await pool.query("SELECT * FROM device_login_requests")).rows[0];
    assert.equal(stored.device_code_hash, hashToken(started.deviceCode));
    assert.equal(stored.user_code_hash, hashToken(normalizeUserCode(started.userCode)!));
    assert.equal(stored.device_name, "build-box");

    assert.deepEqual(await pollTerminalSignIn(pool, started.deviceCode), { status: "pending", interval: 5 });
    // Typed in lower case without the dash still finds it.
    const typed = started.userCode.toLowerCase().replace("-", "");
    const described = await describeTerminalSignIn(pool, typed);
    assert.deepEqual({ ...described, expiresAt: undefined }, { deviceName: "build-box", platform: "linux", expiresAt: undefined });

    await decideTerminalSignIn(pool, owner, started.userCode, "approved");
    // Decided once: neither shown again nor decided again.
    await assert.rejects(describeTerminalSignIn(pool, started.userCode), notFound);
    await assert.rejects(decideTerminalSignIn(pool, randomUUID(), started.userCode, "approved"), notFound);

    const approved = await pollTerminalSignIn(pool, started.deviceCode);
    assert.equal(approved.status, "approved");
    if (approved.status !== "approved") return;
    // The pairing code is handed out once.
    assert.deepEqual(await pollTerminalSignIn(pool, started.deviceCode), { status: "expired" });
    // Without the terminal's verifier, the code is useless.
    await assert.rejects(exchangePairingCode(pool, { pairingCode: approved.pairingCode, deviceName: "thief",
      codeVerifier: "x".repeat(43) }), (error: unknown) => error instanceof PairingError && error.status === 401);
    // The device is named as the person approved it, whatever the terminal sends now.
    const exchanged = await exchangePairingCode(pool, { pairingCode: approved.pairingCode, deviceName: "Renamed Mac",
      codeVerifier: verifier });
    assert.equal((await pool.query("SELECT device_name FROM device_tokens")).rows[0].device_name, "build-box");
    assert.deepEqual(exchanged.grantedScopes, [...TERMINAL_SCOPES]);
    assert.deepEqual(exchanged.grantedScopes, ["sync:write", "self:revoke", "content:read"]);

    const actor = await requireDeviceActor(pool, new Request("https://example.test/", {
      headers: { Authorization: `Bearer ${exchanged.credential}` } }), "content:read");
    assert.equal(actor.userId, owner);
    // Reading counts as use for a terminal (a Mac's use is counted when it reports).
    assert.notEqual((await pool.query("SELECT last_used_at FROM device_tokens")).rows[0].last_used_at, null);

    // Seven-plus days without reporting skills: a Mac counts as inactive, a terminal doesn't.
    await pool.query("UPDATE device_tokens SET created_at = now() - interval '9 days', last_used_at = now() - interval '8 days'");
    const devices = await listUserDevices(pool, owner);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].client, "terminal");
    assert.equal(devices[0].platform, "linux");
    assert.equal(devices[0].status, "active");
    await pool.query("UPDATE device_tokens SET client = NULL, platform = NULL");
    assert.equal((await listUserDevices(pool, owner))[0].status, "inactive");
    await pool.query("UPDATE device_tokens SET client = 'terminal', platform = 'linux'");

    // A terminal doesn't report installed skills, so it isn't one of the inventory's devices, and its
    // credential is refused where the Mac app reports them.
    const inventory = await readSyncInventory(pool, owner, 3);
    assert.deepEqual(inventory.devices, []);
    const client = await pool.connect();
    try {
      const presented = new Request("https://example.test/", { headers: { Authorization: `Bearer ${exchanged.credential}` } });
      await requireDeviceToken(presented, client, "sync:write");
      await assert.rejects(requireDeviceToken(presented, client, "sync:write", new Date(), MAC_APP_ONLY), DeviceAuthError);
    } finally {
      client.release();
    }
  });
});

test("a turned-down code stays turned down; unknown, expired and malformed codes don't sign in", async () => {
  await withSchema(async pool => {
    const owner = await user(pool);
    const denied = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "laptop", platform: "windows" });
    await decideTerminalSignIn(pool, owner, denied.userCode, "denied");
    assert.deepEqual(await pollTerminalSignIn(pool, denied.deviceCode), { status: "denied" });
    assert.deepEqual(await pollTerminalSignIn(pool, denied.deviceCode), { status: "denied" });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM sync_tokens")).rows[0].n, 0);

    assert.deepEqual(await pollTerminalSignIn(pool, "login_" + "a".repeat(43)), { status: "expired" });
    assert.deepEqual(await pollTerminalSignIn(pool, "not-a-code"), { status: "expired" });
    await assert.rejects(describeTerminalSignIn(pool, "BCDF-GHJK"), notFound);
    await assert.rejects(describeTerminalSignIn(pool, "AEIO-UAEI"), notFound);
    await assert.rejects(describeTerminalSignIn(pool, null), notFound);

    const old = new Date(Date.now() - 11 * 60 * 1000);
    const expired = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "old", platform: "other", now: old });
    await assert.rejects(describeTerminalSignIn(pool, expired.userCode), notFound);
    await assert.rejects(decideTerminalSignIn(pool, owner, expired.userCode, "approved"), notFound);
    assert.deepEqual(await pollTerminalSignIn(pool, expired.deviceCode), { status: "expired" });

    // Requests a day past expiry are cleared when a new one is made.
    await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "ancient", platform: "linux",
      now: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });
    await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "new", platform: "linux" });
    const names = (await pool.query("SELECT device_name FROM device_login_requests ORDER BY device_name")).rows.map(row => row.device_name);
    assert.deepEqual(names, ["laptop", "new", "old"]);
  });
});

test("a short code already in use is replaced by a fresh one", async () => {
  await withSchema(async pool => {
    const first = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "a", platform: "linux",
      createUserCode: () => "BCDF-GHJK" });
    const codes = ["BCDF-GHJK", "MNPQ-RSTV"];
    const second = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "b", platform: "linux",
      createUserCode: () => codes.shift()! });
    assert.equal(first.userCode, "BCDF-GHJK");
    assert.equal(second.userCode, "MNPQ-RSTV");
    await assert.rejects(startTerminalSignIn(pool, { codeChallenge: "bad", deviceName: "c", platform: "linux" }),
      (error: unknown) => error instanceof TerminalSignInError && error.status === 400);
  });
});

test("an approval isn't lost when its pairing code can't be made yet, and is claimed once", async () => {
  await withSchema(async pool => {
    const owner = await user(pool);
    const started = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: "box", platform: "linux" });
    await decideTerminalSignIn(pool, owner, started.userCode, "approved");
    // This hour's pairing codes are used up: the poll fails, the approval waits.
    for (let i = 0; i < MAX_PAIRING_CODES_PER_HOUR; i += 1) {
      await pool.query(`INSERT INTO sync_tokens (user_id, token_hash, purpose, expires_at, used_at)
        VALUES ($1, $2, 'device_exchange', now() + interval '10 minutes', now())`, [owner, `used-${i}`]);
    }
    await assert.rejects(pollTerminalSignIn(pool, started.deviceCode), (error: unknown) => error instanceof PairingError && error.status === 429);
    assert.equal((await pool.query("SELECT claimed_at FROM device_login_requests")).rows[0].claimed_at, null);
    await pool.query("DELETE FROM sync_tokens WHERE token_hash LIKE 'used-%'");
    // Two polls at once: exactly one gets the code.
    const polls = await Promise.all([pollTerminalSignIn(pool, started.deviceCode), pollTerminalSignIn(pool, started.deviceCode)]);
    assert.deepEqual(polls.map(poll => poll.status).sort(), ["approved", "expired"]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM sync_tokens")).rows[0].n, 1);
  });
});

test("terminals have their own device limit, never use reconnect keys, and a Mac's pairing is unchanged", async () => {
  await withSchema(async pool => {
    const owner = await user(pool);
    const signIn = async (name: string) => {
      const started = await startTerminalSignIn(pool, { codeChallenge: challenge, deviceName: name, platform: "windows" });
      await decideTerminalSignIn(pool, owner, started.userCode, "approved");
      const approved = await pollTerminalSignIn(pool, started.deviceCode);
      assert.equal(approved.status, "approved");
      return approved.status === "approved" ? approved.pairingCode : "";
    };
    await assert.rejects(exchangePairingCode(pool, { pairingCode: await signIn("keyed"), deviceName: "x", codeVerifier: verifier,
      reconnectKey: "ab".repeat(32) }), (error: unknown) => error instanceof PairingError && error.status === 400);
    for (let i = 0; i < MAX_ACTIVE_DEVICES; i += 1) {
      await pool.query(`INSERT INTO device_tokens (user_id, token_hash, device_name, expires_at, client, platform)
        VALUES ($1, $2, $3, now() + interval '1 year', 'terminal', 'linux')`, [owner, `t-${i}`, `terminal ${i}`]);
      // Each sign-in uses a pairing code; keep this hour's count clear for the test.
      await pool.query("DELETE FROM sync_tokens WHERE used_at IS NOT NULL");
    }
    await assert.rejects(exchangePairingCode(pool, { pairingCode: await signIn("one too many"), deviceName: "x", codeVerifier: verifier }),
      (error: unknown) => error instanceof PairingError && error.status === 409);
    // Ten terminals don't stop a Mac from connecting, and the Mac's device is as before.
    await pool.query("DELETE FROM sync_tokens");
    const mac = await issuePairingCode(pool, owner, { codeChallenge: challenge, grantedScopes: ["sync:write", "self:revoke"] });
    const paired = await exchangePairingCode(pool, { pairingCode: mac.code, deviceName: "Jon's Mac", codeVerifier: verifier });
    const row = (await pool.query("SELECT device_name, client, platform FROM device_tokens WHERE id = $1", [paired.deviceId])).rows[0];
    assert.deepEqual(row, { device_name: "Jon's Mac", client: null, platform: null });
    const code = (await pool.query("SELECT client, platform, device_name FROM sync_tokens")).rows[0];
    assert.deepEqual(code, { client: null, platform: null, device_name: null });
  });
});
