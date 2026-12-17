import {
  STANDARD_SKILL_PACKAGE_LIMITS,
  gitObjectSha,
  validateSkillManifest
} from "../../netlify/functions/_shared/skill-package.js";
import { FIRST_REVIEW, SECOND_LOOK, type Reviewer } from "./ai-review.js";
import {
  decodeFiles,
  frameFiles,
  type ContainerFile,
  type ScanRequest,
  type ScanRequestFile,
  type ScanResponse,
  type ScannerInfo,
  type ScannerResult
} from "./protocol.js";
import { MAX_SKEW_SECONDS, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyRequest } from "./signature.js";

/** What the Worker needs from Cloudflare, so the logic runs in tests without it. */
export type ScanDependencies = {
  signingKey: string;
  /** The scanners and versions in the container image. Known without asking it, so listing them never wakes it. */
  scanners: ScannerInfo[];
  /** Reads a saved file; null when it's gone (the skill was deleted mid-scan). */
  readStoredFile(key: string): Promise<Uint8Array | null>;
  /** Sends a request to the scanner container (no internet, no keys). */
  container(path: string, init?: { method: string; body?: Uint8Array }): Promise<Response>;
  /** The AI review, when the Worker has an Anthropic key; only the public scan queue calls it. */
  aiReview?(files: ContainerFile[]): Promise<ScannerResult>;
  /** The second look (Opus) on skills the first review or the rules flagged; public skills only too. */
  secondLook?(files: ContainerFile[]): Promise<ScannerResult>;
  now?: () => number;
};

/** The signed request itself: file list and inline files (private GitHub's limit is 12MB). */
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
/** What one scan holds in memory at once; a bigger skill gets a partial result, never a crash. */
export const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const READ_CONCURRENCY = 16;
const CLOUD_KEY = new RegExp(`^cloud/${UUID}/([0-9a-f]{40})(?:/${UUID})?$`);
const SHA = /^[0-9a-f]{40}$/;

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fromBase64(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new RequestError(400, "bad_content");
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

/** Reads the body, stopping as soon as it passes the limit (a missing length can't get around it). */
async function readCapped(request: Request): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) throw new RequestError(413, "too_large");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new RequestError(413, "too_large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function parseScanRequest(body: Uint8Array): ScanRequest {
  let parsed: ScanRequest;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new RequestError(400, "bad_json");
  }
  if (!parsed || typeof parsed.treeSha !== "string" || !SHA.test(parsed.treeSha) || !Array.isArray(parsed.files)) {
    throw new RequestError(400, "bad_request");
  }
  return parsed;
}

/**
 * Checks the file list against the tree hash, then reads each file straight into the body sent to
 * the container, checking it against its own hash. Null when the skill is too big to scan whole.
 */
async function loadFiles(request: ScanRequest, deps: ScanDependencies): Promise<Uint8Array | null> {
  let manifest;
  try {
    manifest = validateSkillManifest(
      request.files.map((file: ScanRequestFile) => ({
        path: file.path, mode: file.mode, blobSha: file.blobSha, byteSize: file.byteSize
      })),
      STANDARD_SKILL_PACKAGE_LIMITS
    );
  } catch {
    throw new RequestError(422, "bad_manifest");
  }
  if (manifest.treeSha !== request.treeSha) throw new RequestError(422, "tree_mismatch");
  if (manifest.totalBytes > MAX_SCAN_BYTES) return null;

  const { body, offsets } = frameFiles(request.files);
  // Stored files are read a few at a time: one by one, a skill with hundreds of files ran out of time.
  // After one read fails the others stop taking new files; the first error is the answer.
  let next = 0;
  let failed = false;
  const readNext = async (): Promise<void> => {
    while (!failed && next < request.files.length) {
      const index = next++;
      try {
        await readInto(index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const readInto = async (index: number) => {
    const file = request.files[index];
    let data: Uint8Array | null;
    if (typeof file.storageKey === "string") {
      const match = CLOUD_KEY.exec(file.storageKey);
      if (!match || match[1] !== file.blobSha) throw new RequestError(400, "bad_storage_key");
      data = await deps.readStoredFile(file.storageKey);
      if (!data) throw new RequestError(409, "file_missing");
    } else if (typeof file.contentBase64 === "string") {
      data = fromBase64(file.contentBase64);
    } else {
      throw new RequestError(400, "no_content");
    }
    if (data.byteLength !== file.byteSize || gitObjectSha("blob", data) !== file.blobSha) {
      throw new RequestError(422, "file_mismatch");
    }
    body.set(data, offsets[index]);
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, request.files.length) }, readNext));
  return body;
}

async function readContainerJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new RequestError(502, "scanner_failed");
  return (await response.json()) as T;
}

