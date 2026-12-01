import type { Pool, PoolClient } from "pg";
import {
  createDeviceCredential,
  createPairingCode,
  hashToken,
  verifyCodeChallenge
} from "./crypto.js";
import {
  BASE_DEVICE_SCOPES,
  normalizeDeviceScopes,
  type DeviceScope
} from "./device-auth.js";
import { findReconnectDevice, hashReconnectKey, lockDevicePairingAccount, lockDeviceReconnectKey, releaseMovedDevice } from "./device-reconnect.js";

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_CREDENTIAL_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_PAIRING_CODES = 5;
export const MAX_PAIRING_CODES_PER_HOUR = 10;
export const MAX_ACTIVE_DEVICES = 10;

export class PairingError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export type TerminalPlatform = "macos" | "windows" | "linux" | "other";

type PairingCodeOptions = {
  codeChallenge: string | null;
  grantedScopes?: readonly DeviceScope[];
  /** Set for a terminal's sign-in (`npx omgskills`): what the person approved. */
  terminal?: { platform: TerminalPlatform; deviceName: string };
  now?: Date;
  createCode?: () => string;
};

export async function issuePairingCode(
  pool: Pool,
  userId: string,
  options: PairingCodeOptions
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const issued = await issuePairingCodeInTransaction(client, userId, options);
    await client.query("COMMIT");
    return issued;
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

/** The same, inside a transaction the caller already began (a terminal's sign-in claims its approval with it). */
export async function issuePairingCodeInTransaction(
  client: PoolClient,
  userId: string,
  options: PairingCodeOptions
) {
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS);
  const code = (options.createCode ?? createPairingCode)();
  const grantedScopes = normalizeDeviceScopes(options.grantedScopes ?? BASE_DEVICE_SCOPES);
  {
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);

    const counts = await client.query<{ active_count: string; hourly_count: string }>(
      `
        SELECT
          count(*) FILTER (WHERE used_at IS NULL AND expires_at > $2)::text AS active_count,
          count(*) FILTER (WHERE created_at > $2 - interval '1 hour')::text AS hourly_count
        FROM sync_tokens
        WHERE user_id = $1
          AND purpose = 'device_exchange'
      `,
      [userId, now]
    );
    const activeCount = Number(counts.rows[0]?.active_count ?? 0);
    const hourlyCount = Number(counts.rows[0]?.hourly_count ?? 0);
    if (activeCount >= MAX_ACTIVE_PAIRING_CODES || hourlyCount >= MAX_PAIRING_CODES_PER_HOUR) {
      throw new PairingError(429, "Too many pairing codes requested");
    }

    const inserted = await client.query<{ id: string }>(
      `
        INSERT INTO sync_tokens (
          user_id, token_hash, purpose, code_challenge, code_challenge_method,
          granted_scopes, expires_at, created_at
        )
        VALUES ($1, $2, 'device_exchange', $3, $4, $5, $6, $7)
        RETURNING id
      `,
      [
        userId,
        hashToken(code),
        options.codeChallenge,
        options.codeChallenge ? "S256" : null,
        grantedScopes,
        expiresAt,
        now
      ]
    );
    if (options.terminal) {
      // A terminal's code carries the name and platform the person approved; the exchange uses these, not what
      // the terminal sends then. A Mac's code stays as it always was.
      await client.query("UPDATE sync_tokens SET client = 'terminal', platform = $2, device_name = $3 WHERE id = $1",
        [inserted.rows[0].id, options.terminal.platform, options.terminal.deviceName]);
    }
    return { code, expiresAt };
  }
}

type ExchangeOptions = {
  pairingCode: string;
  deviceName: string;
  codeVerifier: string | null;
  reconnectKey?: string;
  now?: Date;
  createCredential?: () => string;
};

