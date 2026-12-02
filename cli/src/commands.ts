import path from "node:path";
import { loadCredential, signIn, signOut } from "./auth.js";
import { exists } from "./files.js";
import { HttpError, UserError } from "./http.js";
import { chooseFolder, deleteSkill, installedState, packageFiles, skillMdName, writeSkill } from "./install.js";
import {
  installRecord,
  isSignedIn,
  libraryIdForPath,
  memberSet,
  mySkills,
  privateSetPackage,
  publicSet,
  savedSkillPackage,
  searchLibrary,
  type ManifestItem,
  type SavedSkill,
  type SetManifest
} from "./omgskills.js";
import { plain, type Output } from "./output.js";
import { fetchGitHubPackage, type SkillPackage, type SkillPackageCoordinates } from "./packages.js";
import { parseAddInput } from "./resolve.js";
import { SkillPackageValidationError } from "./skill-package.js";
import { loadState, sameOrigin, samePath, saveState, type FollowedSet, type InstallOrigin, type InstalledSkill, type State } from "./state.js";
import { AGENT_LABELS, displayPath, findTargets, type Agent, type Target } from "./targets.js";

export type Context = { out: Output; agents: Agent[] | null; project: string | null };

type Outcome = "installed" | "updated" | "unchanged" | "kept" | "taken" | "duplicate" | "gone" | "failed";
type Report = { name: string; results: Array<{ target: Target; outcome: Outcome; detail?: string }> };

const now = () => new Date().toISOString();

const METADATA_REASONS: Record<string, string> = {
  synced_local_only: "it's only on its owner's computer",
  synced_missing: "its owner hasn't saved it to omgskills",
  source_unavailable: "its source is gone",
  release_unavailable: "there's no saved version of it yet"
};

function describeFailure(error: unknown): string {
  if (error instanceof UserError) return error.message;
  if (error instanceof SkillPackageValidationError) {
    return error.code.endsWith("_mismatch")
      ? "its files didn't match the checked version, so nothing was installed"
      : `it has something we don't install (${error.code.replace(/_/g, " ")}${error.path ? `: ${plain(error.path, 80)}` : ""})`;
  }
  if (error instanceof HttpError) {
    if (error.status === 403 || error.status === 404) return "you don't have access to it";
    if (error.status === 429) return "omgskills is busy; try again in a minute";
    return plain(error.message);
  }
  return error instanceof Error ? plain(error.message) : "something went wrong";
}

/**
 * Installs one skill into each target. Downloads at most once, only when something needs it. Never touches a
 * folder it didn't put there, and never overwrites a skill the person changed.
 */
async function installInto(
  state: State,
  targets: Target[],
  origin: InstallOrigin,
  name: string,
  coordinates: SkillPackageCoordinates,
  load: () => Promise<SkillPackage>,
  folderNames: (skillPackage: SkillPackage) => Array<string | null | undefined>,
  /** Asked for now (add): install even where the folder has since been deleted. Update leaves those alone. */
  explicit = false
): Promise<Report> {
  const report: Report = { name, results: [] };
  let loaded: Promise<SkillPackage> | null = null;
  const skillPackage = () => (loaded ??= load());
  for (const target of targets) {
    const existing = state.installs.find((record) => samePath(record.root, target.root) && sameOrigin(record.origin, origin));
    try {
      if (existing && !explicit && !await exists(target.root)) {
        // The whole skills folder is gone (a deleted project, an agent removed): don't bring it back.
        state.installs.splice(state.installs.indexOf(existing), 1);
        await saveState(state);
        report.results.push({ target, outcome: "gone" });
        continue;
      }
      if (existing) {
        const current = await installedState(existing);
        if (current === "changed") {
          report.results.push({ target, outcome: existing.coordinates.treeSha === coordinates.treeSha ? "unchanged" : "kept" });
          continue;
        }
        if (current === "as_installed" && existing.coordinates.treeSha === coordinates.treeSha) {
          report.results.push({ target, outcome: "unchanged" });
          continue;
        }
        const files = await skillPackage();
        await writeSkill(target.root, existing.folder, files);
        Object.assign(existing, { coordinates, files: packageFiles(files), name, updatedAt: now() });
        await saveState(state);
        report.results.push({ target, outcome: current === "missing" ? "installed" : "updated" });
        continue;
      }
      const files = await skillPackage();
      const folder = chooseFolder(...folderNames(files));
      const clash = state.installs.find((record) => samePath(record.root, target.root) && record.folder.toLowerCase() === folder.toLowerCase());
      if (clash) {
        report.results.push({ target, outcome: "duplicate", detail: `${folder}\u0000${describeOrigin(state, clash.origin)}` });
        continue;
      }
      if (await exists(path.join(target.root, folder))) {
        report.results.push({ target, outcome: "taken", detail: folder });
        continue;
      }
      await writeSkill(target.root, folder, files);
      state.installs.push({
        root: target.root, agent: target.agent, scope: target.scope, folder, name, origin, coordinates,
        files: packageFiles(files), installedAt: now(), updatedAt: now()
      });
      await saveState(state);
      report.results.push({ target, outcome: "installed" });
    } catch (error) {
      report.results.push({ target, outcome: "failed", detail: describeFailure(error) });
    }
  }
  return report;
}

