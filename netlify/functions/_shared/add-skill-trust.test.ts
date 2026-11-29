import assert from "node:assert/strict";
import test from "node:test";
import { addSkillTrust, creatorIndex, creatorOf, type TrustDependencies } from "./add-skill-trust.js";
import { contentKey } from "./catalog-content-index.js";

const tree = "a".repeat(40);
const skillMd = "b".repeat(40);
const skill = { repo: "someone/fork", folder: "skills/pdf", treeSha: tree, skillMdSha: skillMd };

const deps = (overrides: Partial<TrustDependencies> = {}): TrustDependencies => ({
  readIndex: async (keys) => keys.includes(contentKey(skillMd)) ? { [contentKey(skillMd)]: { ids: ["acme/skills:pdf"] } } : {},
  loadDetails: async (ids) => new Map(ids.map((id) => [id, { id, name: "PDF", author: "acme", treeSha: tree }])),
  loadBadges: async () => ({ generatedAt: "", skills: { "acme/skills:pdf": { badge: "no_issues", treeSha: tree, reviewedAt: null } } }),
  loadUrls: async () => new Map([["acme/skills:pdf", "/library/acme/skills/pdf/"]]),
  creators: creatorIndex({ creators: [
    { handle: "stripe", roles: ["vendor"], featured: true, aliases: ["stripe-samples"] },
    { handle: "kieran", roles: ["creator"], featured: true, aliases: ["someorg"] },
    { handle: "jane", roles: ["creator"], featured: true },
    { handle: "watched", watch: true },
  ] }),
  ...overrides,
});

test("a company's own GitHub account is official, a featured creator is featured, anyone else is neither", () => {
  const index = deps().creators!;
  assert.deepEqual(creatorOf("Stripe/agent-toolkit", index), { handle: "stripe", kind: "official" });
  // An alias may be another account, so only the handle itself counts.
  assert.equal(creatorOf("stripe-samples/x", index), null);
  assert.equal(creatorOf("someorg/x", index), null);
  assert.deepEqual(creatorOf("jane/skills", index), { handle: "jane", kind: "featured" });
  assert.equal(creatorOf("watched/skills", index), null);
  assert.equal(creatorOf("stripe-fan/skills", index), null);
  assert.equal(creatorOf("", index), null);
});

test("a fork with the library's files shows that skill and our review of exactly those files", async () => {
  assert.deepEqual(await addSkillTrust(skill, deps()), {
    creator: null,
    library: { id: "acme/skills:pdf", name: "PDF", author: "acme", url: "https://omgskills.com/library/acme/skills/pdf/",
      sameFiles: true, review: "no_issues" },
  });
  // The repo GitHub answers under now decides the account.
  assert.equal((await addSkillTrust({ ...skill, fullName: "jane/fork" }, deps())).creator?.kind, "featured");
});

test("only the SKILL.md matching: same instructions, other files differ, and no review shown", async () => {
  const other = { ...skill, treeSha: "c".repeat(40) };
  const { library } = await addSkillTrust(other, deps());
  assert.equal(library?.sameFiles, false);
  assert.equal(library?.review, null);
});

test("nothing that can't be read is shown, and a not-reviewed version never shows as reviewed", async () => {
  const failing = async () => { throw new Error("down"); };
  assert.deepEqual(await addSkillTrust(skill, deps({ readIndex: failing })), { creator: null, library: null });
  assert.equal((await addSkillTrust(skill, deps({ loadDetails: failing }))).library, null);
  const noBadges = await addSkillTrust(skill, deps({ loadBadges: failing, loadUrls: failing }));
  assert.deepEqual([noBadges.library?.review, noBadges.library?.url], [null, null]);
  const notReviewed = await addSkillTrust(skill, deps({ loadBadges: async () => ({ generatedAt: "",
    skills: { "acme/skills:pdf": { badge: "not_reviewed", treeSha: tree, reviewedAt: null } } }) }));
  assert.equal(notReviewed.library?.review, null);
  assert.equal((await addSkillTrust({ ...skill, skillMdSha: "d".repeat(40) }, deps())).library, null);
});

test("the library lookup stops when its time is up, and is skipped with too little left", async () => {
  const slow = deps({ readIndex: () => new Promise(() => {}) });
  const started = Date.now();
  assert.equal((await addSkillTrust(skill, slow, 300)).library, null);
  assert.ok(Date.now() - started < 1_000);
  let asked = false;
  assert.equal((await addSkillTrust(skill, deps({ readIndex: async () => { asked = true; return {}; } }), 100)).library, null);
  assert.equal(asked, false);
});

test("the real creator list loads, with Anthropic as official", () => {
  assert.equal(creatorOf("anthropics/skills")?.kind, "official");
});
