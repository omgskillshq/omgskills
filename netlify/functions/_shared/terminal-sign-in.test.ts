import assert from "node:assert/strict";
import test from "node:test";
import type { Context } from "@netlify/functions";
import type { Pool } from "pg";
import { createLoginCode, createPairingCode, createUserCode, isLoginCode, normalizeUserCode } from "./crypto.js";
import { TerminalSignInError } from "./terminal-sign-in.js";
import { deviceTerminalSignIn } from "../device-terminal-sign-in.mjs";
import { portalTerminalSignIn } from "../portal-terminal-sign-in.mjs";
import { portalSyncExchange } from "../portal-sync-exchange.mjs";

const context = {} as Context;
const pool = {} as Pool;
const enabled = () => {};
const unexpected = async (): Promise<never> => { throw new Error("Unexpected call"); };
const challenge = "a".repeat(43);
function request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  return new Request(`https://omgskills.test${path}`, {
    method, headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

test("short codes are 8 unambiguous consonants, typed loosely", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i += 1) {
    const code = createUserCode();
    assert.match(code, /^[BCDFGHJKMNPQRSTVWXYZ]{4}-[BCDFGHJKMNPQRSTVWXYZ]{4}$/);
    seen.add(code);
  }
  assert.ok(seen.size > 190);
  assert.equal(normalizeUserCode("bcdf-ghjk"), "BCDFGHJK");
  assert.equal(normalizeUserCode(" BCDF GHJK "), "BCDFGHJK");
  for (const bad of ["BCDF-GHJ", "BCDF-GHJKL", "AEIO-BCDF", "BCDF-GHJ1", "BCDF_GHJK", null, 12345678, "B".repeat(40)]) {
    assert.equal(normalizeUserCode(bad), null);
  }
  assert.ok(isLoginCode(createLoginCode()));
  assert.ok(!isLoginCode(createPairingCode()));
});

test("a terminal starts a sign-in and gets a code, a link to approve it and a poll interval", async () => {
  const expiresAt = new Date("2026-12-01T12:10:00Z");
  const response = await deviceTerminalSignIn(request("/api/device/sign-in", { codeChallenge: challenge, deviceName: "box", platform: "linux" }),
    context, {
      getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, pollTerminalSignIn: unexpected,
      startTerminalSignIn: async (_pool, options) => {
        assert.deepEqual(options, { codeChallenge: challenge, deviceName: "box", platform: "linux" });
        return { deviceCode: "login_secret", userCode: "BCDF-GHJK", expiresAt };
      }
    });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), {
    deviceCode: "login_secret", userCode: "BCDF-GHJK",
    verificationUrl: "https://omgskills.test/app/terminal",
    verificationUrlComplete: "https://omgskills.test/app/terminal?code=BCDF-GHJK",
    expiresAt: expiresAt.toISOString(), interval: 5
  });
});

test("start refuses unknown fields and platforms before touching the database", async () => {
  for (const body of [
    { codeChallenge: challenge, deviceName: "box", platform: "beos" },
    { codeChallenge: challenge, deviceName: "box" },
    { codeChallenge: challenge, deviceName: "box", platform: "linux", scopes: ["content:write"] },
    { codeChallenge: challenge, platform: "linux" }
  ]) {
    const response = await deviceTerminalSignIn(request("/api/device/sign-in", body), context, {
      getPgPool: () => { throw new Error("Unexpected database access"); }, requireSkillGroupsWebFeature: enabled,
      startTerminalSignIn: unexpected, pollTerminalSignIn: unexpected
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const get = await deviceTerminalSignIn(request("/api/device/sign-in"), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, startTerminalSignIn: unexpected, pollTerminalSignIn: unexpected });
  assert.equal(get.status, 405);
});

test("polling reports pending, denied and approved (with the one-time pairing code)", async () => {
  const results = [
    { status: "pending" as const, interval: 5 },
    { status: "denied" as const },
    { status: "approved" as const, pairingCode: "pair_x", expiresAt: new Date(0) }
  ];
  const expected = [{ status: "pending", interval: 5 }, { status: "denied" },
    { status: "approved", pairingCode: "pair_x", expiresAt: new Date(0).toISOString() }];
  for (const [index, result] of results.entries()) {
    const response = await deviceTerminalSignIn(request("/api/device/sign-in/poll", { deviceCode: "login_secret" }), context, {
      getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, startTerminalSignIn: unexpected,
      pollTerminalSignIn: async (_pool, code) => { assert.equal(code, "login_secret"); return result; }
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), expected[index]);
  }
});

test("the web looks up a code and decides it as the signed-in person", async () => {
  const user = { id: "user-1" } as Awaited<ReturnType<typeof import("./user.js").requirePortalUser>>;
  const lookup = await portalTerminalSignIn(request("/api/portal/terminal-sign-in?code=bcdf-ghjk"), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, requirePortalUser: async () => user,
    describeTerminalSignIn: async (_pool, code) => {
      assert.equal(code, "bcdf-ghjk");
      return { deviceName: "box", platform: "linux" as const, expiresAt: new Date(0) };
    },
    decideTerminalSignIn: unexpected
  });
  assert.deepEqual(await lookup.json(), { deviceName: "box", platform: "linux", expiresAt: new Date(0).toISOString() });

  for (const [decision, stored] of [["approve", "approved"], ["deny", "denied"]] as const) {
    const response = await portalTerminalSignIn(request("/api/portal/terminal-sign-in", { code: "BCDF-GHJK", decision }), context, {
      getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, requirePortalUser: async () => user,
      describeTerminalSignIn: unexpected,
      decideTerminalSignIn: async (_pool, userId, code, value) => {
        assert.deepEqual([userId, code, value], ["user-1", "BCDF-GHJK", stored]);
        return { deviceName: "box", platform: "linux" as const, decision: value };
      }
    });
    assert.equal(response.status, 200);
  }

  const missing = await portalTerminalSignIn(request("/api/portal/terminal-sign-in?code=nope"), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, requirePortalUser: async () => user,
    describeTerminalSignIn: async () => { throw new TerminalSignInError(404, "That code isn't valid or has expired."); },
    decideTerminalSignIn: unexpected
  });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /isn't valid/);

  const bad = await portalTerminalSignIn(request("/api/portal/terminal-sign-in", { code: "BCDF-GHJK", decision: "maybe" }), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled, requirePortalUser: async () => user,
    describeTerminalSignIn: unexpected, decideTerminalSignIn: unexpected
  });
  assert.equal(bad.status, 400);

  const signedOut = await portalTerminalSignIn(request("/api/portal/terminal-sign-in?code=BCDF-GHJK"), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled,
    requirePortalUser: async () => { throw new Response("Unauthorized", { status: 401 }); },
    describeTerminalSignIn: unexpected, decideTerminalSignIn: unexpected
  });
  assert.equal(signedOut.status, 401);
});

test("the exchange takes no client or platform from the request; the approval decides those", async () => {
  const base = { pairingCode: createPairingCode(), deviceName: "box", codeVerifier: "v".repeat(43) };
  const response = await portalSyncExchange(request("/api/portal/sync-exchange", { ...base, client: "terminal", platform: "windows" }), context, {
    getPgPool: () => pool, requireSkillGroupsWebFeature: enabled,
    exchangePairingCode: async (_pool, options) => {
      assert.deepEqual(options, base);
      return { credential: "c", deviceId: "d", expiresAt: new Date(0), accountLabel: "a", grantedScopes: ["sync:write", "self:revoke"] };
    }
  });
  assert.equal(response.status, 200);
});
