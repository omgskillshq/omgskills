import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { add, list, remove, update } from "../dist/commands.js";
import { loadCredential, signIn, signOut } from "../dist/auth.js";
import { parseArgs } from "../dist/index.js";
import { chooseFolder, skillMdName } from "../dist/install.js";
import { memoryOutput } from "../dist/output.js";
import { fetchGitHubPackage, parsePackageNdjson } from "../dist/packages.js";
import { parseAddInput } from "../dist/resolve.js";
import { VERSION } from "../dist/version.js";
import { fakeNetwork, github, json, makeSkill, ndjson, ORIGIN, sandbox } from "../testing/helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ctx = (out = memoryOutput(), extra = {}) => ({ out, agents: null, project: null, ...extra });

test("the version matches package.json, and the package check is the server's own", () => {
  const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8"));
  assert.equal(VERSION, pkg.version);
  const server = path.join(here, "..", "..", "netlify", "functions", "_shared", "skill-package.ts");
  if (existsSync(server)) {
    assert.equal(readFileSync(path.join(here, "..", "src", "skill-package.ts"), "utf8"), readFileSync(server, "utf8"),
      "cli/src/skill-package.ts must stay a copy of netlify/functions/_shared/skill-package.ts");
  }
});

test("reads what add was given: Set links, library links and IDs, names", async () => {
  await sandbox();
  assert.deepEqual(parseAddInput("https://omgskills.test/u/Jon/sets/Favorites"), { kind: "set", handle: "jon", slug: "favorites" });
  assert.deepEqual(parseAddInput("omgskills.test/u/jon/favorites"), { kind: "set", handle: "jon", slug: "favorites" });
  assert.deepEqual(parseAddInput("https://omgskills.test/library/anthropics/skills/pdf"), { kind: "library", page: "/library/anthropics/skills/pdf/" });
  assert.deepEqual(parseAddInput("anthropics/skills:skills/pdf"), { kind: "library", id: "anthropics/skills:skills/pdf" });
  assert.deepEqual(parseAddInput("my-skill"), { kind: "name", name: "my-skill" });
  assert.equal(parseAddInput("https://evil.example/u/jon/sets/x").kind, "invalid");
  assert.equal(parseAddInput("https://omgskills.test/app/settings").kind, "invalid");
  assert.deepEqual(parseArgs(["add", "x", "--agent", "codex,cursor", "--project"]),
    { command: "add", args: ["x"], agents: "codex,cursor", project: true, help: false, version: false });
});

test("folder names come from SKILL.md, made safe", () => {
  const skill = makeSkill({ "SKILL.md": "---\nname: pdf-tools\ndescription: x\n---\nbody" });
  assert.equal(skillMdName({ entries: skill.entries }), "pdf-tools");
  assert.equal(chooseFolder("../evil", "My Cool Skill!"), "evil");
  assert.equal(chooseFolder(null, "My Cool Skill!"), "my-cool-skill");
  assert.equal(chooseFolder("con"), "skill");
});

test("GitHub downloads are checked file by file against the pinned version", async () => {
  await sandbox();
  const skill = makeSkill({ "SKILL.md": "---\nname: a\n---\n", "scripts/run.sh": "echo hi\n" });
  const network = fakeNetwork();
  github(network.routes, "acme/skills", "skills/a", skill);
  const result = await fetchGitHubPackage("acme/skills", "skills/a", skill.coordinates);
  assert.deepEqual(result.entries.map((entry) => entry.path).sort(), ["SKILL.md", "scripts/run.sh"]);

  github(network.routes, "acme/skills", "skills/a", skill, { tamper: { "scripts/run.sh": "rm -rf ~\n" } });
  await assert.rejects(fetchGitHubPackage("acme/skills", "skills/a", skill.coordinates), /blob_sha_mismatch/);

  // A listing that doesn't add up to the pinned tree is refused before anything downloads.
  const other = makeSkill({ "SKILL.md": "---\nname: b\n---\n" });
  network.routes[`GET https://api.github.com/repos/acme/skills/git/trees/${skill.coordinates.treeSha}?recursive=1`] = () => json({
    sha: skill.coordinates.treeSha, truncated: false,
    tree: other.entries.map((entry) => ({ path: entry.path, mode: entry.mode, type: "blob", sha: entry.blobSha, size: entry.byteSize }))
  });
  const before = network.calls.length;
  await assert.rejects(fetchGitHubPackage("acme/skills", "skills/a", skill.coordinates), /tree_sha_mismatch/);
  assert.equal(network.calls.length, before + 1);

  await assert.rejects(fetchGitHubPackage("acme/skills", "../x", skill.coordinates), /look wrong/);
});

