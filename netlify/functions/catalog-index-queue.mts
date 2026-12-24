import type { Config } from "@netlify/functions";
import { scanDriverConfigFromEnv } from "./_shared/scan-driver.js";
import { signRequest } from "../../scanner/src/signature.js";

// Three times in one hour of the day (see scan-queue for the hour), starts catalog-index-background, which rebuilds the content index My skills uses to
// recognize library skills installed from GitHub directly (only when a new catalog was published).
// The same run checks Sets for newer library and public versions, a batch at a time; three runs, further apart than
// the 15 minutes one can take, get through three batches a day. Signed with the scanner key.
export const config: Config = { schedule: "2,22,42 9 * * *" };

export const CATALOG_INDEX_RUN_PATH = "/.netlify/functions/catalog-index-background";

export default async () => {
  const scanConfig = scanDriverConfigFromEnv();
  const site = process.env.URL?.replace(/\/+$/, "");
  if (!scanConfig || !site) return new Response(null, { status: 204 });
  const body = new Uint8Array();
  const headers = await signRequest(scanConfig.signingKey, "POST", CATALOG_INDEX_RUN_PATH, body);
  try {
    const response = await fetch(`${site}${CATALOG_INDEX_RUN_PATH}`, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
    if (response.status !== 202) console.error("catalog index: build didn't start", { status: response.status });
  } catch (error) {
    console.error("catalog index: build didn't start", { error: error instanceof Error ? error.message : String(error) });
  }
  return new Response(null, { status: 204 });
};