function describeOrigin(state: State, origin: InstallOrigin): string {
  if (origin.type === "set") {
    const set = state.sets.find((item) => item.handle === origin.handle && item.slug === origin.slug);
    return `the Set ${plain(set?.name ?? `${origin.handle}/${origin.slug}`, 80)}`;
  }
  return origin.type === "library" ? plain(origin.id, 120) : "My skills";
}

function where(targets: Target[]): string {
  return targets.map((target) => `${AGENT_LABELS[target.agent]}${target.scope === "project" ? " (this project)" : ""}`).join(", ");
}

function printReports(out: Output, reports: Report[]): number {
  let problems = 0;
  for (const report of reports) {
    const name = plain(report.name, 80);
    const by = (outcome: Outcome) => report.results.filter((result) => result.outcome === outcome);
    const installed = [...by("installed"), ...by("updated")];
    if (installed.length) {
      const verb = by("updated").length && !by("installed").length ? "updated" : "installed";
      out.line(`  ${out.bold(name)} ${verb} for ${where(installed.map((result) => result.target))}`);
    } else if (by("unchanged").length === report.results.length) {
      out.line(`  ${name} ${out.dim("is up to date")}`);
    }
    for (const result of by("kept")) {
      out.line(`  ${name}: you changed it in ${displayPath(result.target.root)}, so we kept your version`);
    }
    for (const result of by("taken")) {
      out.line(`  ${name}: ${displayPath(path.join(result.target.root, result.detail!))} is already there and isn't from omgskills, so we left it`);
    }
    for (const result of by("duplicate")) {
      const [folder, from] = result.detail!.split("\u0000");
      out.line(`  ${name}: ${displayPath(path.join(result.target.root, folder))} is already installed from ${from}, so we left it`);
    }
    for (const result of by("gone")) {
      out.line(`  ${name}: ${displayPath(result.target.root)} doesn't exist anymore, so it's no longer installed there`);
    }
    for (const result of by("failed")) {
      problems += 1;
      out.line(`  ${name}: not installed for ${AGENT_LABELS[result.target.agent]} (${result.detail})`);
    }
  }
  return problems;
}

/* ---------- Sets ---------- */

/** A Set as this person can see it: public, or as a member (signing in when it needs that). */
async function readSet(ctx: Context, handle: string, slug: string): Promise<SetManifest | null> {
  if (await isSignedIn()) return memberSet(ctx.out, handle, slug);
  const open = await publicSet(handle, slug);
  if (open) return open;
  // Not public: it may be invite-only, which needs this computer signed in.
  ctx.out.line("This Set isn't public. If it's shared with you, sign in to install it.");
  return memberSet(ctx.out, handle, slug);
}

async function loadSetItem(ctx: Context, item: ManifestItem): Promise<SkillPackage> {
  if (item.installability.status !== "installable") throw new UserError("not installable");
  const { source, release } = item.installability;
  if (source.kind === "private_github") return privateSetPackage(ctx.out, release);
  let repository: string;
  if (source.kind === "public_github") {
    repository = source.repositorySlug;
  } else {
    const record = await installRecord(source.catalogSkillId).catch(() => null);
    repository = record?.repo_slug ?? source.catalogSkillId.split(":")[0];
  }
  return fetchGitHubPackage(repository, source.normalizedRoot, release);
}

