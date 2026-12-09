import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appDomainRedirects, myDomainRedirects, myDomainServerPaths } from "./portal-redirects.mjs";

function destination(url, rules = appDomainRedirects) {
  for (const rule of rules) {
    const [from, to, status] = rule.trim().split(/\s+/);
    const pattern = from.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.*)");
    const match = url.match(new RegExp(`^${pattern}$`));
    if (match) return { to: to.replace(":splat", match[1] || ""), status };
  }
  return null;
}

test("public catalog exceptions win before the app fallback on both schemes", () => {
  for (const scheme of ["http", "https"]) {
    for (const path of ["/mcp", "/mcp/health", "/data/crawl4/manifest.json", "/data/crawl4/collections-a123.json", "/data/v2/manifest.json", "/data/v2/collections-abc123.json", "/catalog-skill-urls.json", "/api/public/skill-readme"]) {
      assert.deepEqual(destination(`${scheme}://app.omgskills.com${path}`), {
        to: `https://omgskills.com${path}`, status: "200!"
      });
    }
  }
});

test("every other app.omgskills.com address moves to the same place under omgskills.com/app/", () => {
  for (const scheme of ["http", "https"]) {
    const cases = { "/": "/app/", "/sets": "/app/sets", "/groups/abc": "/app/groups/abc", "/app/connect": "/app/connect", "/app/": "/app/", "/app": "/app/", "/u/owner/sets/test": "/u/owner/sets/test" };
    for (const [path, to] of Object.entries(cases)) {
      assert.deepEqual(destination(`${scheme}://app.omgskills.com${path}`), { to: `https://omgskills.com${to}`, status: "301!" });
    }
  }
});

test("exceptions do not forward private APIs, protected health, or other hosts", () => {
  for (const path of ["/api/portal/groups", "/data/health.json", "/health/check", "/mcpx", "/mcp/private", "/data/crawl40/manifest.json"]) {
    assert.equal(destination(`https://app.omgskills.com${path}`).status, "301!");
  }
  assert.equal(destination("https://omgskills.com/mcp"), null);
  assert.equal(destination("https://example.test/mcp"), null);
});

test("combined build uses the tested rules before other redirects", async () => {
  const source = await readFile(new URL("./build-netlify-site.mjs", import.meta.url), "utf8");
  assert.match(source, /import \{ appDomainRedirects, myDomainRedirects \} from "\.\/portal-redirects\.mjs"/);
  assert.ok(source.indexOf("...myDomainRedirects,") < source.indexOf("webLibraryRedirects.trim()"));
  assert.ok(source.indexOf("...appDomainRedirects,") < source.indexOf("webLibraryRedirects.trim()"));
});

test("my.omgskills.com is the My skills server; anything else on it moves to omgskills.com", () => {
  assert.deepEqual(destination("https://my.omgskills.com/", myDomainRedirects), { to: "/my/mcp", status: "200!" });
  // Forced rules run before functions, so every server path must pass through before the catch-all.
  for (const path of myDomainServerPaths) {
    assert.deepEqual(destination(`https://my.omgskills.com${path}`, myDomainRedirects), { to: path, status: "200!" }, path);
  }
  assert.deepEqual(destination("http://my.omgskills.com/", myDomainRedirects), { to: "https://my.omgskills.com/", status: "301!" });
  assert.deepEqual(destination("http://my.omgskills.com/.well-known/oauth-protected-resource", myDomainRedirects),
    { to: "https://my.omgskills.com/.well-known/oauth-protected-resource", status: "301!" });
  for (const path of ["/app/", "/library/openai/", "/my/mcpx", "/.well-known/openid-configuration", "/api/portal/me"]) {
    assert.deepEqual(destination(`https://my.omgskills.com${path}`, myDomainRedirects), { to: `https://omgskills.com${path}`, status: "301!" }, path);
  }
  assert.equal(destination("https://omgskills.com/", myDomainRedirects), null);
});

test("my.omgskills.com passes through exactly the paths the My skills function serves", async () => {
  const source = await readFile(new URL("../netlify/functions/library-mcp.mts", import.meta.url), "utf8");
  const config = source.slice(source.indexOf("export const config"));
  const paths = [...config.slice(0, config.indexOf("]")).matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...myDomainServerPaths].sort(), paths.sort());
});
