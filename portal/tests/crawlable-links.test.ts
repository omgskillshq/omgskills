import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { AppLink } from "../src/app/unified/AppLink";
import { initialNavigation, publicPageHref, type CatalogDisplay, type Navigation } from "../src/app/unified/model";
import { skillPathForId } from "../../scripts/web-library-skill-urls.mjs";

const nav = (value: Partial<Navigation>): Navigation => ({ ...initialNavigation, view: "discover", ...value });

test("public places link to the site's own pages, in the form the site writes them", () => {
  assert.equal(publicPageHref(nav({})), "/library/");
  assert.equal(publicPageHref(nav({ view: "developers" })), "/developers/");
  assert.equal(publicPageHref(nav({ view: "creator", id: "Figma" })), "/library/figma/");
  assert.equal(publicPageHref(nav({ view: "collection", id: "Design Systems" })), "/collections/design-systems/");
  for (const id of ["AgriciDaniel/claude-seo:seo-audit", "owner/.claude:skills/x", "@scope/repo:a:b", "anthropics/skills:skill-creator"]) {
    assert.equal(publicPageHref(nav({ selected: `catalog:${id}` })), skillPathForId(id), id);
  }
  // A skill opened from a search or a sorted list still links to the skill's own page.
  assert.equal(publicPageHref(nav({ query: "seo", sort: "stars", selected: "catalog:AgriciDaniel/claude-seo:seo-audit" })),
    "/library/agricidaniel/claude-seo/seo-audit/");
  // A skill opened from a creator page still links to the skill's own page.
  assert.equal(publicPageHref(nav({ view: "creator", id: "figma", selected: "catalog:figma/mcp:figma-use" })), "/library/figma/mcp/figma-use/");
});

test("places without their own page get no site address", () => {
  for (const value of [
    { query: "design" }, { view: "top" as const }, { view: "creators" as const }, { view: "collections" as const },
    { view: "data" as const }, { view: "creators" as const, id: "companies" }, { view: "category" as const, id: "React" },
    { selected: "synced:abc" }, { source: "personal" as const }, { view: "all" as const }, { view: "set" as const, id: "x" },
    { view: "creator" as const, id: "trending" }, { view: "creator" as const, id: "" }, { sort: "stars" as const },
  ]) assert.equal(publicPageHref(nav(value)), null, JSON.stringify(value));
});

test("a link opens a new tab on modifier clicks and moves inside the app on a plain click", () => {
  let moved = 0;
  const link = AppLink({ href: "/library/figma/", onActivate: () => { moved++; }, className: "ua-creator", children: "Figma" });
  assert.equal(link.type, "a");
  assert.equal(link.props.href, "/library/figma/");
  let prevented = 0;
  const click = (extra: object) => link.props.onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    preventDefault: () => { prevented++; }, ...extra });
  click({});
  assert.deepEqual([moved, prevented], [1, 1]);
  for (const extra of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) click(extra);
  assert.deepEqual([moved, prevented], [1, 1]);
  const button = AppLink({ href: null, onActivate: () => { moved++; }, children: "Figma" });
  assert.equal(button.type, "button");
  assert.equal(button.props.type, "button");
});

test("the signed-out library renders real links to creators, collections and skills", async () => {
  const result = await build({ entryPoints: [fileURLToPath(new URL("../src/app/unified/UnifiedApp.tsx", import.meta.url))],
    bundle: true, write: false, platform: "node", format: "cjs", packages: "external", jsx: "automatic", loader: { ".css": "empty" } });
  const module = { exports: {} as { UnifiedApp: Parameters<typeof createElement>[0] } };
  new Function("require", "module", "exports", result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => ({ matches: true }) } });
    const catalog: CatalogDisplay = {
      skills: [{ id: "figma/mcp:figma-use", name: "Figma use", description: "Use Figma", author: "figma", githubUrl: "https://github.com/figma/mcp", tags: [] }],
      collections: [{ id: "design", name: "Design", description: "Design skills", skillIds: ["figma/mcp:figma-use"] }],
      creators: [{ handle: "figma", name: "Figma", tagline: "Design", isCompany: true }, { handle: "mattpocock", name: "Matt Pocock", tagline: "TS" }],
      categories: [], trendingIds: ["figma/mcp:figma-use"],
    };
    const data = { skills: [], sets: [], devices: [], profile: { name: "", email: "", handle: "", published: false, publicUrl: null }, privateSourceConnected: null };
    const noOp = () => {};
    const render = (value: Navigation, linkHref?: (next: Navigation) => string | null) => renderToStaticMarkup(createElement(module.exports.UnifiedApp, {
      data, catalog, nav: value, linkHref, signedIn: false, state: "ready", navigate: noOp, onSession: noOp, onFavorite: noOp,
      onCreateSet: noOp, onMembership: noOp, onVisibility: noOp, retry: noOp }));
    const links = (markup: string) => [...markup.matchAll(/<a [^>]*href="(\/[^"]*)"/g)].map(match => match[1]);
    const linkHref = (next: Navigation) => publicPageHref(next) ?? `/app/${next.view}/`;
    const library = links(render(nav({}), linkHref));
    for (const href of ["/library/", "/library/figma/", "/library/mattpocock/", "/collections/design/", "/library/figma/mcp/figma-use/", "/developers/"]) {
      assert.ok(library.includes(href), href);
    }
    // Hosts without addresses (previews, tests) keep buttons.
    assert.deepEqual(links(render(nav({}))).filter(href => !["/developers/", "/download"].includes(href)), []);
    const creator = render(nav({ view: "creator", id: "figma" }), linkHref);
    assert.ok(links(creator).includes("/library/figma/mcp/figma-use/"));
    assert.match(creator, /<h1>Figma<\/h1>/);
    // The library page says what it is; Today still shows.
    assert.match(render(nav({}), linkHref), /<h1><span class="ua-visually-hidden">Agent skills for Claude &amp; Codex: <\/span>Today<\/h1>/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("the live app passes real addresses, and the skill name is the page's main heading", () => {
  const session = readFileSync(new URL("../src/integration/unified/Session.tsx", import.meta.url), "utf8");
  assert.match(session, /linkHref=\{linkHref\}/);
  assert.match(session, /const linkHref = \(next: Navigation\) => publicPageHref\(next\)/);
  const app = readFileSync(new URL("../src/app/unified/UnifiedApp.tsx", import.meta.url), "utf8");
  assert.match(app, /const BannerTitle = nav\.selected \? "h2" : "h1";/);
  // On phones the skill title sits beside the avatar and clear of the close buttons, as an h1 too.
  const styles = readFileSync(new URL("../src/app/unified/unified.css", import.meta.url), "utf8");
  assert.ok(styles.includes(".ua-detail-heading .ua-detail-heading-copy > :is(h1, h2) {"));
  assert.ok(styles.includes(".ua-detail-heading :is(h1, h2) { grid-column: 2; grid-row: 1; }"));
  assert.doesNotMatch(styles, /\.ua-detail-heading[^{]*\bh2\s*\{/);
});
