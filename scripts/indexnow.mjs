// IndexNow tells Bing (and the search engines that share it, which ChatGPT search reads) which
// pages are new or changed, so they are crawled right after a deploy instead of whenever Bing
// next reads the sitemap. The key is public by design: IndexNow checks that the site serves it
// at /<key>.txt (site/5fd383a2ae3221367101fb49b6c0e5ef.txt).

export const INDEXNOW_KEY = "5fd383a2ae3221367101fb49b6c0e5ef";
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
const SITEMAP_PATHS = ["/sitemap.xml", "/sitemap-groups.xml"];
const MAX_URLS_PER_REQUEST = 10_000;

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

// The live sitemaps as one map. A sitemap that fails to load is left out; if none load, null.
export async function fetchSitemaps({ fetchImpl, origin }) {
  const entries = new Map();
  let loaded = 0;
  for (const sitemapPath of SITEMAP_PATHS) {
    try {
      const response = await fetchImpl(`${origin}${sitemapPath}`, { headers: { "Cache-Control": "no-cache" } });
      if (!response.ok) continue;
      for (const [url, lastmod] of sitemapEntries(await response.text())) entries.set(url, lastmod);
      loaded += 1;
    } catch {
      // Left out; the other sitemap may still load.
    }
  }
  return loaded ? entries : null;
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
