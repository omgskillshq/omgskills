// IndexNow tells Bing (and the search engines that share it, which ChatGPT search reads) which
// pages are new or changed, so they are crawled right after a deploy instead of whenever Bing
// next reads the sitemap. The key is public by design: IndexNow checks that the site serves it
// at /<key>.txt (site/5fd383a2ae3221367101fb49b6c0e5ef.txt).

export const INDEXNOW_KEY = "5fd383a2ae3221367101fb49b6c0e5ef";
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
// The library sitemap only. It changes only with a deploy, so before/after shows what this deploy
// added. (Set pages come from the database between deploys, so a deploy diff would miss them.)
const SITEMAP_PATH = "/sitemap.xml";
const MAX_URLS_PER_REQUEST = 10_000;
const MAX_CHILD_SITEMAPS = 50;
const REQUEST_TIMEOUT_MS = 15_000;

function decodeXml(value) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// Map of page URL -> lastmod ("" when the sitemap gives none).
export function sitemapEntries(xml) {
  const entries = new Map();
  for (const match of String(xml || "").matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = match[1].match(/<loc>([\s\S]*?)<\/loc>/)?.[1];
    if (!loc) continue;
    const lastmod = match[1].match(/<lastmod>([\s\S]*?)<\/lastmod>/)?.[1] || "";
    entries.set(decodeXml(loc.trim()), decodeXml(lastmod.trim()));
  }
  return entries;
}

// Pages that are new, or whose lastmod moved, since the previous sitemap.
export function changedUrls(before, after, origin) {
  const host = new URL(origin).host;
  const urls = [];
  for (const [url, lastmod] of after) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.host !== host) continue;
    if (!before.has(url) || before.get(url) !== lastmod) urls.push(url);
  }
  return urls;
}

// Child sitemaps on this site, when the sitemap is an index (the build splits past 10,000 pages).
export function sitemapIndexLocations(xml, origin) {
  const host = new URL(origin).host;
  const locations = [];
  for (const match of String(xml || "").matchAll(/<sitemap>([\s\S]*?)<\/sitemap>/g)) {
    const loc = match[1].match(/<loc>([\s\S]*?)<\/loc>/)?.[1];
    if (!loc) continue;
    try {
      const url = new URL(decodeXml(loc.trim()));
      if (url.host === host) locations.push(url.href);
    } catch {
      // Not a URL; skipped.
    }
  }
  return locations.slice(0, MAX_CHILD_SITEMAPS);
}

async function fetchText(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
}

// The live library sitemap as one map, or null unless every part of it loaded: a partial read
// would make the rest look new and resend thousands of pages.
export async function fetchSitemaps({ fetchImpl, origin }) {
  try {
    const xml = await fetchText(fetchImpl, `${origin}${SITEMAP_PATH}`);
    const children = /<sitemapindex[\s>]/.test(xml) ? sitemapIndexLocations(xml, origin) : null;
    const parts = children ? [] : [xml];
    for (const child of children || []) parts.push(await fetchText(fetchImpl, child));
    const entries = new Map();
    for (const part of parts) {
      for (const [url, lastmod] of sitemapEntries(part)) entries.set(url, lastmod);
    }
    return entries.size ? entries : null;
  } catch {
    return null;
  }
}

export async function submitUrls({ fetchImpl, origin, urls }) {
  const host = new URL(origin).host;
  let submitted = 0;
  for (let start = 0; start < urls.length; start += MAX_URLS_PER_REQUEST) {
    const urlList = urls.slice(start, start + MAX_URLS_PER_REQUEST);
    const response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: `${origin}/${INDEXNOW_KEY}.txt`, urlList }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 200 and 202 both mean accepted.
    if (response.status !== 200 && response.status !== 202) {
      throw new Error(`IndexNow answered ${response.status}`);
    }
    submitted += urlList.length;
  }
  return submitted;
}

// Used by the production deploy: snapshot() before publishing, submit(snapshot) once the new
// deploy is verified. Never throws: search notification must not fail or block a deploy.
export function indexNowNotifier({ fetchImpl = fetch, origin = "https://omgskills.com" } = {}) {
  return {
    async snapshot() {
      return fetchSitemaps({ fetchImpl, origin });
    },
    async submit(before) {
      try {
        if (!before) return { status: "skipped", reason: "no sitemap from before the deploy" };
        const after = await fetchSitemaps({ fetchImpl, origin });
        if (!after) return { status: "skipped", reason: "the new sitemap did not load" };
        const urls = changedUrls(before, after, origin);
        if (!urls.length) return { status: "nothing-changed", submitted: 0 };
        const submitted = await submitUrls({ fetchImpl, origin, urls });
        return { status: "submitted", submitted };
      } catch (error) {
        return { status: "failed", error: String(error?.message || error).slice(0, 200) };
      }
    },
  };
}
