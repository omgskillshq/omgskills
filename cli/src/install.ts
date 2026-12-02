import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { exists } from "./files.js";
import type { SkillPackage } from "./packages.js";
import { gitObjectSha, SkillPackageValidationError } from "./skill-package.js";
import type { InstalledSkill } from "./state.js";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function isSafeFolderName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) && !value.endsWith(".") && !WINDOWS_RESERVED.test(value);
}

/** A folder name from anything: "My Cool Skill!" -> "my-cool-skill". */
export function slugFolderName(value: string): string | null {
  const slug = value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 100).replace(/[-._]+$/g, "");
  return slug && isSafeFolderName(slug) ? slug : null;
}

/** The `name:` in SKILL.md's front matter, if it has one. */
export function skillMdName(skillPackage: SkillPackage): string | null {
  const skillMd = skillPackage.entries.find((entry) => entry.path === "SKILL.md");
  if (!skillMd) return null;
  const text = skillMd.data.toString("utf8").replace(/^﻿/, "");
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const name = front && /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(front[1]);
  return name ? name[1].trim() : null;
}

/** The folder a skill installs into: the first usable of the given names. */
export function chooseFolder(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isSafeFolderName(candidate)) return candidate;
    const slug = slugFolderName(candidate);
    if (slug) return slug;
  }
  return "skill";
}

/**
 * Every file name must mean the same thing on every system. Windows drops a trailing dot or space ("SKILL.md."
 * would overwrite SKILL.md), treats "a:b" as a hidden stream, "SKILL~1.MD" as a short name and "nul" as a device.
 * Such a package is refused everywhere, so a Set behaves the same on every computer.
 */
export function requirePortablePaths(skillPackage: SkillPackage): void {
  for (const entry of skillPackage.entries) {
    for (const part of entry.path.split("/")) {
      if (/[<>:"|?*\\]/.test(part) || /[. ]$/.test(part) || /~\d/.test(part) || WINDOWS_RESERVED.test(part.split(".")[0])) {
        throw new SkillPackageValidationError("invalid_path", entry.path);
      }
    }
  }
}

/** Files the system drops into folders on its own (Finder, Explorer); never a change the person made. */
const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
/** Folders a skill's own scripts make when they run (caches, installed packages): not the person's edits. */
const GENERATED_FOLDERS = new Set(["__pycache__", "node_modules", ".venv", "venv", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache"]);
const ignoredFile = (name: string) => IGNORED_FILES.has(name) || name.endsWith(".pyc");

/** Path to git hash for every file under a folder, or null if it holds something a skill can't (a link). */
export async function readFolderFiles(folder: string): Promise<Record<string, string> | null> {
  const files: Record<string, string> = {};
  async function walk(directory: string, prefix: string): Promise<boolean> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (ignoredFile(entry.name)) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (GENERATED_FOLDERS.has(entry.name)) continue;
        if (!await walk(full, relative)) return false;
      } else if (entry.isFile()) {
        files[relative] = gitObjectSha("blob", await fs.readFile(full));
      } else {
        return false;
      }
    }
    return true;
  }
  try {
    return await walk(folder, "") ? files : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function counted(file: string): boolean {
  const parts = file.split("/");
  return !ignoredFile(parts.at(-1)!) && !parts.slice(0, -1).some((part) => GENERATED_FOLDERS.has(part));
}

function sameFiles(current: Record<string, string>, installed: Record<string, string>): boolean {
  const keys = Object.keys(installed).filter(counted);
  return keys.length === Object.keys(current).length && keys.every((key) => current[key] === installed[key]);
}

/** Whether the person changed (or deleted) an installed skill since we put it there. */
export async function installedState(record: InstalledSkill): Promise<"as_installed" | "changed" | "missing"> {
  const folder = path.join(record.root, record.folder);
  if (!await exists(folder)) return "missing";
  const current = await readFolderFiles(folder);
  return current && sameFiles(current, record.files) ? "as_installed" : "changed";
}

export function packageFiles(skillPackage: SkillPackage): Record<string, string> {
  return Object.fromEntries(skillPackage.entries.map((entry) => [entry.path, entry.blobSha]));
}

const BUSY = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
/** Windows briefly locks new folders (antivirus, indexers, editors watching them): try again a few times. */
async function retrying<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 5 || !BUSY.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

const removeTree = (target: string) => fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const STAGING = ".omgskills-cli-";

const RETIRED = `${STAGING}old-`;

/**
 * Leftovers from a run that was stopped part-way (only one run works at a time, so none are in use). A half-written
 * new copy is thrown away. A retired copy is a skill's previous files: put back if its folder is empty-handed.
 */
async function clearLeftovers(root: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(STAGING)) continue;
    const leftover = path.join(root, name);
    const folder = name.startsWith(RETIRED) ? name.slice(RETIRED.length).replace(/^[0-9a-f]{12}-/, "") : null;
    if (folder && isSafeFolderName(folder) && !await exists(path.join(root, folder))) {
      await retrying(() => fs.rename(leftover, path.join(root, folder))).catch(() => {});
    } else {
      await removeTree(leftover).catch(() => {});
    }
  }
}

/**
 * Puts a package's files at root/folder as plain files (no links, so it works the same on Windows). Written
 * beside it first, then swapped in, so an agent never sees half a skill. Replaces only a folder we installed.
 */
export async function writeSkill(root: string, folder: string, skillPackage: SkillPackage): Promise<void> {
  if (!isSafeFolderName(folder)) throw new Error(`Unsafe folder name: ${folder}`);
  requirePortablePaths(skillPackage);
  await fs.mkdir(root, { recursive: true });
  await clearLeftovers(root);
  const staging = path.join(root, `${STAGING}${randomBytes(6).toString("hex")}`);
  const destination = path.join(root, folder);
  let retired: string | null = null;
  try {
    await fs.mkdir(staging);
    for (const entry of skillPackage.entries) {
      const target = path.join(staging, ...entry.path.split("/"));
      if (!target.startsWith(staging + path.sep)) throw new Error(`Unsafe path in skill: ${entry.path}`);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, entry.data, { mode: entry.mode === "100755" ? 0o755 : 0o644 });
    }
    if (await exists(destination)) {
      retired = path.join(root, `${RETIRED}${randomBytes(6).toString("hex")}-${folder}`);
      await retrying(() => fs.rename(destination, retired!));
    }
    try {
      await retrying(() => fs.rename(staging, destination));
    } catch (error) {
      if (retired) await retrying(() => fs.rename(retired!, destination)).catch(() => {});
      retired = null;
      throw error;
    }
  } finally {
    await removeTree(staging).catch(() => {});
    if (retired) await removeTree(retired).catch(() => {});
  }
}

export async function deleteSkill(root: string, folder: string): Promise<void> {
  if (!isSafeFolderName(folder)) throw new Error(`Unsafe folder name: ${folder}`);
  // Any previous copy left by a stopped update goes too, so a later run can't put the skill back.
  let names: string[] = [];
  try {
    names = await fs.readdir(root);
  } catch {
    // No folder, nothing left over.
  }
  const retired = new RegExp(`^${RETIRED.replace(/[.-]/g, "\\$&")}[0-9a-f]{12}-`);
  for (const name of names) {
    if (retired.test(name) && name.replace(retired, "") === folder) await removeTree(path.join(root, name));
  }
  await removeTree(path.join(root, folder));
}
