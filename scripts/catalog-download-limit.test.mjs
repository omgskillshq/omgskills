import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import limitEdgeFunction, { config as limitEdgeConfig } from "../netlify/edge-functions/catalog-download-limit.js";
import {
  CATALOG_DOWNLOADS_PER_DAY,
  LARGE_CATALOG_FILE,
  counterKey,
  createCatalogDownloadLimiter,
  expiredDays,
  removeExpiredCounters,
  secondsUntilReset,
} from "../netlify/shared/catalog-download-limit.mjs";

const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const noon = Date.UTC(2026, 11, 7, 12, 0, 0);

function memoryStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  const etags = new Map([...values.keys()].map(key => [key, `"initial-${key}"`]));
  let writes = 0;
  return {
    values,
    reads: [],
    async getWithMetadata(key, options) {
      this.reads.push({ key, options });
      return values.has(key) ? { data: values.get(key), etag: etags.get(key), metadata: {} } : null;
    },
    async set(key, value, options = {}) {
      if (options.onlyIfNew && values.has(key)) return { modified: false };
      if (options.onlyIfMatch && options.onlyIfMatch !== etags.get(key)) return { modified: false };
      values.set(key, value);
      etags.set(key, `"write-${++writes}"`);
      return { modified: true, etag: etags.get(key) };
    },
    async delete(key) { values.delete(key); etags.delete(key); },
    async list({ directories, prefix } = {}) {
      const keys = [...values.keys()].filter(key => !prefix || key.startsWith(prefix));
      if (!directories) return { blobs: keys.map(key => ({ key })), directories: [] };
      return { blobs: [], directories: [...new Set(keys.map(key => key.split("/")[0]))] };
    },
  };
}

function download(pathname = "/data/skills-ac59a054fb23.json", { method = "GET", ip = "203.0.113.9" } = {}) {
  return { request: new Request(`https://omgskills.com${pathname}`, { method }), context: { ip } };
}

async function publishedDataFiles(directory = path.join(repoRoot, "site", "data")) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await publishedDataFiles(full));
    else files.push({ url: `/${path.relative(path.join(repoRoot, "site"), full).split(path.sep).join("/")}`, size: (await stat(full)).size });
  }
  return files;
}

test("every published data file of 1 MB or more is limited", async () => {
  const large = (await publishedDataFiles()).filter(file => file.size >= 1024 * 1024);
  assert.deepEqual(
    large.filter(file => !LARGE_CATALOG_FILE.test(file.url)).map(file => file.url),
    [],
    "Add these files' names to LARGE_CATALOG_FILE in netlify/shared/catalog-download-limit.mjs",
  );
});

test("the edge function runs on exactly the large files and steps aside on its own errors", () => {
  assert.equal(typeof limitEdgeFunction, "function");
  assert.equal(new RegExp(limitEdgeConfig.pattern).source, LARGE_CATALOG_FILE.source);
  assert.equal(limitEdgeConfig.method, "GET");
  assert.equal(limitEdgeConfig.onError, "bypass");
  assert.equal(limitEdgeConfig.path, undefined);
});

test("small files that apps read often are not limited", () => {
  for (const url of [
    "/data/manifest.json",
    "/data/crawl4/manifest.json",
    "/data/v2/manifest.json",
    "/data/health.json",
    "/data/trending-c5a3315624df.json",
    "/data/crawl4/search-catalog-a3cbe1deeb19.json",
    "/data/crawl4/collections-04091f15c788.json",
    "/data/crawl4/description-history-4ce987c66854.json",
    "/data/skills-ac59a054fb23.json.map",
    "/library/data/skills-ac59a054fb23.json",
  ]) assert.equal(LARGE_CATALOG_FILE.test(url), false, url);
});