async function syncSet(ctx: Context, state: State, follow: FollowedSet, manifest: SetManifest, explicit = false): Promise<number> {
  const { out } = ctx;
  // A followed folder that's gone (a deleted project) stops being followed rather than coming back.
  const targets: Target[] = [];
  const goneNotes: string[] = [];
  for (const root of [...follow.roots]) {
    if (explicit || await exists(root.root)) {
      targets.push(root);
      continue;
    }
    follow.roots.splice(follow.roots.indexOf(root), 1);
    state.installs = state.installs.filter((record) => !(record.origin.type === "set" && record.origin.handle === follow.handle
      && record.origin.slug === follow.slug && samePath(record.root, root.root)));
    goneNotes.push(`${displayPath(root.root)} doesn't exist anymore, so the Set is no longer installed there`);
  }
  if (!follow.roots.length) {
    state.sets.splice(state.sets.indexOf(follow), 1);
    await saveState(state);
    for (const note of goneNotes) out.line(`  ${note}`);
    out.line("  No longer following it.");
    return 0;
  }
  if (goneNotes.length) await saveState(state);
  const reports: Report[] = [];
  const notes: string[] = [];
  const signedIn = await isSignedIn();
  let privateSkipped = 0;
  for (const item of manifest.items) {
    const name = plain(item.name, 80);
    if (item.installability.status !== "installable") {
      // Public viewers don't get a Set's private skills; members do once this computer is signed in.
      if (!signedIn && item.kind !== "catalog" && item.installability.reason === "source_unavailable") privateSkipped += 1;
      else notes.push(`${name}: can't be installed (${METADATA_REASONS[item.installability.reason] ?? "it isn't available"})`);
      continue;
    }
    if (item.scan?.status === "flagged") {
      notes.push(`${name}: waiting, the safety scan flagged this version. Look at it on omgskills.com.`);
      continue;
    }
    const origin: InstallOrigin = { type: "set", handle: follow.handle, slug: follow.slug, itemId: item.id };
    const { source, release } = item.installability;
    const rootName = "normalizedRoot" in source && source.normalizedRoot !== "." ? source.normalizedRoot.split("/").at(-1) : null;
    const repoName = source.kind === "catalog" ? source.catalogSkillId.split(":")[0].split("/")[1] : null;
    reports.push(await installInto(state, targets, origin, item.name, release, () => loadSetItem(ctx, item),
      (files) => [skillMdName(files), rootName, item.name, repoName], explicit));
  }
  // Skills taken out of the Set come out of these folders too, unless the person changed them.
  const current = new Set(manifest.items.map((item) => item.id));
  for (const record of [...state.installs]) {
    if (record.origin.type !== "set" || record.origin.handle !== follow.handle || record.origin.slug !== follow.slug || current.has(record.origin.itemId)) continue;
    const status = await installedState(record);
    if (status === "changed") notes.push(`${plain(record.name, 80)}: left the Set, but you changed it in ${displayPath(record.root)}, so we kept it`);
    else {
      await deleteSkill(record.root, record.folder);
      notes.push(`${plain(record.name, 80)}: left the Set, so it was removed from ${displayPath(record.root)}`);
    }
    state.installs.splice(state.installs.indexOf(record), 1);
    await saveState(state);
  }
  const problems = printReports(out, reports);
  for (const note of [...goneNotes, ...notes]) out.line(`  ${note}`);
  if (privateSkipped) {
    out.line(`  ${privateSkipped === 1 ? "1 skill isn't" : `${privateSkipped} skills aren't`} shared publicly. If this Set is shared with you, run ${out.bold("npx omgskills login")}, then ${out.bold("npx omgskills update")}.`);
  }
  return problems;
}

async function addSet(ctx: Context, handle: string, slug: string): Promise<number> {
  const manifest = await readSet(ctx, handle, slug);
  if (!manifest) {
    const credential = await loadCredential();
    throw new UserError(credential
      ? `Couldn't find that Set, or it isn't shared with ${plain(credential.accountLabel, 120)}.`
      : "Couldn't find that Set.");
  }
  const targets = await findTargets({ agents: ctx.agents, project: ctx.project });
  const state = await loadState();
  let follow = state.sets.find((set) => set.handle === handle && set.slug === slug);
  if (!follow) {
    follow = { handle, slug, name: manifest.group.name, roots: [], followedAt: now() };
    state.sets.push(follow);
  }
  follow.name = manifest.group.name;
  for (const target of targets) {
    if (!follow.roots.some((root) => samePath(root.root, target.root))) follow.roots.push(target);
  }
  ctx.out.line(`Set ${ctx.out.bold(plain(manifest.group.name, 80))} (${manifest.items.length} skills) for ${where(targets)}:`);
  try {
    return await syncSet(ctx, state, follow, manifest, true);
  } finally {
    await saveState(state);
    ctx.out.line("");
    ctx.out.line(`Run ${ctx.out.bold("npx omgskills update")} any time to get the Set's latest skills.`);
  }
}

/* ---------- Single skills ---------- */

async function addLibrary(ctx: Context, id: string, state: State, targets: Target[], explicit = false): Promise<Report> {
  const record = await installRecord(id);
  if (!record) throw new UserError(`There's no library skill with the ID ${plain(id, 120)}.`);
  const { repo_commit_sha: commitSha, skill_tree_sha: treeSha, skill_md_sha: skillMdSha, skill_md_path: skillMdPath } = record;
  if (!commitSha || !treeSha || !skillMdSha || !skillMdPath) {
    throw new UserError(`${plain(record.name, 80)} hasn't been checked yet, so it can't be installed here. Try again later.`);
  }
  const root = skillMdPath.includes("/") ? skillMdPath.slice(0, skillMdPath.lastIndexOf("/")) : ".";
  const repository = record.repo_slug ?? record.id.split(":")[0];
  const coordinates = { commitSha, treeSha, skillMdSha };
  return installInto(state, targets, { type: "library", id: record.id }, record.name, coordinates,
    () => fetchGitHubPackage(repository, root, coordinates),
    (files) => [record.install_target_name, skillMdName(files), record.name], explicit);
}

async function addMine(ctx: Context, skill: SavedSkill, state: State, targets: Target[], explicit = false): Promise<Report> {
  const version = skill.currentVersion;
  const name = skill.name ?? skill.key;
  if (version.scan?.status === "flagged") {
    throw new UserError(`${plain(name, 80)} is waiting: the safety scan flagged this version. Look at it on omgskills.com.`);
  }
  return installInto(state, targets, { type: "mine", key: skill.key }, name, version,
    () => savedSkillPackage(ctx.out, version), (files) => [skillMdName(files), skill.name, skill.key], explicit);
}

function matchMine(skills: SavedSkill[], name: string): SavedSkill[] {
  const wanted = name.toLowerCase();
  const exact = skills.filter((skill) => skill.key.toLowerCase() === wanted);
  return exact.length ? exact : skills.filter((skill) => skill.name?.toLowerCase() === wanted);
}

export async function add(ctx: Context, input: string): Promise<number> {
  const { out } = ctx;
  const parsed = parseAddInput(input);
  if (parsed.kind === "invalid") throw new UserError(parsed.reason);
  if (parsed.kind === "set") return addSet(ctx, parsed.handle, parsed.slug);

  const targets = await findTargets({ agents: ctx.agents, project: ctx.project });
  const state = await loadState();
  let report: Report;
  if (parsed.kind === "library") {
    const id = parsed.id ?? await libraryIdForPath(parsed.page!);
    if (!id) throw new UserError("Couldn't find the skill on that page.");
    report = await addLibrary(ctx, id, state, targets, true);
  } else {
    const name = parsed.name;
    // owner/repo is a library skill at the top of its repo.
    const asLibrary = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(name) ? await installRecord(name) : null;
    if (asLibrary) {
      report = await addLibrary(ctx, asLibrary.id, state, targets, true);
    } else {
      const mine = await isSignedIn() ? matchMine(await mySkills(out), name) : [];
      if (mine.length === 1) {
        report = await addMine(ctx, mine[0], state, targets, true);
      } else if (mine.length > 1) {
        out.line(`You have ${mine.length} skills named ${plain(name, 80)}. Add one by its key:`);
        for (const skill of mine) out.line(`  npx omgskills add ${skill.key}`);
        return 1;
      } else {
        return suggest(ctx, name);
      }
    }
  }
  try {
    const problems = printReports(out, [report]);
    return problems ? 1 : 0;
  } finally {
    await saveState(state);
  }
}

async function suggest(ctx: Context, name: string): Promise<number> {
  const { out } = ctx;
  const hits = await searchLibrary(name, 5);
  if (!hits.length) {
    out.line(`Nothing called ${plain(name, 80)} in the library.`);
  } else {
    out.line(`Which one? Add it by its ID:`);
    for (const hit of hits) out.line(`  npx omgskills add ${plain(hit.id, 160)}   ${out.dim(plain(hit.description, 70))}`);
  }
  if (!await isSignedIn()) out.line(`If it's one of your own skills, ${out.bold("npx omgskills mine")} lists them.`);
  return 1;
}

/* ---------- update, list, remove ---------- */

function targetsOf(records: InstalledSkill[]): Target[] {
  return records.map((record) => ({ root: record.root, agent: record.agent, scope: record.scope }));
}

export async function update(ctx: Context): Promise<number> {
  const { out } = ctx;
  const state = await loadState();
  if (!state.sets.length && !state.installs.length) {
    out.line("Nothing installed yet. Try npx omgskills add <Set link or skill>.");
    return 0;
  }
  let problems = 0;
  try {
    for (const follow of [...state.sets]) {
      out.line(`Set ${out.bold(plain(follow.name, 80))}:`);
      let manifest: SetManifest | null;
      try {
        manifest = await readSet(ctx, follow.handle, follow.slug);
      } catch (error) {
        out.line(`  couldn't check it (${describeFailure(error)})`);
        problems += 1;
        continue;
      }
      if (!manifest) {
        out.line("  isn't available to you anymore; its skills stay where they are.");
        continue;
      }
      follow.name = manifest.group.name;
      problems += await syncSet(ctx, state, follow, manifest);
    }
    const singles = state.installs.filter((record) => record.origin.type !== "set");
    const groups = new Map<string, InstalledSkill[]>();
    for (const record of singles) {
      const key = JSON.stringify(record.origin);
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
    if (groups.size) out.line("Skills:");
    let saved: SavedSkill[] | null = null;
    const reports: Report[] = [];
    for (const records of groups.values()) {
      const origin = records[0].origin;
      try {
        if (origin.type === "library") {
          reports.push(await addLibrary(ctx, origin.id, state, targetsOf(records)));
        } else if (origin.type === "mine") {
          saved ??= await mySkills(out);
          const skill = saved.find((item) => item.key === origin.key);
          if (!skill) {
            out.line(`  ${plain(records[0].name, 80)}: no longer in My skills; it stays where it is.`);
            continue;
          }
          reports.push(await addMine(ctx, skill, state, targetsOf(records)));
        }
      } catch (error) {
        problems += 1;
        out.line(`  ${plain(records[0].name, 80)}: couldn't update (${describeFailure(error)})`);
      }
    }
    problems += printReports(out, reports);
  } finally {
    await saveState(state);
  }
  return problems ? 1 : 0;
}

export async function list(ctx: Context): Promise<number> {
  const { out } = ctx;
  const state = await loadState();
  if (!state.installs.length && !state.sets.length) {
    out.line("Nothing installed by omgskills yet.");
    return 0;
  }
  const line = async (record: InstalledSkill) => {
    const changed = await installedState(record) === "changed" ? out.dim(" (you changed it)") : "";
    return `${plain(record.name, 60)}${changed}  ${out.dim(displayPath(path.join(record.root, record.folder)))}`;
  };
  for (const follow of state.sets) {
    out.line(`Set ${out.bold(plain(follow.name, 80))}  ${out.dim(`omgskills.com/u/${follow.handle}/sets/${follow.slug}`)}`);
    for (const record of state.installs.filter((item) => item.origin.type === "set" && item.origin.handle === follow.handle && item.origin.slug === follow.slug)) {
      out.line(`  ${await line(record)}`);
    }
  }
  const singles = state.installs.filter((record) => record.origin.type !== "set");
  if (singles.length) {
    out.line(state.sets.length ? "Other skills:" : "Skills:");
    for (const record of singles) out.line(`  ${await line(record)}${record.origin.type === "mine" ? out.dim("  (My skills)") : ""}`);
  }
  return 0;
}

export async function remove(ctx: Context, input: string): Promise<number> {
  const { out } = ctx;
  const state = await loadState();
  const parsed = parseAddInput(input);
  let records: InstalledSkill[];
  let follow: FollowedSet | undefined;
  if (parsed.kind === "set") {
    follow = state.sets.find((set) => set.handle === parsed.handle && set.slug === parsed.slug);
    records = state.installs.filter((record) => record.origin.type === "set" && record.origin.handle === parsed.handle && record.origin.slug === parsed.slug);
    if (!follow && !records.length) throw new UserError("That Set isn't installed.");
  } else {
    const wanted = input.trim().toLowerCase();
    const setByName = state.sets.filter((set) => set.name.toLowerCase() === wanted);
    if (setByName.length === 1) {
      follow = setByName[0];
      records = state.installs.filter((record) => record.origin.type === "set" && record.origin.handle === follow!.handle && record.origin.slug === follow!.slug);
    } else {
      records = state.installs.filter((record) => record.origin.type !== "set" && (
        record.name.toLowerCase() === wanted || record.folder.toLowerCase() === wanted
        || (record.origin.type === "library" && record.origin.id.toLowerCase() === wanted)
        || (record.origin.type === "mine" && record.origin.key.toLowerCase() === wanted)));
      if (!records.length) {
        const inSet = state.installs.find((record) => record.origin.type === "set" && (record.name.toLowerCase() === wanted || record.folder.toLowerCase() === wanted));
        if (inSet) {
          const set = state.sets.find((item) => inSet.origin.type === "set" && item.handle === inSet.origin.handle && item.slug === inSet.origin.slug);
          throw new UserError(`${plain(inSet.name, 80)} came with the Set ${plain(set?.name ?? "", 80)}. Remove the Set, or take the skill out of the Set on omgskills.com.`);
        }
        throw new UserError(`Nothing called ${plain(input, 80)} was installed by omgskills. See npx omgskills list.`);
      }
    }
  }
  if (ctx.project || ctx.agents) {
    const targets = await findTargets({ agents: ctx.agents, project: ctx.project });
    records = records.filter((record) => targets.some((target) => samePath(target.root, record.root)));
    if (follow) follow.roots = follow.roots.filter((root) => !targets.some((target) => samePath(target.root, root.root)));
  } else if (follow) {
    follow.roots = [];
  }
  // Each removal is saved as it happens, so a stop part-way never brings removed skills back.
  try {
    for (const record of records) {
      if (await installedState(record) === "changed") {
        out.line(`${plain(record.name, 80)}: you changed it, so we left it in ${displayPath(path.join(record.root, record.folder))}`);
      } else {
        await deleteSkill(record.root, record.folder);
        out.line(`Removed ${plain(record.name, 80)} from ${displayPath(record.root)}`);
      }
      state.installs.splice(state.installs.indexOf(record), 1);
      await saveState(state);
    }
    if (follow && !follow.roots.length) {
      state.sets.splice(state.sets.indexOf(follow), 1);
      out.line(`No longer following the Set ${plain(follow.name, 80)}.`);
    }
  } finally {
    await saveState(state);
  }
  return 0;
}

/* ---------- search, mine, sign-in ---------- */

export async function search(ctx: Context, words: string): Promise<number> {
  const { out } = ctx;
  if (!words.trim()) throw new UserError("Say what to search for, like: npx omgskills search pdf");
  const [hits, mine] = await Promise.all([
    searchLibrary(words, 10),
    isSignedIn().then((signedIn) => signedIn ? mySkills(out) : null)
  ]);
  const terms = words.toLowerCase().split(/\s+/).filter(Boolean);
  const own = (mine ?? []).filter((skill) => {
    const text = `${skill.key} ${skill.name ?? ""} ${skill.description ?? ""}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  if (own.length) {
    out.line(out.bold("My skills"));
    for (const skill of own.slice(0, 10)) out.line(`  ${plain(skill.name ?? skill.key, 60)}  ${out.dim(`npx omgskills add ${skill.key}`)}`);
    out.line("");
  }
  out.line(out.bold("Library"));
  if (!hits.length) out.line("  Nothing found.");
  for (const hit of hits) {
    out.line(`  ${plain(hit.id, 120)}`);
    out.line(`    ${out.dim(plain(hit.description, 100))}`);
  }
  if (hits.length) out.line(`\nInstall one with: npx omgskills add <ID>`);
  return 0;
}

export async function mine(ctx: Context): Promise<number> {
  const { out } = ctx;
  const skills = await mySkills(out);
  if (!skills.length) {
    out.line("You haven't saved any skills to omgskills yet.");
    return 0;
  }
  out.line(out.bold(`My skills (${skills.length})`));
  for (const skill of skills) {
    const flagged = skill.currentVersion.scan?.status === "flagged" ? out.dim("  (flagged by the safety scan)") : "";
    out.line(`  ${plain(skill.name ?? skill.key, 60)}${flagged}  ${out.dim(`npx omgskills add ${skill.key}`)}`);
  }
  return 0;
}

export async function login(ctx: Context): Promise<number> {
  const existing = await loadCredential();
  if (existing) {
    ctx.out.line(`Already signed in as ${plain(existing.accountLabel, 120)}.`);
    return 0;
  }
  await signIn(ctx.out);
  return 0;
}

export async function logout(ctx: Context): Promise<number> {
  const result = await signOut();
  ctx.out.line(result === "signed_out" ? "Signed out. This computer is removed from your devices." : "Not signed in.");
  return 0;
}
