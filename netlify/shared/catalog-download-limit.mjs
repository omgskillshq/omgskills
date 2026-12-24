// A daily, per-address cap on downloads of the large published catalog files.
//
// These files are several megabytes each and bandwidth is the site's largest cost. One client
// stuck in a loop re-downloaded a single file every 30 seconds for weeks. Netlify's own rate
// limit counts over three minutes at most, which a slow loop never trips, so this keeps a
// count per address per UTC day in a Netlify Blobs store instead.
//
// Plain JavaScript: the edge function (Deno), the cleanup function (Node) and the tests share it.

export const CATALOG_DOWNLOAD_STORE = "catalog-download-limits";

// Measured over December 17-24, 2026: the heaviest ordinary address made 27 of these downloads
// on its busiest day (our npm MCP server downloads one each time it starts, and one more when a
// new catalog is published, about once or twice a week since December 24). Two addresses whose
// server restarts all day made 170 to 600 and were about 40% of the site's bandwidth. A deploy's
// own checks read only the small manifests.
export const CATALOG_DOWNLOADS_PER_DAY = 50;

// Every published data file of 1 MB or more must match; a test checks this against site/data.
// This stops a stuck or careless client. It is not a defence against someone evading it on
// purpose: Netlify also serves a file under other spellings of its path (upper case, percent
// encoding), which do not match, and such a client can change address anyway.
export const LARGE_CATALOG_FILE =
  /^\/data\/(?:[a-z0-9-]+\/)?(?:skills|search-skills|sha-history|skill-signals|author-signals|author-leaderboards)-[0-9a-f]{12}\.json$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day a time falls on, as YYYY-MM-DD. */
export function utcDay(time) {
  return new Date(time).toISOString().slice(0, 10);
}

/** One counter per address per UTC day; the day comes first so old days can be removed together. */
export function counterKey(time, address) {
  return `${utcDay(time)}/${String(address).replace(/[^0-9A-Za-z.]/g, "_")}`;
}

/** Seconds until the count starts again at the next UTC midnight. */
export function secondsUntilReset(time) {
  return Math.max(1, Math.ceil((Math.floor(time / DAY_MS) * DAY_MS + DAY_MS - time) / 1000));
}

/** Day folders that are no longer counted: everything before yesterday. Other names are left alone. */
export function expiredDays(directories, time) {
  const yesterday = utcDay(time - DAY_MS);
  return directories
    .map(directory => String(directory).replace(/\/+$/, ""))
    .filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day) && day < yesterday);
}

// The store's client retries for 25 seconds or more before it gives up, longer than any reader
// of the catalog waits. A count that takes longer than this is skipped and the file is served.
const COUNTER_TIMEOUT_MS = 1_500;
const COUNT_ATTEMPTS = 4;

function within(work, milliseconds) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("counter store timed out")), milliseconds);
  });
  // The abandoned count may still fail later; that failure has nowhere to go.
  work.catch(() => {});
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function tooManyDownloads(time) {
  return new Response(
    JSON.stringify({ error: "Too many catalog downloads from this address today. The limit resets at 00:00 UTC." }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(secondsUntilReset(time)),
      },
    },
  );
}

/**
 * The edge handler. `store` returns the counter store; it is called per request because the
 * store needs the request's environment. Anything that goes wrong lets the download through:
 * a broken counter must never take the catalog away from the app.
 */
export function createCatalogDownloadLimiter({
  store,
  limit = CATALOG_DOWNLOADS_PER_DAY,
  now = Date.now,
  timeoutMs = COUNTER_TIMEOUT_MS,
}) {
  // True when this download is over the limit.
  async function countDownload(address, time) {
    const counters = store();
    const key = counterKey(time, address);
    for (let attempt = 0; attempt < COUNT_ATTEMPTS; attempt++) {
      const current = await counters.getWithMetadata(key, { consistency: "strong" });
      const count = Number(current?.data) || 0;
      // One past the limit means the address has already been reported today.
      if (count > limit) return true;
      // The new count is saved only if no other download from this address was counted in
      // between, so downloads that overlap are each counted. It is saved before the download
      // starts, so the next request sees it.
      const unchanged = !current ? { onlyIfNew: true } : current.etag ? { onlyIfMatch: current.etag } : undefined;
      const { modified } = await counters.set(key, String(count + 1), unchanged);
      if (!modified) continue;
      if (count < limit) return false;
      console.warn("catalog download limit reached", { address, limit });
      return true;
    }
    // Too many overlapping downloads to get a turn: this one is served without being counted.
    return false;
  }

  return async function catalogDownloadLimit(request, context) {
    // Only a GET sends the file (Netlify hands a HEAD to edge functions as a GET, so those count
    // too). The path is checked here as well as in the function's config.
    if (request.method !== "GET" || !context.ip || !LARGE_CATALOG_FILE.test(new URL(request.url).pathname)) return;
    const time = now();
    try {
      if (await within(countDownload(context.ip, time), timeoutMs)) return tooManyDownloads(time);
    } catch (error) {
      console.error("catalog download limit skipped", error instanceof Error ? error.message : String(error));
    }
  };
}

/** Removes the counters of days that are over. Stops at the deadline and continues on the next run. */
export async function removeExpiredCounters(store, { now = Date.now, deadline = now() + 20_000 } = {}) {
  const { directories } = await store.list({ directories: true });
  let removed = 0;
  for (const day of expiredDays(directories, now())) {
    const { blobs } = await store.list({ prefix: `${day}/` });
    for (let index = 0; index < blobs.length; index += 25) {
      if (now() >= deadline) return { removed, finished: false };
      const batch = blobs.slice(index, index + 25);
      await Promise.all(batch.map(blob => store.delete(blob.key)));
      removed += batch.length;
    }
  }
  return { removed, finished: true };
}
