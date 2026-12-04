import type { Config, Context } from "@netlify/functions";
import type { Pool } from "pg";
import {
  CLOUD_SAVE_LIMITS,
  CloudSaveError,
  cloudSaveErrorStatus,
  confirmSkillReview,
  deleteCloudSkills,
  dropSkillReview,
  isCloudSaveAvailable,
  listCloudVersions,
  loadCloudVersionPackage,
  markDeletedLocally,
  parseCloudBlobBatch,
  parseCloudManifest,
  parseCloudSaveSettingsUpdate,
  readCloudSave,
  readCloudSkillMd,
  parseCloudKeyReport,
  parseCloudSkipReport,
  reportCloudSkips,
  saveCloudVersion,
  storeCloudBlob,
  storeCloudBlobs,
  updateCloudSaveSettings
} from "./_shared/cloud-save.js";
import { CloudStoreError, createCloudObjectStore, type CloudObjectStore } from "./_shared/cloud-store.js";
import { cloudSummary, readCloudSummaryInputsSoon, type CloudSummaryInputs } from "./_shared/cloud-summary.js";
import { isDeviceCredential } from "./_shared/crypto.js";
import { getPgPool } from "./_shared/db.js";
import { DeviceAuthError, requireDeviceActor, type DeviceScope } from "./_shared/device-auth.js";
import { getEnv } from "./_shared/env.js";
import { corsHeaders, optionsResponse, secretJsonResponse } from "./_shared/http.js";
import { skillPackageNdjson, SkillPackageValidationError } from "./_shared/skill-package.js";
import { requirePortalUser } from "./_shared/user.js";
import { requireJsonObject } from "./_shared/validation.js";
import { fillSavedSkillDescription } from "./_shared/saved-skill-description.js";

type Route =
  | { action: "state" }
  | { action: "skill"; skillKey: string }
  | { action: "settings" }
  | { action: "blob"; blobSha: string }
  | { action: "blobs" }
  | { action: "skipped" }
  | { action: "versions"; skillKey: string }
  | { action: "skill-md"; skillKey: string }
  | { action: "deleted-locally"; skillKey: string }
  | { action: "review"; skillKey: string }
  | { action: "package"; releaseId: string };

const methods: Record<Route["action"], string[]> = {
  state: ["GET", "DELETE"],
  skill: ["DELETE"],
  settings: ["PUT"],
  blob: ["PUT"],
  blobs: ["POST"],
  skipped: ["PUT"],
  versions: ["GET", "POST"],
  "skill-md": ["GET"],
  "deleted-locally": ["PUT"],
  review: ["POST", "DELETE"],
  package: ["GET"]
};

function parseRoute(req: Request): Route | null {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== "portal" || parts[2] !== "cloud-save") return null;
  const rest = parts.slice(3);
  if (rest.length === 0) return { action: "state" };
  if (rest.length === 1 && rest[0] === "settings") return { action: "settings" };
  if (rest.length === 1 && rest[0] === "blobs") return { action: "blobs" };
  if (rest.length === 1 && rest[0] === "skipped") return { action: "skipped" };
  if (rest.length === 2 && rest[0] === "blobs") return { action: "blob", blobSha: rest[1] };
  if (rest.length === 3 && rest[0] === "versions" && rest[2] === "package") {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rest[1])
      ? { action: "package", releaseId: rest[1] } : null;
  }
  if (rest.length === 2 && rest[0] === "skills") {
    try {
      return { action: "skill", skillKey: decodeURIComponent(rest[1]) };
    } catch {
      return null;
    }
  }
  if (rest.length === 3 && rest[0] === "skills" && ["versions", "deleted-locally", "review", "skill-md"].includes(rest[2])) {
    let skillKey: string;
    try {
      skillKey = decodeURIComponent(rest[1]);
    } catch {
      return null;
    }
    return { action: rest[2] as "versions" | "deleted-locally" | "review" | "skill-md", skillKey };
  }
  return null;
}

export type CloudSaveActor = { userId: string; deviceId: string | null };

export type PortalCloudSaveDependencies = {
  available(): boolean;
  pool(): Pool;
  store(): CloudObjectStore;
  requireUser(req: Request): Promise<CloudSaveActor>;
  requireDevice(req: Request, scope: DeviceScope): Promise<CloudSaveActor>;
  /** What the shared counts need besides cloud save; null when it couldn't be read in time. */
  summaryInputs(pool: Pool, userId: string): Promise<CloudSummaryInputs | null>;
};

const defaultDependencies: PortalCloudSaveDependencies = {
  available: () => isCloudSaveAvailable(getEnv),
  pool: getPgPool,
  store: () => createCloudObjectStore(),
  summaryInputs: readCloudSummaryInputsSoon,
  async requireUser(req) {
    return { userId: (await requirePortalUser(req)).id, deviceId: null };
  },
  async requireDevice(req, scope) {
    const device = await requireDeviceActor(getPgPool(), req, scope);
    return { userId: device.userId, deviceId: device.deviceId };
  }
};

function presentsDeviceCredential(req: Request): boolean {
  const token = req.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  return Boolean(token && isDeviceCredential(token));
}