test("downloads pass and are counted until the daily limit", async () => {
  const store = memoryStore();
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 3, now: () => noon });
  for (let count = 1; count <= 3; count++) {
    const { request, context } = download();
    assert.equal(await limiter(request, context), undefined);
    assert.equal(store.values.get("2026-12-07/203.0.113.9"), String(count));
  }
  assert.deepEqual(store.reads[0].options, { consistency: "strong" });

  const { request, context } = download("/data/crawl4/search-skills-329291a7b696.json");
  const blocked = await limiter(request, context);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), String(12 * 60 * 60));
  assert.equal(blocked.headers.get("cache-control"), "no-store");
  assert.match((await blocked.json()).error, /00:00 UTC/);
});

test("the live limit leaves room for ordinary use and stops a restart loop", async () => {
  // Ordinary use peaks at about 27 a day; a stuck client made 170 or more.
  assert.ok(CATALOG_DOWNLOADS_PER_DAY >= 40 && CATALOG_DOWNLOADS_PER_DAY <= 60);
  const store = memoryStore();
  const limiter = createCatalogDownloadLimiter({ store: () => store, now: () => noon });
  let served = 0;
  for (let count = 0; count < 170; count++) {
    const { request, context } = download();
    if (await limiter(request, context) === undefined) served++;
  }
  assert.equal(served, CATALOG_DOWNLOADS_PER_DAY);
});

test("reaching the limit is logged once per address per day", async () => {
  const store = memoryStore({ "2026-12-07/203.0.113.9": "3" });
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 3, now: () => noon });
  const warnings = [];
  const original = console.warn;
  console.warn = (...parts) => warnings.push(parts);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { request, context } = download();
      assert.equal((await limiter(request, context)).status, 429);
    }
  } finally {
    console.warn = original;
  }
  assert.deepEqual(warnings, [["catalog download limit reached", { address: "203.0.113.9", limit: 3 }]]);
  assert.equal(store.values.get("2026-12-07/203.0.113.9"), "4");
});

test("downloads that overlap are each counted", async () => {
  const store = memoryStore();
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 3, now: () => noon });
  const results = await Promise.all(Array.from({ length: 4 }, () => {
    const { request, context } = download();
    return limiter(request, context);
  }));
  assert.equal(results.filter(result => result === undefined).length, 3);
  assert.equal(results.filter(result => result?.status === 429).length, 1);
  assert.equal(store.values.get("2026-12-07/203.0.113.9"), "4");
});

test("a download that never gets a turn at the counter is served", async () => {
  const store = memoryStore({ "2026-12-07/203.0.113.9": "1" });
  let attempts = 0;
  store.set = async () => { attempts += 1; return { modified: false }; };
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 3, now: () => noon });
  const { request, context } = download();
  assert.equal(await limiter(request, context), undefined);
  assert.equal(attempts, 4);
});

test("a counter without a version tag is still counted", async () => {
  const store = memoryStore();
  const saved = [];
  const limiter = createCatalogDownloadLimiter({
    store: () => ({
      getWithMetadata: async () => ({ data: "2" }),
      set: async (key, value, options) => { saved.push([key, value, options]); return { modified: true }; },
    }),
    limit: 3,
    now: () => noon,
  });
  const { request, context } = download();
  assert.equal(await limiter(request, context), undefined);
  assert.deepEqual(saved, [["2026-12-07/203.0.113.9", "3", undefined]]);
  assert.equal(store.values.size, 0);
});

test("each address has its own count and the count starts again each UTC day", async () => {
  const store = memoryStore({ "2026-12-07/203.0.113.9": "3" });
  let time = noon;
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 3, now: () => time });

  const other = download(undefined, { ip: "2001:db8::1" });
  assert.equal(await limiter(other.request, other.context), undefined);
  assert.equal(store.values.get("2026-12-07/2001_db8__1"), "1");

  const same = download();
  assert.equal((await limiter(same.request, same.context)).status, 429);

  time = noon + 12 * 60 * 60 * 1000;
  const nextDay = download();
  assert.equal(await limiter(nextDay.request, nextDay.context), undefined);
  assert.equal(store.values.get("2026-12-08/203.0.113.9"), "1");
});