test("streamed packages must be complete and match", () => {
  const skill = makeSkill({ "SKILL.md": "---\nname: a\n---\n" });
  const good = Buffer.from(ndjson(skill));
  assert.equal(parsePackageNdjson(good, skill.coordinates).entries.length, 1);
  assert.throws(() => parsePackageNdjson(Buffer.from(ndjson(skill).replace('{"type":"end"}\n', "")), skill.coordinates), /incomplete/);
  const other = makeSkill({ "SKILL.md": "---\nname: b\n---\n" });
  assert.throws(() => parsePackageNdjson(good, other.coordinates), /mismatch/);
});

function setManifest(items, revision = 1) {
  return {
    type: "omgskills.skill_group", version: 2,
    group: { id: "g", name: "Team kit", description: null, slug: "kit", revision },
    items: items.map((item, position) => ({ position, description: null, note: null, ...item }))
  };
}

function catalogItem(id, skill, catalogSkillId, root) {
  return {
    id, kind: "catalog", name: id,
    installability: { status: "installable", source: { id: `src-${id}`, kind: "catalog", catalogSkillId, normalizedRoot: root }, release: { id: `rel-${id}`, ...skill.coordinates } }
  };
}

test("a public Set installs into every agent found, keeps changes, follows updates and removals", async () => {
  const { home } = await sandbox();
  const alpha = makeSkill({ "SKILL.md": "---\nname: alpha\n---\nv1" });
  const beta = makeSkill({ "SKILL.md": "---\nname: beta\n---\nv1" });
  const network = fakeNetwork();
  github(network.routes, "acme/skills", "skills/alpha", alpha);
  github(network.routes, "acme/skills", "skills/beta", beta);
  const manifestUrl = `GET ${ORIGIN}/api/public/groups/jon/kit/manifest`;
  network.routes[manifestUrl] = () => json(setManifest([
    catalogItem("alpha", alpha, "acme/skills:skills/alpha", "skills/alpha"),
    catalogItem("beta", beta, "acme/skills:skills/beta", "skills/beta"),
    { id: "gone", kind: "synced", name: "gone", installability: { status: "metadata_only", reason: "synced_local_only" } }
  ]));

  const out = memoryOutput();
  assert.equal(await add(ctx(out), `${ORIGIN}/u/jon/sets/kit`), 0);
  for (const agent of [".claude", ".codex"]) {
    assert.match(await readFile(path.join(home, agent, "skills", "alpha", "SKILL.md"), "utf8"), /v1/);
    assert.ok(existsSync(path.join(home, agent, "skills", "beta", "SKILL.md")));
  }
  assert.ok(out.lines.some((line) => /gone: can't be installed/.test(line)));

  // The person edits alpha in Codex; the Set gets a new alpha and drops beta.
  await appendFile(path.join(home, ".codex", "skills", "alpha", "SKILL.md"), "\nmy notes");
  const alpha2 = makeSkill({ "SKILL.md": "---\nname: alpha\n---\nv2" });
  github(network.routes, "acme/skills", "skills/alpha", alpha2);
  network.routes[manifestUrl] = () => json(setManifest([catalogItem("alpha", alpha2, "acme/skills:skills/alpha", "skills/alpha")], 2));
  const later = memoryOutput();
  assert.equal(await update(ctx(later)), 0);
  assert.match(await readFile(path.join(home, ".claude", "skills", "alpha", "SKILL.md"), "utf8"), /v2/);
  assert.match(await readFile(path.join(home, ".codex", "skills", "alpha", "SKILL.md"), "utf8"), /v1\nmy notes/);
  assert.ok(later.lines.some((line) => /you changed it .*so we kept your version/.test(line)));
  assert.ok(!existsSync(path.join(home, ".claude", "skills", "beta")));

  const listed = memoryOutput();
  await list(ctx(listed));
  assert.ok(listed.lines.some((line) => /alpha \(you changed it\)/.test(line)));

  await remove(ctx(memoryOutput()), `${ORIGIN}/u/jon/sets/kit`);
  assert.ok(!existsSync(path.join(home, ".claude", "skills", "alpha")));
  assert.ok(existsSync(path.join(home, ".codex", "skills", "alpha")), "changed skills are left in place");
});

test("never writes over a folder omgskills didn't put there", async () => {
  const { home } = await sandbox([".claude"]);
  const skill = makeSkill({ "SKILL.md": "---\nname: pdf\n---\nours" });
  const network = fakeNetwork();
  github(network.routes, "acme/skills", "pdf", skill);
  network.routes[`GET ${ORIGIN}/api/catalog/install-record?id=acme%2Fskills%3Apdf`] = () => json({ found: true, skill: {
    id: "acme/skills:pdf", name: "pdf", description: "", github_url: "https://github.com/acme/skills", repo_slug: "acme/skills",
    skill_md_path: "pdf/SKILL.md", repo_commit_sha: skill.coordinates.commitSha, skill_tree_sha: skill.coordinates.treeSha,
    skill_md_sha: skill.coordinates.skillMdSha, install_target_name: "pdf" } });
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(home, ".claude", "skills", "pdf"), { recursive: true });
  await writeFile(path.join(home, ".claude", "skills", "pdf", "SKILL.md"), "theirs");
  const out = memoryOutput();
  await add(ctx(out), "acme/skills:pdf");
  assert.equal(await readFile(path.join(home, ".claude", "skills", "pdf", "SKILL.md"), "utf8"), "theirs");
  assert.ok(out.lines.some((line) => /already there and isn't from omgskills/.test(line)));
});

test("signs in with a short code, keeps the credential private, and signs in again when it's revoked", async () => {
  const { config } = await sandbox([".claude"]);
  const network = fakeNetwork();
  let polls = 0;
  let exchanges = 0;
  network.routes[`POST ${ORIGIN}/api/device/sign-in`] = ({ body }) => {
    assert.match(body.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(["macos", "windows", "linux", "other"].includes(body.platform));
    return json({ deviceCode: "login_x", userCode: "BCDF-GHJK", verificationUrl: `${ORIGIN}/app/terminal`,
      verificationUrlComplete: `${ORIGIN}/app/terminal?code=BCDF-GHJK`, expiresAt: new Date(Date.now() + 600_000).toISOString(), interval: 5 }, 201);
  };
  network.routes[`POST ${ORIGIN}/api/device/sign-in/poll`] = () => json(++polls % 2 ? { status: "pending", interval: 5 } : { status: "approved", pairingCode: "pair_1" });
  network.routes[`POST ${ORIGIN}/api/portal/sync-exchange`] = ({ body }) => {
    assert.equal(body.pairingCode, "pair_1");
    assert.match(body.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    exchanges += 1;
    return json({ credential: `cred_${exchanges}`, deviceId: "d", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), accountLabel: "jon@example.com", grantedScopes: ["sync:write"] });
  };
  const out = memoryOutput();
  await signIn(out);
  assert.ok(out.lines.some((line) => line.includes(`${ORIGIN}/app/terminal?code=BCDF-GHJK`)));
  assert.equal((await loadCredential()).credential, "cred_1");
  if (process.platform !== "win32") assert.equal(statSync(path.join(config, "credential.json")).mode & 0o777, 0o600);

  // My skills, with a credential removed on the web: signs in again once and carries on.
  const saved = makeSkill({ "SKILL.md": "---\nname: notes\n---\nmine" });
  network.routes[`GET ${ORIGIN}/api/portal/cloud-save`] = ({ headers }) => headers.Authorization === "Bearer cred_1"
    ? json({ error: "Unauthorized" }, 401)
    : json({ skills: [{ key: "notes", name: "notes", description: null, currentVersion: { id: "v1", ...saved.coordinates, savedAt: "", scan: { status: "clean" } } }] });
  network.routes[`GET ${ORIGIN}/api/portal/cloud-save/versions/v1/package`] = () => new Response(ndjson(saved));
  const added = memoryOutput();
  assert.equal(await add(ctx(added), "notes"), 0);
  assert.equal((await loadCredential()).credential, "cred_2");
  assert.ok(existsSync(path.join(process.env.OMGSKILLS_HOME, ".claude", "skills", "notes", "SKILL.md")));

  network.routes[`POST ${ORIGIN}/api/portal/device-revoke`] = ({ headers }) => {
    assert.equal(headers.Authorization, "Bearer cred_2");
    return json({ revoked: true });
  };
  assert.equal(await signOut(), "signed_out");
  assert.equal(await loadCredential(), null);
});

test("an invite-only Set signs in and installs private items; flagged ones wait", async () => {
  const { home } = await sandbox([".claude"]);
  const network = fakeNetwork();
  const secret = makeSkill({ "SKILL.md": "---\nname: secret\n---\nprivate" });
  const risky = makeSkill({ "SKILL.md": "---\nname: risky\n---\nx" });
  network.routes[`POST ${ORIGIN}/api/device/sign-in`] = () => json({ deviceCode: "login_x", userCode: "BCDF-GHJK", verificationUrl: `${ORIGIN}/app/terminal`,
    verificationUrlComplete: `${ORIGIN}/app/terminal?code=BCDF-GHJK`, expiresAt: new Date(Date.now() + 600_000).toISOString(), interval: 5 }, 201);
  network.routes[`POST ${ORIGIN}/api/device/sign-in/poll`] = () => json({ status: "approved", pairingCode: "pair_1" });
  network.routes[`POST ${ORIGIN}/api/portal/sync-exchange`] = () => json({ credential: "cred", deviceId: "d", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), accountLabel: "a", grantedScopes: [] });
  const privateItem = (id, skill, scan) => ({ id, kind: "synced", name: id, scan,
    installability: { status: "installable", source: { id: `src-${id}`, kind: "private_github" }, release: { id: `rel-${id}`, ...skill.coordinates } } });
  network.routes[`GET ${ORIGIN}/api/device/groups/jon/kit/manifest`] = () => json(setManifest([
    privateItem("secret", secret, { status: "clean" }), privateItem("risky", risky, { status: "flagged" })
  ]));
  network.routes[`GET ${ORIGIN}/api/portal/private-releases/rel-secret/package`] = () => new Response(ndjson(secret));
  const out = memoryOutput();
  assert.equal(await add(ctx(out), `${ORIGIN}/u/jon/sets/kit`), 0);
  assert.match(await readFile(path.join(home, ".claude", "skills", "secret", "SKILL.md"), "utf8"), /private/);
  assert.ok(!existsSync(path.join(home, ".claude", "skills", "risky")));
  assert.ok(out.lines.some((line) => /risky: waiting, the safety scan flagged/.test(line)));
  assert.ok(!network.calls.some((call) => call.url.includes("rel-risky")));
});

test("file names that mean something else on Windows are refused everywhere", async () => {
  const { requirePortablePaths } = await import("../dist/install.js");
  for (const bad of ["SKILL.md.", "SKILL.md ", "SKILL.md:x", "SKILL~1.MD", "nul", "aux.txt", "sub/con", "a|b"]) {
    assert.throws(() => requirePortablePaths({ entries: [{ path: bad }] }), /invalid_path/, bad);
  }
  assert.doesNotThrow(() => requirePortablePaths({ entries: [{ path: "SKILL.md" }, { path: "docs/console.md" }, { path: ".github/x.yml" }] }));
});

test("a public Set's private skills say how to get them; files a skill's scripts make aren't edits", async () => {
  const { home } = await sandbox([".claude"]);
  const alpha = makeSkill({ "SKILL.md": "---\nname: alpha\n---\nv1", "run.py": "print(1)" });
  const network = fakeNetwork();
  github(network.routes, "acme/skills", "alpha", alpha);
  network.routes[`GET ${ORIGIN}/api/public/groups/jon/kit/manifest`] = () => json(setManifest([
    catalogItem("alpha", alpha, "acme/skills:alpha", "alpha"),
    { id: "secret", kind: "synced", name: "secret", installability: { status: "metadata_only", reason: "source_unavailable" } }
  ]));
  const out = memoryOutput();
  await add(ctx(out), `${ORIGIN}/u/jon/sets/kit`);
  assert.ok(out.lines.some((line) => /1 skill isn't shared publicly\. .*npx omgskills login/.test(line)), out.lines.join("\n"));
  assert.ok(!network.calls.some((call) => call.url.includes("/api/device/")), "a public Set never forces a sign-in");

  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(home, ".claude", "skills", "alpha", "__pycache__"));
  await writeFile(path.join(home, ".claude", "skills", "alpha", "__pycache__", "run.cpython-312.pyc"), "x");
  await writeFile(path.join(home, ".claude", "skills", "alpha", ".DS_Store"), "x");
  const alpha2 = makeSkill({ "SKILL.md": "---\nname: alpha\n---\nv2", "run.py": "print(2)" });
  github(network.routes, "acme/skills", "alpha", alpha2);
  network.routes[`GET ${ORIGIN}/api/public/groups/jon/kit/manifest`] = () => json(setManifest([catalogItem("alpha", alpha2, "acme/skills:alpha", "alpha")]));
  await update(ctx(memoryOutput()));
  assert.match(await readFile(path.join(home, ".claude", "skills", "alpha", "SKILL.md"), "utf8"), /v2/);
});

test("a damaged install list is set aside, not trusted; a newer one is left alone", async () => {
  const { config } = await sandbox([".claude"]);
  const { loadState } = await import("../dist/state.js");
  const { mkdir, readdir } = await import("node:fs/promises");
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, "installs.json"), "{ not json");
  assert.deepEqual(await loadState(), { version: 1, installs: [], sets: [] });
  assert.ok((await readdir(config)).some((name) => name.startsWith("installs.json.damaged-")));
  await writeFile(path.join(config, "installs.json"), JSON.stringify({ version: 2, installs: [], sets: [] }));
  await assert.rejects(loadState(), /newer omgskills/);
});

test("one run at a time: a live lock waits, a dead one is taken over", async () => {
  const { config } = await sandbox([".claude"]);
  const { withStateLock } = await import("../dist/state.js");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, "installs.lock"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  await assert.rejects(withStateLock(async () => "ran", { waitMs: 300 }), /Another omgskills command/);
  await writeFile(path.join(config, "installs.lock"), JSON.stringify({ pid: 999_999_999, at: new Date().toISOString() }));
  assert.equal(await withStateLock(async () => "ran"), "ran");
  assert.ok(!existsSync(path.join(config, "installs.lock")));
});

test("private downloads wait when omgskills paces them, and a deleted project isn't brought back", async () => {
  const { home, base } = await sandbox([".claude"]);
  const { setBusyWait } = await import("../dist/omgskills.js");
  const waits = [];
  setBusyWait(async (ms) => { waits.push(ms); });
  const network = fakeNetwork();
  const saved = makeSkill({ "SKILL.md": "---\nname: notes\n---\nmine" });
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(process.env.OMGSKILLS_CONFIG_DIR), { recursive: true });
  await writeFile(path.join(process.env.OMGSKILLS_CONFIG_DIR, "credential.json"), JSON.stringify({ origin: ORIGIN, credential: "cred",
    deviceId: "d", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), accountLabel: "a", grantedScopes: [] }));
  network.routes[`GET ${ORIGIN}/api/portal/cloud-save`] = () => json({ skills: [{ key: "notes", name: "notes", description: null,
    currentVersion: { id: "v1", ...saved.coordinates, savedAt: "", scan: null } }] });
  let tries = 0;
  network.routes[`GET ${ORIGIN}/api/portal/cloud-save/versions/v1/package`] = () => ++tries < 3
    ? new Response(JSON.stringify({ error: "Too many requests" }), { status: 429, headers: { "retry-after": "7" } })
    : new Response(ndjson(saved));
  const project = path.join(base, "project");
  await mkdir(project);
  assert.equal(await add(ctx(memoryOutput(), { project }), "notes"), 0);
  assert.deepEqual(waits, [7000, 7000]);
  assert.ok(existsSync(path.join(project, ".claude", "skills", "notes", "SKILL.md")));

  const { rm } = await import("node:fs/promises");
  await rm(project, { recursive: true, force: true });
  const out = memoryOutput();
  await update(ctx(out));
  assert.ok(!existsSync(project), "update doesn't recreate a deleted project");
  assert.ok(out.lines.some((line) => /doesn't exist anymore/.test(line)), out.lines.join("\n"));
  assert.ok(!existsSync(path.join(home, ".claude", "skills", "notes")));
});

test("a stopped swap is repaired: the previous copy comes back instead of being deleted", async () => {
  const { home } = await sandbox([".claude"]);
  const { writeSkill } = await import("../dist/install.js");
  const { mkdir } = await import("node:fs/promises");
  const root = path.join(home, ".claude", "skills");
  await mkdir(path.join(root, ".omgskills-cli-old-0123456789ab-alpha"), { recursive: true });
  await writeFile(path.join(root, ".omgskills-cli-old-0123456789ab-alpha", "SKILL.md"), "previous");
  await mkdir(path.join(root, ".omgskills-cli-abcdef012345"), { recursive: true });
  const beta = makeSkill({ "SKILL.md": "---\nname: beta\n---\n" });
  await writeSkill(root, "beta", { coordinates: beta.coordinates, entries: beta.entries });
  assert.equal(await readFile(path.join(root, "alpha", "SKILL.md"), "utf8"), "previous");
  assert.ok(!existsSync(path.join(root, ".omgskills-cli-abcdef012345")));
});

test("a Set whose only folder was deleted is no longer followed or listed", async () => {
  const { base } = await sandbox([".claude"]);
  const alpha = makeSkill({ "SKILL.md": "---\nname: alpha\n---\n" });
  const network = fakeNetwork();
  github(network.routes, "acme/skills", "alpha", alpha);
  network.routes[`GET ${ORIGIN}/api/public/groups/jon/kit/manifest`] = () => json(setManifest([catalogItem("alpha", alpha, "acme/skills:alpha", "alpha")]));
  const project = path.join(base, "project");
  const { mkdir, rm } = await import("node:fs/promises");
  await mkdir(project);
  await add(ctx(memoryOutput(), { project }), `${ORIGIN}/u/jon/sets/kit`);
  await rm(project, { recursive: true, force: true });
  await update(ctx(memoryOutput()));
  const { loadState } = await import("../dist/state.js");
  assert.deepEqual(await loadState(), { version: 1, installs: [], sets: [] });
  assert.ok(!existsSync(project));
});

test("removing a skill also removes a previous copy a stopped update left behind", async () => {
  const { home } = await sandbox([".claude"]);
  const { deleteSkill, writeSkill } = await import("../dist/install.js");
  const { mkdir } = await import("node:fs/promises");
  const root = path.join(home, ".claude", "skills");
  await mkdir(path.join(root, ".omgskills-cli-old-0123456789ab-alpha"), { recursive: true });
  await mkdir(path.join(root, ".omgskills-cli-old-0123456789ab-alpha2"), { recursive: true });
  await deleteSkill(root, "alpha");
  const beta = makeSkill({ "SKILL.md": "---\nname: beta\n---\n" });
  await writeSkill(root, "beta", { coordinates: beta.coordinates, entries: beta.entries });
  assert.ok(!existsSync(path.join(root, "alpha")), "a removed skill doesn't come back");
  assert.ok(existsSync(path.join(root, "alpha2")), "another skill's copy is still put back");
});
