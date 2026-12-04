import assert from "node:assert/strict";
import test from "node:test";
import type { Context } from "@netlify/functions";
import type { GroupAccessClient } from "./group-access.js";
import type { GroupManifestView } from "./group-manifest-adapters.js";
import {
  publicSkillgroupPage,
  type PublicSkillgroupPageDependencies,
} from "../public-skillgroup-page.mjs";

const context = {
  deploy: { context: "production" },
  params: {},
} as Context;

function result(rows: any[]) {
  return { rows, rowCount: rows.length } as any;
}

function sequenceClient(rowsByQuery: any[][]): GroupAccessClient {
  let index = 0;
  return {
    async query() {
      const rows = rowsByQuery[index++];
      assert.notEqual(rows, undefined, `unexpected query ${index}`);
      return result(rows);
    },
  };
}

function manifestView(): GroupManifestView {
  return {
    manifest: {
      type: "omgskills.skill_group",
      version: 2,
      group: {
        id: "group-id",
        name: "Design tools",
        description: "A focused set of design skills.",
        slug: "design-tools",
        revision: 4,
      },
      items: [{
        id: "item-id",
        kind: "catalog",
        position: 0,
        name: "Design skill",
        description: "Design useful interfaces.",
        note: null,
        installability: { status: "metadata_only", reason: "release_unavailable" },
      }],
    },
    linkHints: new Map([[
      "item-id",
      { catalogSkillId: "owner/repo:design", githubUrl: null, isLocalOnly: false },
    ]]),
  };
}

function dependencies(
  rowsByQuery: any[][],
  loadPublicGroupManifest: PublicSkillgroupPageDependencies["loadPublicGroupManifest"] = async () => manifestView()
): PublicSkillgroupPageDependencies {
  return {
    pool: sequenceClient(rowsByQuery),
    loadPublicGroupManifest,
    async loadCatalogSkillUrls() {
      return new Map([["owner/repo:design", "/library/owner/repo/design/"]]);
    },
    async loadCatalogSkillDetails(ids) {
      return new Map(ids.filter(id => id === "owner/repo:nopage").map(id => [id, { id, name: "nopage", author: "owner",
        treeSha: null, description: "From the library.", githubUrl: "https://github.com/owner/repo/tree/main/nopage" }]));
    },
    async recordAnalytics() {},
    skillGroupsEnabled: false,
  };
}

const publishedUser = {
  id: "user-id",
  handle: "jon",
  displayName: "Jon",
  profilePublished: true,
};

test("renders a public group with canonical metadata and no premature install action", async () => {
  const response = await publicSkillgroupPage(
    new Request("https://omgskills.com/u/jon/sets/design-tools"),
    context,
    dependencies([[publishedUser]])
  );
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /^public/);
  assert.match(body, /<title>Design tools by Jon \| omgskills<\/title>/);
  assert.match(body, /<link rel="canonical" href="https:\/\/omgskills\.com\/u\/jon\/sets\/design-tools">/);
  assert.match(body, /<meta property="og:title"/);
  assert.doesNotMatch(body, /noindex/);
  assert.doesNotMatch(body, /omgskills:\/\/group|Install (all|group)|Open in omgskills/i);
});

test("renders the canonical app install link only when Skill Groups are enabled", async () => {
  const deps = dependencies([[publishedUser]]);
  deps.skillGroupsEnabled = true;
  const response = await publicSkillgroupPage(
    new Request("https://omgskills.com/u/jon/sets/design-tools"),
    context,
    deps
  );
  const body = await response.text();

  assert.match(
    body,
    /href="omgskills:\/\/group\?url=https%3A%2F%2Fomgskills\.com%2Fu%2Fjon%2Fsets%2Fdesign-tools"/
  );
  assert.match(body, />Install in omgskills<\/a>/);
  assert.match(body, /<code>npx omgskills add https:\/\/omgskills\.com\/u\/jon\/sets\/design-tools<\/code>/);
});

