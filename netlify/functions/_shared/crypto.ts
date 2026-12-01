import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const OPAQUE_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

function createPrefixedToken(prefix: "pair_" | "device_" | "login_") {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export function createSyncToken() {
  return randomBytes(32).toString("base64url");
}

export function createPairingCode() {
  return createPrefixedToken("pair_");
}

export function createDeviceCredential() {
  return createPrefixedToken("device_");
}

/** The secret a terminal polls with while its sign-in waits for approval on the web. */
export function createLoginCode() {
  return createPrefixedToken("login_");
}

export function isLoginCode(value: string) {
  return value.startsWith("login_") && OPAQUE_SECRET_PATTERN.test(value.slice("login_".length));
}

// Consonants only: no vowels (no words), no look-alikes (0/O, 1/I/L). 20^8 codes.
const USER_CODE_LETTERS = "BCDFGHJKMNPQRSTVWXYZ";

/** The short code a person compares and types on the web, shown as XXXX-XXXX. */
export function createUserCode() {
  const bytes = randomBytes(16);
  let code = "";
  // 256 = 12 * 20 + 16: bytes from 240 up are skipped so every letter is equally likely.
  for (const byte of bytes) {
    if (byte >= 240) continue;
    code += USER_CODE_LETTERS[byte % 20];
    if (code.length === 8) return `${code.slice(0, 4)}-${code.slice(4)}`;
  }
  return createUserCode();
}

/** A typed code in its stored form (upper case, no dash or spaces), or null when it can't be one. */
export function normalizeUserCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32) return null;
  const code = value.toUpperCase().replace(/[\s-]/g, "");
  return code.length === 8 && [...code].every(letter => USER_CODE_LETTERS.includes(letter)) ? code : null;
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function isPairingCode(value: string) {
  return value.startsWith("pair_") && OPAQUE_SECRET_PATTERN.test(value.slice("pair_".length));
}

export function isDeviceCredential(value: string) {
  return value.startsWith("device_") && OPAQUE_SECRET_PATTERN.test(value.slice("device_".length));
}

export function isCodeChallenge(value: string) {
  return CODE_CHALLENGE_PATTERN.test(value);
}

export function isCodeVerifier(value: string) {
  return CODE_VERIFIER_PATTERN.test(value);
}

export function codeChallengeForVerifier(verifier: string) {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function verifyCodeChallenge(verifier: string, expectedChallenge: string) {
  if (!isCodeVerifier(verifier) || !isCodeChallenge(expectedChallenge)) {
    return false;
  }
  const actual = Buffer.from(codeChallengeForVerifier(verifier));
  const expected = Buffer.from(expectedChallenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
