import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDir, readJsonFile, writeJsonFile } from "./files.js";
import { HttpError, requestJson, siteOrigin, UserError } from "./http.js";
import { plain, type Output } from "./output.js";

export type Credential = {
  origin: string;
  credential: string;
  deviceId: string;
  expiresAt: string;
  accountLabel: string;
  grantedScopes: string[];
};

type StartResponse = {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  verificationUrlComplete: string;
  expiresAt: string;
  interval: number;
};

type PollResponse =
  | { status: "pending"; interval?: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; pairingCode: string };

const credentialFile = () => path.join(configDir(), "credential.json");

export function platformName(platform: NodeJS.Platform = process.platform): "macos" | "windows" | "linux" | "other" {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform === "linux" ? "linux" : "other";
}

/** What the person sees on the web and in Settings > Devices: this computer's name. */
export function deviceName(hostname = os.hostname()): string {
  const cleaned = hostname.replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/\.local$/i, "").slice(0, 100).trim();
  return cleaned || "Terminal";
}

export async function loadCredential(now = new Date()): Promise<Credential | null> {
  const stored = await readJsonFile<Credential>(credentialFile());
  if (!stored || typeof stored.credential !== "string" || stored.origin !== siteOrigin()) return null;
  if (!(new Date(stored.expiresAt).getTime() > now.getTime())) return null;
  return stored;
}

export async function forgetCredential(): Promise<void> {
  await fs.rm(credentialFile(), { force: true });
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/** Opens the page in a browser where there is one; over SSH the person opens the link themselves. */
function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OMGSKILLS_NO_BROWSER || env.SSH_CONNECTION || env.SSH_TTY || env.CI) return false;
  const platform = process.platform;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  const [command, args] = platform === "darwin" ? ["open", [url]]
    : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
  try {
    const child = spawn(command, args as string[], { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

let wait = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));
/** Tests skip the waiting between polls. */
export function setSleep(sleep: (ms: number) => Promise<unknown>) {
  wait = sleep;
}

/**
 * Sign in the way TVs do: show a short code, the person approves it on omgskills.com (signed in there), and
 * this computer gets its own credential. Nothing secret is typed into the terminal.
 */
export async function signIn(out: Output, options: { sleep?: (ms: number) => Promise<unknown> } = {}): Promise<Credential> {
  const sleep = options.sleep ?? wait;
  const origin = siteOrigin();
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const name = deviceName();
  const start = await requestJson<StartResponse>(`${origin}/api/device/sign-in`, {
    body: { codeChallenge: challenge, deviceName: name, platform: platformName() }
  });
  const link = start.verificationUrlComplete;
  if (typeof link !== "string" || !link.startsWith(`${origin}/`) || /[^\x21-\x7e]/.test(link) || !/^[A-Z]{4}-[A-Z]{4}$/.test(start.userCode)) {
    throw new UserError("Sign-in sent something unexpected. Try again.");
  }
  out.line("");
  out.line("Sign in to omgskills to continue.");
  out.line(`  1. Open ${link}`);
  out.line(`  2. Check the code matches: ${out.bold(start.userCode)}`);
  out.line("");
  if (openBrowser(link)) out.line("(Opened it in your browser.)");
  out.line("Waiting for you to approve it…");

  const deadline = new Date(start.expiresAt).getTime();
  let interval = Math.max(2, Math.min(start.interval || 5, 30)) * 1000;
  let pairingCode: string | null = null;
  let missedAnswer = false;
  while (Date.now() < deadline) {
    await sleep(interval);
    let poll: PollResponse;
    try {
      poll = await requestJson<PollResponse>(`${origin}/api/device/sign-in/poll`, { body: { deviceCode: start.deviceCode } });
    } catch (error) {
      // Busy or briefly unreachable: slow down and keep waiting.
      if (error instanceof HttpError && error.status === 429) interval = Math.min(interval * 2, 30_000);
      else if (!(error instanceof UserError) && !(error instanceof HttpError && error.status >= 500)) throw error;
      missedAnswer = true;
      continue;
    }
    if (poll.status === "approved") {
      pairingCode = poll.pairingCode;
      break;
    }
    if (poll.status === "denied") throw new UserError("Sign-in was turned down on omgskills.com.");
    if (poll.status === "expired") break;
    if (poll.interval) interval = Math.max(2, Math.min(poll.interval, 30)) * 1000;
  }
  if (!pairingCode) {
    throw new UserError(missedAnswer && Date.now() < deadline
      ? "The connection dropped while signing in. Run the command again for a new code."
      : "The sign-in code expired. Run the command again for a new one.");
  }

  const exchanged = await requestJson<Omit<Credential, "origin">>(`${origin}/api/portal/sync-exchange`, {
    body: { pairingCode, deviceName: name, codeVerifier: verifier }
  });
  const credential: Credential = {
    origin,
    credential: exchanged.credential,
    deviceId: exchanged.deviceId,
    expiresAt: exchanged.expiresAt,
    accountLabel: exchanged.accountLabel,
    grantedScopes: exchanged.grantedScopes
  };
  await writeJsonFile(credentialFile(), credential);
  out.line(`Signed in as ${plain(credential.accountLabel, 120)}.`);
  out.line("");
  return credential;
}

/** The saved sign-in, or a new one. */
export async function requireCredential(out: Output): Promise<Credential> {
  return (await loadCredential()) ?? signIn(out);
}

/**
 * A signed-in request. If omgskills no longer accepts the credential (removed in Settings > Devices, or
 * expired), signs in again once and retries.
 */
export async function withCredential<T>(out: Output, run: (authorization: Record<string, string>) => Promise<T>): Promise<T> {
  let credential = await requireCredential(out);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run({ Authorization: `Bearer ${credential.credential}` });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401 || attempt > 0) throw error;
      await forgetCredential();
      out.line("This computer's sign-in has ended. Sign in again.");
      credential = await signIn(out);
    }
  }
}

/** Signs this computer out: omgskills forgets the credential, then the file goes. */
export async function signOut(): Promise<"signed_out" | "not_signed_in"> {
  const stored = await readJsonFile<Credential>(credentialFile());
  if (!stored?.credential) {
    await forgetCredential();
    return "not_signed_in";
  }
  try {
    await requestJson(`${stored.origin}/api/portal/device-revoke`, {
      method: "POST", headers: { Authorization: `Bearer ${stored.credential}` }
    });
  } catch (error) {
    // Already removed on the web (401) is fine; anything else, keep the file so it can be tried again.
    if (!(error instanceof HttpError && error.status === 401)) throw error;
  }
  await forgetCredential();
  return "signed_out";
}