test("redirects compatibility and trailing-slash routes to the canonical group URL", async () => {
  for (const path of [
    "/u/jon/design-tools",
    "/profiles/jon/sets/design-tools",
    "/u/jon/sets/design-tools/",
  ]) {
    const response = await publicSkillgroupPage(
      new Request(`https://omgskills.com${path}`),
      context,
      dependencies([])
    );
    assert.equal(response.status, 301);
    assert.equal(
      response.headers.get("location"),
      "https://omgskills.com/u/jon/sets/design-tools"
    );
  }
});

test("hides private, restricted, disabled, and unpublished-profile groups", async (t) => {
  for (const label of ["private", "restricted", "disabled"] as const) {
    await t.test(label, async () => {
      const response = await publicSkillgroupPage(
        new Request("https://omgskills.com/u/jon/sets/design-tools"),
        context,
        dependencies([[publishedUser]], async () => {
          throw new Response("Group not found", { status: 404 });
        })
      );
      const body = await response.text();
      assert.equal(response.status, 404);
      assert.match(body, /Not found/);
      assert.doesNotMatch(body, /Design tools/);
      assert.match(body, /noindex,follow/);
    });
  }

  await t.test("unpublished profile", async () => {
    const response = await publicSkillgroupPage(
      new Request("https://omgskills.com/u/jon/sets/design-tools"),
      context,
      dependencies([[{ ...publishedUser, profilePublished: false }]])
    );
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /profile is private/i);
  });
});

test("keeps a private profile generic and out of search", async () => {
  const response = await publicSkillgroupPage(
    new Request("https://omgskills.com/u/jon"),
    context,
    dependencies([[{ ...publishedUser, profilePublished: false }]])
  );
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /This profile is private/);
  assert.match(body, /noindex,follow/);
});

test("a skill from the owner's Mac installing the library's release reads as that library skill", async () => {
  const view = manifestView();
  view.manifest.items.push({ id: "mac-item", kind: "synced", position: 1, name: "nopage", description: null, note: null,
    installability: { status: "installable", source: { id: "s", kind: "catalog", catalogSkillId: "owner/repo:nopage", normalizedRoot: "nopage" },
      release: { id: "r", commitSha: "1".repeat(40), treeSha: "2".repeat(40), skillMdSha: "3".repeat(40) } } } as never);
  // The public hint names the library skill, not the owner's git remote.
  const linked = { ...view, linkHints: new Map([...view.linkHints,
    ["mac-item", { catalogSkillId: "owner/repo:nopage", githubUrl: null, isLocalOnly: false }]]) };
  const body = await (await publicSkillgroupPage(new Request("https://omgskills.com/u/jon/sets/design-tools"), context,
    dependencies([[publishedUser]], async () => linked))).text();
  assert.match(body, /From the library\./);
  assert.match(body, /itemId=mac-item&url=https%3A%2F%2Fgithub\.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fnopage">GitHub</);
});

test("a library skill without a skill page shows the library's description and GitHub link", async () => {
  const view = manifestView();
  view.manifest.items.push({ id: "nopage-item", kind: "catalog", position: 1, name: "nopage", description: null, note: null,
    installability: { status: "metadata_only", reason: "release_unavailable" } } as never);
  const linked = { ...view, linkHints: new Map([...view.linkHints,
    ["nopage-item", { catalogSkillId: "owner/repo:nopage", githubUrl: null, isLocalOnly: false }]]) };
  const response = await publicSkillgroupPage(new Request("https://omgskills.com/u/jon/sets/design-tools"), context,
    dependencies([[publishedUser]], async () => linked));
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.match(body, /From the library\./);
  assert.match(body, /skill-open\?itemId=nopage-item&url=https%3A%2F%2Fgithub\.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fnopage">GitHub</);
  assert.doesNotMatch(body, /Metadata only|Catalog skill/);
});