/**
 * The container's results. Right after a deploy the old container can still answer; its results would be
 * stored under the old version and the same skill scanned again and again, so the caller retries later.
 */
async function containerScan(files: Uint8Array, deps: ScanDependencies): Promise<ScannerResult[]> {
  const { results } = await readContainerJson<{ results: ScannerResult[] }>(await deps.container("/scan", { method: "POST", body: files }));
  const names = (list: ScannerInfo[]) => list.map(({ scanner, version }) => `${scanner} ${version}`).join();
  if (names(results) !== names(deps.scanners)) throw new RequestError(502, "scanner_updating");
  return results;
}

/** Every scanner, partial: the skill was too big to read whole, so nothing about it counts as clean. */
function tooBig(request: ScanRequest, deps: ScanDependencies): ScannerResult[] {
  const now = new Date(deps.now?.() ?? Date.now()).toISOString();
  return deps.scanners.map(({ scanner, version }) => ({
    scanner, version, status: "partial", findings: [],
    filesScanned: 0, filesSkipped: request.files.length, startedAt: now, finishedAt: now
  }));
}

function tooBigReview(request: ScanRequest, deps: ScanDependencies, reviewer: Reviewer): ScannerResult {
  const now = new Date(deps.now?.() ?? Date.now()).toISOString();
  return {
    scanner: reviewer.scanner, version: reviewer.version, status: "partial", findings: [],
    filesScanned: 0, filesSkipped: request.files.length, startedAt: now, finishedAt: now
  };
}

/**
 * The Worker's routes, all signed:
 *   POST /scan       files (stored or inline) → every scanner's results
 *   POST /review     the same files → the AI review alone (public skills only; it sends them to Anthropic)
 *   POST /second-look the same files → the second look alone (public skills the review or rules flagged)
 *   GET  /scanners   the scanners and versions, without waking the container
 *   GET  /selftest   proves the container can't reach the internet, and says which scanners it runs
 */
export async function handle(request: Request, deps: ScanDependencies): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  if (!["POST /scan", "POST /review", "POST /second-look", "GET /scanners", "GET /selftest"].includes(route)) return json(404, { error: "not_found" });
  if (typeof deps.signingKey !== "string" || deps.signingKey.length < 32) return json(503, { error: "not_configured" });

  try {
    // Turn away anything unsigned or stale before reading the body.
    const timestamp = request.headers.get(TIMESTAMP_HEADER);
    const signature = request.headers.get(SIGNATURE_HEADER);
    const now = deps.now?.() ?? Date.now();
    if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) {
      return json(401, { error: "unauthorized" });
    }
    const body = await readCapped(request);
    if (!(await verifyRequest(deps.signingKey, { method: request.method, path: url.pathname, timestamp, signature, body }, now))) {
      return json(401, { error: "unauthorized" });
    }

    if (route === "GET /scanners") {
      // The AI review is listed apart: the private queue must never wait on it.
      const info = (reviewer: Reviewer) => ({ scanner: reviewer.scanner, version: reviewer.version });
      return json(200, {
        scanners: deps.scanners,
        review: deps.aiReview ? info(FIRST_REVIEW) : null,
        secondLook: deps.aiReview && deps.secondLook ? info(SECOND_LOOK) : null
      });
    }
    if (route === "GET /selftest") {
      return json(200, await readContainerJson<{ internet: boolean; scanners: ScannerInfo[] }>(await deps.container("/selftest")));
    }
    const scanRequest = parseScanRequest(body);
    if (route === "POST /review" || route === "POST /second-look") {
      const [review, reviewer] = route === "POST /review" ? [deps.aiReview, FIRST_REVIEW] : [deps.secondLook, SECOND_LOOK];
      // Not set up: an error the caller retries, never a missing result read as clean.
      if (!review) return json(503, { error: "ai_review_not_configured" });
      const files = await loadFiles(scanRequest, deps);
      const result = files ? await review(decodeFiles(files)) : tooBigReview(scanRequest, deps, reviewer);
      return json(200, { treeSha: scanRequest.treeSha, results: [result] } satisfies ScanResponse);
    }
    const files = await loadFiles(scanRequest, deps);
    const results = files ? await containerScan(files, deps) : tooBig(scanRequest, deps);
    const response: ScanResponse = { treeSha: scanRequest.treeSha, results };
    return json(200, response);
  } catch (error) {
    if (error instanceof RequestError) return json(error.status, { error: error.code });
    // Never echo file contents or internals back.
    return json(500, { error: "internal" });
  }
}