export async function exchangePairingCode(pool: Pool, options: ExchangeOptions) {
  const reconnectHash = options.reconnectKey === undefined ? null : hashReconnectKey(options.reconnectKey);
  const client = await pool.connect();
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + DEVICE_CREDENTIAL_TTL_MS);
  const credential = (options.createCredential ?? createDeviceCredential)();

  try {
    await client.query("BEGIN");
    const result = await client.query<{
      id: string;
      user_id: string;
      code_challenge: string | null;
      granted_scopes: DeviceScope[];
      display_name: string | null;
      email: string;
      client: "terminal" | null;
      platform: TerminalPlatform | null;
      device_name: string | null;
    }>(
      `
        SELECT st.id, st.user_id, st.code_challenge, st.granted_scopes, u.display_name, u.email,
          st.client, st.platform, st.device_name
        FROM sync_tokens st
        JOIN users u ON u.id = st.user_id
        WHERE st.token_hash = $1
          AND st.purpose = 'device_exchange'
          AND st.used_at IS NULL
          AND st.expires_at > $2
        FOR UPDATE OF st
      `,
      [hashToken(options.pairingCode), now]
    );
    const pairing = result.rows[0];
    if (!pairing) {
      throw new PairingError(401, "Pairing code is invalid or expired");
    }
    const grantedScopes = normalizeDeviceScopes(pairing.granted_scopes);
    // A terminal is named as the person approved it; a Mac names itself.
    const terminal = pairing.client === "terminal" && pairing.platform && pairing.device_name
      ? { platform: pairing.platform, deviceName: pairing.device_name } : null;
    const deviceName = terminal?.deviceName ?? options.deviceName;
    // Reconnect keys keep a Mac's inventory across reconnections; a terminal has none.
    if (terminal && reconnectHash !== null) throw new PairingError(400, "reconnectKey was not expected");

    if (pairing.code_challenge) {
      if (!options.codeVerifier || !verifyCodeChallenge(options.codeVerifier, pairing.code_challenge)) {
        throw new PairingError(401, "Pairing code is invalid or expired");
      }
    } else if (options.codeVerifier) {
      throw new PairingError(400, "codeVerifier was not expected");
    }

    await lockDevicePairingAccount(client, pairing.user_id);
    if (reconnectHash !== null) {
      await lockDeviceReconnectKey(client, reconnectHash);
      await releaseMovedDevice(client, pairing.user_id, reconnectHash, now);
    }
    const reconnectDeviceId = reconnectHash === null ? null
      : await findReconnectDevice(client, pairing.user_id, reconnectHash);
    const deviceCount = await client.query<{ count: string }>(
      `
        SELECT count(*)::text AS count
        FROM device_tokens
        WHERE user_id = $1
          AND revoked_at IS NULL
          AND expires_at > $2
          AND ($3::uuid IS NULL OR id <> $3)
          -- Terminals and Macs each have their own limit, so terminals never block connecting a Mac.
          AND client IS NOT DISTINCT FROM $4
      `,
      [pairing.user_id, now, reconnectDeviceId, terminal ? "terminal" : null]
    );
    if (Number(deviceCount.rows[0]?.count ?? 0) >= MAX_ACTIVE_DEVICES) {
      throw new PairingError(409, "Active device limit reached");
    }

    const device = reconnectDeviceId !== null
      ? await client.query<{ id: string }>(
        `UPDATE device_tokens
         SET token_hash = $2, device_name = $3, granted_scopes = $4,
             expires_at = $5, revoked_at = NULL, last_used_at = $6
         WHERE id = $1 RETURNING id`,
        [reconnectDeviceId, hashToken(credential), deviceName, grantedScopes, expiresAt, now]
      )
      : await client.query<{ id: string }>(
      `
        INSERT INTO device_tokens (
          user_id, token_hash, device_name, granted_scopes, expires_at, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id
      `,
      [pairing.user_id, hashToken(credential), deviceName, grantedScopes, expiresAt, now]
    );
    if (terminal) {
      await client.query("UPDATE device_tokens SET client = 'terminal', platform = $2 WHERE id = $1",
        [device.rows[0].id, terminal.platform]);
    }
    if (reconnectHash !== null && reconnectDeviceId === null) {
      await client.query("UPDATE device_tokens SET reconnect_key_hash = $2 WHERE id = $1",
        [device.rows[0].id, reconnectHash]);
    }
    if (grantedScopes.includes("content:write")) {
      // Sync My skills is on by default for a Mac that connects with sync, unless the account already chose.
      await client.query(
        "INSERT INTO cloud_save_settings (user_id, enabled) VALUES ($1, true) ON CONFLICT (user_id) DO NOTHING",
        [pairing.user_id]);
    }
    await client.query("UPDATE sync_tokens SET used_at = $2 WHERE id = $1", [pairing.id, now]);
    await client.query("COMMIT");

    return {
      credential,
      deviceId: device.rows[0].id,
      expiresAt,
      // The Mac shows which account it is connected to; the email tells two accounts apart.
      accountLabel: pairing.email || pairing.display_name || "",
      grantedScopes,
      ...(reconnectHash === null ? {} : { reconnectSupported: true as const })
    };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

async function rollback(client: PoolClient) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original transaction error.
  }
}
