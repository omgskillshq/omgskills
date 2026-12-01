import type { Context } from "@netlify/functions";
import { getPgPool } from "./_shared/db.js";
import { requireSkillGroupsWebFeature } from "./_shared/feature-flags.js";
import { errorResponse, optionsResponse, secretJsonResponse } from "./_shared/http.js";
import { decideTerminalSignIn, describeTerminalSignIn, TerminalSignInError } from "./_shared/terminal-sign-in.js";
import { requirePortalUser } from "./_shared/user.js";
import { requireJsonObject } from "./_shared/validation.js";

// The web side of signing in from a terminal: the signed-in person sees which terminal shows the code, then
// approves or turns it down.
const defaultDependencies = { getPgPool, requirePortalUser, describeTerminalSignIn, decideTerminalSignIn,
  requireSkillGroupsWebFeature };

export async function portalTerminalSignIn(req: Request, _context: Context, dependencies = defaultDependencies) {
  if (req.method === "OPTIONS") return optionsResponse(req);
  if (req.method !== "GET" && req.method !== "POST") return errorResponse(req, 405, "Method not allowed");
  try {
    dependencies.requireSkillGroupsWebFeature();
    const user = await dependencies.requirePortalUser(req);
    if (req.method === "GET") {
      const found = await dependencies.describeTerminalSignIn(dependencies.getPgPool(),
        new URL(req.url).searchParams.get("code"));
      return secretJsonResponse(req, { ...found, expiresAt: found.expiresAt.toISOString() });
    }
    const body = await requireJsonObject(req);
    if (Object.keys(body).some(key => !["code", "decision"].includes(key))) {
      throw new Response("Unsupported field", { status: 400 });
    }
    if (body.decision !== "approve" && body.decision !== "deny") {
      throw new Response("decision must be approve or deny", { status: 400 });
    }
    const decided = await dependencies.decideTerminalSignIn(dependencies.getPgPool(), user.id, body.code,
      body.decision === "approve" ? "approved" : "denied");
    return secretJsonResponse(req, decided);
  } catch (error) {
    if (error instanceof TerminalSignInError) return errorResponse(req, error.status, error.message);
    if (error instanceof Response) return errorResponse(req, error.status, await error.text());
    return errorResponse(req, 500, "Sign-in request failed");
  }
}

export default (req: Request, context: Context) => portalTerminalSignIn(req, context);

export const config = {
  path: "/api/portal/terminal-sign-in",
  rateLimit: {
    action: "rate_limit",
    aggregateBy: ["domain", "ip"],
    windowLimit: 20,
    windowSize: 60
  }
};