test("requests that send no large file are not counted", async () => {
  const store = memoryStore();
  const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 1, now: () => noon });
  for (const visit of [
    download(undefined, { method: "POST" }),
    download("/data/manifest.json"),
    download(undefined, { ip: "" }),
  ]) {
    assert.equal(await limiter(visit.request, visit.context), undefined);
  }
  assert.equal(store.values.size, 0);
});

test("a broken counter store lets the download through", async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const failures = [
      () => { throw new Error("no store"); },
      () => ({ getWithMetadata: async () => { throw new Error("read failed"); }, set: async () => ({ modified: true }) }),
      () => ({ getWithMetadata: async () => null, set: async () => { throw new Error("write failed"); } }),
    ];
    for (const store of failures) {
      const limiter = createCatalogDownloadLimiter({ store, limit: 1, now: () => noon });
      const { request, context } = download();
      assert.equal(await limiter(request, context), undefined);
    }
  } finally {
    console.error = original;
  }
});

test("a counter store that does not answer in time lets the download through", async () => {
  const original = console.error;
  const errors = [];
  console.error = (...parts) => errors.push(parts);
  try {
    const never = new Promise(() => {});
    const slowRead = { getWithMetadata: () => never, set: async () => ({ modified: true }) };
    const slowWrite = { getWithMetadata: async () => null, set: () => never };
    const lateFailure = {
      getWithMetadata: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 30)),
      set: async () => ({ modified: true }),
    };
    for (const store of [slowRead, slowWrite, lateFailure]) {
      const limiter = createCatalogDownloadLimiter({ store: () => store, limit: 1, now: () => noon, timeoutMs: 10 });
      const { request, context } = download();
      const started = Date.now();
      assert.equal(await limiter(request, context), undefined);
      assert.ok(Date.now() - started < 500);
    }
    // The read that fails after the wait is over must not surface as an unhandled rejection.
    await new Promise(resolve => setTimeout(resolve, 60));
  } finally {
    console.error = original;
  }
  assert.deepEqual(errors, Array(3).fill(["catalog download limit skipped", "counter store timed out"]));
});

test("counter keys and reset times follow the UTC day", () => {
  assert.equal(counterKey(noon, "203.0.113.9"), "2026-12-07/203.0.113.9");
  assert.equal(counterKey(noon, "../2026-12-01/x"), "2026-12-07/.._2026_12_01_x");
  assert.equal(secondsUntilReset(Date.UTC(2026, 11, 7, 23, 59, 59, 500)), 1);
  assert.equal(secondsUntilReset(Date.UTC(2026, 11, 7, 0, 0, 0)), 24 * 60 * 60);
});

test("cleanup removes only days before yesterday", async () => {
  assert.deepEqual(expiredDays(["2026-12-05/", "2026-12-06", "2026-12-07", "notes", "2026-11-30"], noon), ["2026-12-05", "2026-11-30"]);

  const store = memoryStore({
    "2026-12-04/203.0.113.9": "200",
    "2026-12-05/203.0.113.9": "7",
    "2026-12-05/198.51.100.2": "1",
    "2026-12-06/203.0.113.9": "4",
    "2026-12-07/203.0.113.9": "2",
    "notes/keep": "x",
  });
  assert.deepEqual(await removeExpiredCounters(store, { now: () => noon }), { removed: 3, finished: true });
  assert.deepEqual([...store.values.keys()].sort(), ["2026-12-06/203.0.113.9", "2026-12-07/203.0.113.9", "notes/keep"]);
});

test("cleanup stops at its deadline and leaves the rest for the next run", async () => {
  const store = memoryStore(Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`2026-12-01/198.51.100.${index}`, "1"])));
  let time = noon;
  const original = store.delete.bind(store);
  store.delete = async key => { time += 1; return original(key); };
  const result = await removeExpiredCounters(store, { now: () => time, deadline: noon + 30 });
  assert.deepEqual(result, { removed: 50, finished: false });
  assert.equal(store.values.size, 10);
});
