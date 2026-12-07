import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { CATALOG_DOWNLOAD_STORE, removeExpiredCounters } from "../shared/catalog-download-limit.mjs";

// Every hour, removes the download counters of days that are over (see the catalog-download-limit
// edge function). A run that fails or runs out of time is picked up by the next one.
export const config: Config = { schedule: "23 * * * *" };

export default async () => {
  try {
    console.info("catalog download counters", await removeExpiredCounters(getStore(CATALOG_DOWNLOAD_STORE)));
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("catalog download counter cleanup failed; retrying next hour", error instanceof Error ? error.message : String(error));
    return new Response(null, { status: 500 });
  }
};
