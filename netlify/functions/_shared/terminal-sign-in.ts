import type { Pool } from "pg";
import { createLoginCode, createUserCode, hashToken, isCodeChallenge, isLoginCode, normalizeUserCode } from "./crypto.js";
import { normalizeApprovedDeviceScopes, type DeviceScope } from "./device-auth.js";
import { issuePairingCodeInTransaction } from "./device-pairing.js";

// Sign in from a terminal (`npx omgskills`), the way TVs and command lines usually do it:
// 1. The terminal asks for a sign-in. It gets a secret to poll with and a short code to show.
// 2. The person opens the web page, signed in, checks the code matches their terminal and approves it.
// 3. The terminal polls, gets a one-time pairing code, and exchanges it (with its PKCE verifier) for a device
//    credential at /api/portal/sync-exchange, like the Mac does. Nothing here hands out a credential itself.

export const TERMINAL_SIGN_IN_TTL_MS = 10 * 60 * 1000;
export const TERMINAL_POLL_INTERVAL_SECONDS = 5;
/** What a terminal may do: read Sets and My skills. Writing (saving skills back) isn't offered yet. */
export const TERMINAL_SCOPES: readonly DeviceScope[] = normalizeApprovedDeviceScopes(
  ["sync:write", "self:revoke", "content:read"], true);
export const TERMINAL_PLATFORMS = ["macos", "windows", "linux", "other"] as const;
export type TerminalPlatform = typeof TERMINAL_PLATFORMS[number];

export class TerminalSignInError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function isTerminalPlatform(value: unknown): value is TerminalPlatform {
  return typeof value === "string" && (TERMINAL_PLATFORMS as readonly string[]).includes(value);
}

type StartOptions = {
  codeChallenge: string;
  deviceName: string;
  platform: TerminalPlatform;
  now?: Date;
  createLoginCode?: () => string;
  createUserCode?: () => string;
};

export async function startTerminalSignIn(pool: Pool, options: StartOptions) {
  if (!isCodeChallenge(options.codeChallenge)) throw new TerminalSignInError(400, "codeChallenge is invalid");
  const deviceName = options.deviceName.trim();
  if (deviceName.length < 1 || deviceName.length > 100) throw new TerminalSignInError(400, "deviceName is invalid");
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + TERMINAL_SIGN_IN_TTL_MS);
  // Requests are only useful for ten minutes; clear out ones a day past that.
  await pool.query("DELETE FROM device_login_requests WHERE expires_at < $1::timestamptz - interval '1 day'", [now]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const deviceCode = (options.createLoginCode ?? createLoginCode)();
    const userCode = (options.createUserCode ?? createUserCode)();
    const stored = normalizeUserCode(userCode);
    if (!isLoginCode(deviceCode) || !stored) throw new Error("Invalid terminal sign-in codes");
    try {
      await pool.query(
        `INSERT INTO device_login_requests
           (device_code_hash, user_code_hash, code_challenge, device_name, platform, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [hashToken(deviceCode), hashToken(stored), options.codeChallenge, deviceName, options.platform, expiresAt, now]
      );
      return { deviceCode, userCode, expiresAt };
    } catch (error) {
      // A short code already in use (rare): make another.
      if ((error as { code?: string }).code === "23505" && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error("Could not make a terminal sign-in code");
}

type PendingRequest = { id: string; device_name: string; platform: TerminalPlatform; expires_at: Date };

const NOT_FOUND = "That code isn't valid or has expired. Run the command again for a new one.";

/** What the web shows before the person approves: the terminal's name and platform. */
export async function describeTerminalSignIn(pool: Pool, typedCode: unknown, now = new Date()) {
  const code = normalizeUserCode(typedCode);
  if (!code) throw new TerminalSignInError(404, NOT_FOUND);
  const result = await pool.query<PendingRequest>(
    `SELECT id, device_name, platform, expires_at FROM device_login_requests
     WHERE user_code_hash = $1 AND decision IS NULL AND expires_at > $2`,
    [hashToken(code), now]
  );
  const row = result.rows[0];
  if (!row) throw new TerminalSignInError(404, NOT_FOUND);
  return { deviceName: row.device_name, platform: row.platform, expiresAt: row.expires_at };
}

/** The signed-in person approves or turns down the terminal showing this code. Each code is decided once. */
export async function decideTerminalSignIn(
  pool: Pool, userId: string, typedCode: unknown, decision: "approved" | "denied", now = new Date()
) {
  const code = normalizeUserCode(typedCode);
  if (!code) throw new TerminalSignInError(404, NOT_FOUND);
  const result = await pool.query<{ device_name: string; platform: TerminalPlatform }>(
    `UPDATE device_login_requests SET user_id = $2, decision = $3, decided_at = $4
     WHERE user_code_hash = $1 AND decision IS NULL AND expires_at > $4
     RETURNING device_name, platform`,
    [hashToken(code), userId, decision, now]
  );
  const row = result.rows[0];
  if (!row) throw new TerminalSignInError(404, NOT_FOUND);
  return { deviceName: row.device_name, platform: row.platform, decision };
}

export type TerminalPollResult =
  | { status: "pending"; interval: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; pairingCode: string; expiresAt: Date };

/**
 * The terminal asks whether it was approved. Once approved, the first poll claims the request and gets a
 * one-time pairing code bound to the terminal's PKCE challenge; any later poll sees it as used.
 */
export async function pollTerminalSignIn(
  pool: Pool, deviceCode: string, now = new Date(), issue: typeof issuePairingCodeInTransaction = issuePairingCodeInTransaction
): Promise<TerminalPollResult> {
  if (!isLoginCode(deviceCode)) return { status: "expired" };
  // Claiming the approval and making the pairing code happen together: if the code can't be made (say, too many
  // codes this hour), the approval stays unclaimed and the next poll tries again.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const approved = (await client.query<{ id: string; user_id: string; code_challenge: string; device_name: string;
      platform: TerminalPlatform }>(
      `SELECT id, user_id, code_challenge, device_name, platform FROM device_login_requests
       WHERE device_code_hash = $1 AND decision = 'approved' AND claimed_at IS NULL AND expires_at > $2
       FOR UPDATE`,
      [hashToken(deviceCode), now]
    )).rows[0];
    if (approved) {
      const pairing = await issue(client, approved.user_id, {
        codeChallenge: approved.code_challenge,
        grantedScopes: TERMINAL_SCOPES,
        terminal: { platform: approved.platform, deviceName: approved.device_name },
        now
      });
      await client.query("UPDATE device_login_requests SET claimed_at = $2 WHERE id = $1", [approved.id, now]);
      await client.query("COMMIT");
      return { status: "approved", pairingCode: pairing.code, expiresAt: pairing.expiresAt };
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const result = await pool.query<{ decision: string | null; claimed_at: Date | null; expired: boolean }>(
    `SELECT decision, claimed_at, expires_at <= $2 AS expired FROM device_login_requests WHERE device_code_hash = $1`,
    [hashToken(deviceCode), now]
  );
  const row = result.rows[0];
  if (!row || row.expired || row.claimed_at) return { status: "expired" };
  if (row.decision === "denied") return { status: "denied" };
  return { status: "pending", interval: TERMINAL_POLL_INTERVAL_SECONDS };
}
