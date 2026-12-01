import { VERSION } from "./version.js";

/** Where omgskills lives. OMGSKILLS_ORIGIN points tests (or a local server) somewhere else. */
export function siteOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.OMGSKILLS_ORIGIN?.trim();
  if (!value) return "https://omgskills.com";
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("OMGSKILLS_ORIGIN must be an https address (or http on this computer)");
  }
  return url.origin;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter?: string | null) {
    super(message);
    this.name = "HttpError";
  }
}

/** Something the person should read, without a stack trace. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export type RequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Largest response we accept, in bytes. */
  limit?: number;
  timeoutMs?: number;
};

export type Fetcher = typeof fetch;
let activeFetch: Fetcher = (input, init) => fetch(input, init);
/** Tests swap the network for a fake. */
export function setFetch(fetcher: Fetcher) {
  activeFetch = fetcher;
}

export async function request(url: string, options: RequestOptions = {}): Promise<{ status: number; headers: Headers; bytes: Buffer }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  const headers: Record<string, string> = { "User-Agent": `omgskills-cli/${VERSION}`, ...options.headers };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  try {
    let response: Response;
    try {
      // Never let a redirect carry this computer's omgskills credential anywhere.
      const redirect = headers.Authorization && new URL(url).origin === siteOrigin() ? "error" : "follow";
      response = await activeFetch(url, { method: options.method ?? (body ? "POST" : "GET"), headers, body, redirect, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) throw new UserError(`${new URL(url).host} took too long to answer. Try again.`);
      throw new UserError(`Couldn't reach ${new URL(url).host}. Check your connection and try again.`);
    }
    const limit = options.limit ?? 4 * 1024 * 1024;
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) throw new HttpError(response.status, "The response is too large.");
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          throw new UserError(controller.signal.aborted
            ? `${new URL(url).host} took too long to answer. Try again.`
            : `The connection to ${new URL(url).host} dropped. Try again.`);
        }
        const { value, done } = chunk;
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => {});
          throw new HttpError(response.status, "The response is too large.");
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
  }
}

/** The error message a server sent ({ error: "..." }), or a plain one. */
function serverMessage(bytes: Buffer, status: number): string {
  try {
    const value = JSON.parse(bytes.toString("utf8")) as { error?: unknown };
    if (typeof value.error === "string" && value.error.length < 300) return value.error;
  } catch {
    // Not JSON.
  }
  return `The server answered ${status}.`;
}

export async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const result = await request(url, { ...options, headers: { Accept: "application/json", ...options.headers } });
  if (result.status < 200 || result.status >= 300) {
    throw new HttpError(result.status, serverMessage(result.bytes, result.status), result.headers.get("retry-after"));
  }
  try {
    return JSON.parse(result.bytes.toString("utf8")) as T;
  } catch {
    throw new HttpError(result.status, "The server sent something unexpected. Try again.");
  }
}
