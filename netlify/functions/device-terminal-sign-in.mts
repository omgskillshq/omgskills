import type { Context } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { PairingError } from "./_shared/device-pairing.js";
import { requireSkillGroupsWebFeature } from "./_shared/feature-flags.js";
import { errorResponse, optionsResponse, secretJsonResponse } from "./_shared/http.js";
import {
  isTerminalPlatform,
  pollTerminalSignIn,
  startTerminalSignIn,
  TERMINAL_POLL_INTERVAL_SECONDS,
  TerminalSignInError
} from "./_shared/terminal-sign-in.js";
import { requireJsonObject, requireString } from "./_shared/validation.js";

// The terminal side of signing in from `npx omgskills` (see _shared/terminal-sign-in.ts). No account yet:
// the person approves the code on the web, signed in.
const defaultDependencies = { getPgPool, startTerminalSignIn, pollTerminalSignIn, requireSkillGroupsWebFeature };

export async function deviceTerminalSignIn(req: Request, _context: Context, dependencies = defaultDependencies) {
  if (req.method === "OPTIONS") return optionsResponse(req);
  if (req.method !== "POST") return errorResponse(req, 405, "Method not allowed");
  try {
    dependencies.requireSkillGroupsWebFeature();
    const body = await requireJsonObject(req);
    if (new URL(req.url).pathname.replace(/\/$/, "").endsWith("/poll")) {
      if (Object.keys(body).some(key => key !== "deviceCode")) throw new Response("Unsupported field", { status: 400 });
      const deviceCode = requireString(body.deviceCode, "deviceCode", 100);
      const result = await dependencies.pollTerminalSignIn(dependencies.getPgPool(), deviceCode);
      return secretJsonResponse(req, result.status === "approved"
        ? { status: "approved", pairingCode: result.pairingCode, expiresAt: result.expiresAt.toISOString() }
        : result);
    }
    if (Object.keys(body).some(key => !["codeChallenge", "deviceName", "platform"].includes(key))) {
      throw new Response("Unsupported field", { status: 400 });
    }
    if (!isTerminalPlatform(body.platform)) throw new Response("platform is invalid", { status: 400 });
    const request = {
      codeChallenge: requireString(body.codeChallenge, "codeChallenge", 100),
      deviceName: requireString(body.deviceName, "deviceName", 100),
      platform: body.platform
    };
    const started = await dependencies.startTerminalSignIn(dependencies.getPgPool(), request);
    const verificationUrl = new URL("/app/terminal", req.url).toString();
    return secretJsonResponse(req, {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUrl,
      verificationUrlComplete: `${verificationUrl}?code=${encodeURIComponent(started.userCode)}`,
      expiresAt: started.expiresAt.toISOString(),
      interval: TERMINAL_POLL_INTERVAL_SECONDS
    }, { status: 201 });
  } catch (error) {
    if (error instanceof TerminalSignInError || error instanceof PairingError) {
      return errorResponse(req, error.status, error.message);
    }
    if (error instanceof Response) return errorResponse(req, error.status, await error.text());
    return errorResponse(req, 500, "Sign-in request failed");
  }
}

export default (req: Request, context: Context) => deviceTerminalSignIn(req, context);

export const config = {
  path: ["/api/device/sign-in", "/api/device/sign-in/poll"],
  rateLimit: {
    action: "rate_limit",
    aggregateBy: ["domain", "ip"],
    // A terminal polls every 5 seconds (12 a minute); leave room for a few people behind one address.
    windowLimit: 60,
    windowSize: 60
  }
};