/** The signed-in user on the web, or a paired device holding the given scope. */
function actor(req: Request, dependencies: PortalCloudSaveDependencies, deviceScope: DeviceScope) {
  return presentsDeviceCredential(req) ? dependencies.requireDevice(req, deviceScope) : dependencies.requireUser(req);
}

async function requireBody(req: Request): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > CLOUD_SAVE_LIMITS.maximumFileBytes) {
    throw new CloudSaveError("file_too_large", "File is too large to save");
  }
  return new Uint8Array(await req.arrayBuffer());
}

export async function portalCloudSave(
  req: Request,
  _context: Context,
  dependencies: PortalCloudSaveDependencies = defaultDependencies
): Promise<Response> {
  if (req.method === "OPTIONS") return optionsResponse(req);
  const route = parseRoute(req);
  if (!route) return secretJsonResponse(req, { error: "Not found" }, { status: 404 });
  if (!methods[route.action].includes(req.method)) {
    return secretJsonResponse(req, { error: "Method not allowed" }, { status: 405 });
  }

  try {
    if (!dependencies.available()) throw new CloudSaveError("unavailable", "Cloud save is not available yet");

    switch (route.action) {
      case "state": {
        if (req.method === "DELETE") {
          // Deleting everything is a choice made on the web, never by a Mac.
          const { userId } = await dependencies.requireUser(req);
          return secretJsonResponse(req, await deleteCloudSkills(dependencies.pool(), dependencies.store(), { userId }));
        }
        // Reads do no clean-up work; the hourly cloud-storage-sweep run removes deleted files.
        const { userId, deviceId } = await actor(req, dependencies, "sync:write");
        const pool = dependencies.pool();
        // With the counts every screen shows, worked out here once (left out if they're slow to read).
        // A Mac asks for them (?summary=1) once it shows them, so older Macs' passes don't pay for the read.
        const wanted = !deviceId || new URL(req.url).searchParams.get("summary") === "1";
        const [state, inputs] = await Promise.all([readCloudSave(pool, userId), wanted ? dependencies.summaryInputs(pool, userId) : null]);
        return secretJsonResponse(req, inputs ? { ...state, summary: cloudSummary(state, inputs, deviceId) } : state);
      }
      case "skill": {
        // Delete everywhere: the web, or a Mac that may write content.
        const { userId } = await actor(req, dependencies, "content:write");
        return secretJsonResponse(req, await deleteCloudSkills(dependencies.pool(), dependencies.store(),
          { userId, skillKey: route.skillKey }));
      }
      case "settings": {
        const { userId } = await actor(req, dependencies, "content:write");
        const update = parseCloudSaveSettingsUpdate(await requireJsonObject(req));
        return secretJsonResponse(req, { settings: await updateCloudSaveSettings(dependencies.pool(), userId, update) });
      }
      case "blob": {
        const { userId, deviceId } = await dependencies.requireDevice(req, "content:write");
        const data = await requireBody(req);
        const result = await storeCloudBlob(dependencies.pool(), dependencies.store(), {
          userId,
          deviceId,
          blobSha: route.blobSha,
          data,
          // Sent by the Mac only after the user confirms a held file is safe to save.
          confirmSecrets: req.headers.get("x-cloud-save-confirm") === "secrets-reviewed"
        });
        return secretJsonResponse(req, result, { status: result.stored ? 201 : 200 });
      }
      case "blobs": {
        const { userId, deviceId } = await dependencies.requireDevice(req, "content:write");
        const declared = Number(req.headers.get("content-length"));
        // Base64 grows the files by a third; Netlify refuses bodies over 6 MB anyway.
        if (Number.isFinite(declared) && declared > 6 * 1024 * 1024) {
          throw new CloudSaveError("file_too_large", "Batch is too large to save");
        }
        const files = parseCloudBlobBatch(await requireJsonObject(req));
        return secretJsonResponse(req, { files: await storeCloudBlobs(dependencies.pool(), dependencies.store(), {
          userId, deviceId, files
        }) });
      }
      case "skipped": {
        const { userId, deviceId } = await dependencies.requireDevice(req, "content:write");
        const body = await requireJsonObject(req);
        const skipped = parseCloudSkipReport(body);
        await reportCloudSkips(dependencies.pool(), { userId, deviceId, skipped, keys: parseCloudKeyReport(body) });
        return new Response(null, { status: 204, headers: corsHeaders(req) });
      }
      case "skill-md": {
        // Reading a saved skill's contents is a web view of the user's own copy.
        const { userId } = await dependencies.requireUser(req);
        return secretJsonResponse(req, await readCloudSkillMd(dependencies.pool(), dependencies.store(),
          { userId, skillKey: route.skillKey }));
      }
      case "versions": {
        if (req.method === "GET") {
          const { userId } = await actor(req, dependencies, "sync:write");
          const versions = await listCloudVersions(dependencies.pool(), { userId, skillKey: route.skillKey });
          return secretJsonResponse(req, { versions });
        }
        const device = await dependencies.requireDevice(req, "content:write");
        const body = await requireJsonObject(req);
        const result = await saveCloudVersion(dependencies.pool(), {
          userId: device.userId,
          deviceId: device.deviceId,
          skillKey: route.skillKey,
          files: parseCloudManifest(body),
          expectedTreeSha: body.treeSha,
          skillName: body.skillName
        });
        if (result.status === "missing_files") return secretJsonResponse(req, result, { status: 409 });
        // A Mac sends only files: the description is read from the saved SKILL.md.
        if (result.status === "saved") await fillSavedSkillDescription(dependencies.pool(), () => dependencies.store(), { userId: device.userId, skillKey: result.skill.key });
        return secretJsonResponse(req, result, { status: result.created ? 201 : 200 });
      }
      case "deleted-locally": {
        const { userId, deviceId } = await dependencies.requireDevice(req, "content:write");
        const body = await requireJsonObject(req);
        return secretJsonResponse(req, await markDeletedLocally(dependencies.pool(), {
          userId,
          deviceId,
          skillKey: route.skillKey,
          deleted: body.deleted
        }));
      }
      case "review": {
        if (req.method === "DELETE") {
          // The Mac withdraws its own waiting copy, for example after the skill was deleted there.
          const device = await dependencies.requireDevice(req, "content:write");
          await dropSkillReview(dependencies.pool(), { ...device, skillKey: route.skillKey });
          return new Response(null, { status: 204, headers: corsHeaders(req) });
        }
        const { userId, deviceId } = await actor(req, dependencies, "content:write");
        const body = await requireJsonObject(req);
        if (body.confirm !== true) throw new CloudSaveError("invalid_request", "Send confirm: true to save the held files");
        return secretJsonResponse(req, { review: await confirmSkillReview(dependencies.pool(), {
          userId,
          deviceId,
          skillKey: route.skillKey
        }) });
      }
      case "package": {
        const { userId } = await dependencies.requireDevice(req, "content:read");
        const loaded = await loadCloudVersionPackage(dependencies.pool(), dependencies.store(), {
          userId,
          releaseId: route.releaseId
        });
        const stream = skillPackageNdjson(loaded);
        return new Response(stream.body, {
          status: 200,
          headers: {
            ...corsHeaders(req),
            "Cache-Control": "private, no-store",
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Content-Length": String(stream.contentLength),
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff"
          }
        });
      }
    }
  } catch (error) {
    if (error instanceof CloudSaveError) {
      return secretJsonResponse(
        req,
        {
          error: error.message,
          code: error.code,
          ...(error.detail ? { detail: error.detail } : {}),
          ...(error.heldFiles ? { [error.heldFiles.some((item) => "path" in item) ? "files" : "findings"]: error.heldFiles } : {})
        },
        { status: cloudSaveErrorStatus(error) }
      );
    }
    if (error instanceof DeviceAuthError) {
      return secretJsonResponse(req, { error: error.message }, { status: error.status });
    }
    if (error instanceof CloudStoreError) {
      const status = error.code === "not_found" ? 404 : 503;
      return secretJsonResponse(req, { error: error.message }, { status });
    }
    if (error instanceof SkillPackageValidationError) {
      return secretJsonResponse(req, { error: "Saved skill is invalid" }, { status: 422 });
    }
    if (error instanceof Response) {
      return secretJsonResponse(req, { error: await error.text() }, { status: error.status });
    }
    // Unexpected: log what kind of failure it was (a database error's code and the constraint or
    // table it names), never its message or detail, which can hold saved data.
    const db = error as { code?: unknown; constraint?: unknown; table?: unknown; routine?: unknown };
    console.error("cloud save request failed", {
      method: req.method,
      route: new URL(req.url).pathname.replace(/\/skills\/[^/]+/, "/skills/:key"),
      name: error instanceof Error ? error.name : typeof error,
      ...(typeof db.code === "string" ? { code: db.code } : {}),
      ...(typeof db.constraint === "string" ? { constraint: db.constraint } : {}),
      ...(typeof db.table === "string" ? { table: db.table } : {}),
      ...(typeof db.routine === "string" ? { routine: db.routine } : {}),
    });
    return secretJsonResponse(req, { error: "Cloud save request failed" }, { status: 500 });
  }
}

export default (req: Request, context: Context) => portalCloudSave(req, context);

export const config: Config = {
  path: [
    "/api/portal/cloud-save",
    "/api/portal/cloud-save/settings",
    "/api/portal/cloud-save/blobs",
    "/api/portal/cloud-save/skipped",
    "/api/portal/cloud-save/blobs/:blobSha",
    "/api/portal/cloud-save/skills/:skillKey",
    "/api/portal/cloud-save/skills/:skillKey/versions",
    "/api/portal/cloud-save/skills/:skillKey/skill-md",
    "/api/portal/cloud-save/skills/:skillKey/deleted-locally",
    "/api/portal/cloud-save/skills/:skillKey/review",
    "/api/portal/cloud-save/versions/:releaseId/package"
  ],
  rateLimit: {
    action: "rate_limit",
    aggregateBy: ["domain", "ip"],
    windowLimit: 300,
    windowSize: 60
  }
};
