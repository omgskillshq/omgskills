import { Container, getContainer } from "@cloudflare/containers";
import Anthropic from "@anthropic-ai/sdk";
// Written by scripts/build-container.mjs from the image it builds.
import imageScanners from "../container/dist/scanners.json" with { type: "json" };
import { FIRST_REVIEW, SECOND_LOOK, aiReview, type AskClaude, type Reviewer } from "./ai-review.js";
import { handle } from "./handler.js";
import type { ContainerFile } from "./protocol.js";

/**
 * The scanner: files in, findings out. No internet, no keys, never runs skill code. Every request restarts
 * the sleep timer, so nothing that runs on a schedule may call it unless there is something to scan.
 */
export class Scanner extends Container {
  defaultPort = 8080;
  sleepAfter = "2m";
  enableInternet = false;
}

type Env = {
  SCANNER: DurableObjectNamespace<Scanner>;
  CLOUD_FILES: R2Bucket;
  SCAN_SIGNING_KEY: string;
  /** For the AI review of public skills; without it, scans that ask for one get a 503. */
  ANTHROPIC_API_KEY?: string;
};

/** One scanner, always the same one: the first scan of a run wakes it, and the ones after find it awake. */
const INSTANCE = "scanner";

/** One try, well inside the caller's wait; the queue retries later rather than paying for answers it dropped. */
function reviewWith(apiKey: string, reviewer: Reviewer) {
  return (files: ContainerFile[]) => {
    const client = new Anthropic({ apiKey, timeout: reviewer.timeoutMs, maxRetries: 0 });
    const ask: AskClaude = (request) => client.messages.create(request);
    return aiReview(files, ask, Date.now, reviewer);
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, {
      signingKey: env.SCAN_SIGNING_KEY,
      scanners: imageScanners,
      async readStoredFile(key) {
        const object = await env.CLOUD_FILES.get(key);
        return object ? new Uint8Array(await object.arrayBuffer()) : null;
      },
      aiReview: env.ANTHROPIC_API_KEY ? reviewWith(env.ANTHROPIC_API_KEY, FIRST_REVIEW) : undefined,
      secondLook: env.ANTHROPIC_API_KEY ? reviewWith(env.ANTHROPIC_API_KEY, SECOND_LOOK) : undefined,
      async container(path, init) {
        const stub = getContainer(env.SCANNER, INSTANCE);
        return stub.fetch(new Request(`http://scanner${path}`, { method: init?.method ?? "GET", body: init?.body }));
      }
    });
  }
};
