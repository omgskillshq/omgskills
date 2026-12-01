import { promises as fs } from "node:fs";
import path from "node:path";
import { configDir, writeJsonFile } from "./files.js";
import { UserError } from "./http.js";
import type { SkillPackageCoordinates } from "./packages.js";
import type { Agent } from "./targets.js";

/** Where an installed skill came from, so `update` knows where to look. */
export type InstallOrigin =
  | { type: "set"; handle: string; slug: string; itemId: string }
  | { type: "library"; id: string }
  | { type: "mine"; key: string };

export type InstalledSkill = {
  root: string;
  agent: Agent;
  scope: "user" | "project";
  folder: string;
  name: string;
  origin: InstallOrigin;
  coordinates: SkillPackageCoordinates;
  /** Every file as installed, path to git hash: how we tell the person changed it since. */
  files: Record<string, string>;
  installedAt: string;
  updatedAt: string;
};

export type FollowedSet = {
  handle: string;
  slug: string;
  name: string;
  roots: Array<{ root: string; agent: Agent; scope: "user" | "project" }>;
  followedAt: string;
};

export type State = { version: 1; installs: InstalledSkill[]; sets: FollowedSet[] };

const stateFile = () => path.join(configDir(), "installs.json");
const lockFile = () => path.join(configDir(), "installs.lock");

export async function loadState(): Promise<State> {
  const file = stateFile();
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, installs: [], sets: [] };
    throw error;
  }
  let stored: State | null = null;
  try {
    stored = JSON.parse(text) as State;
  } catch {
    // Damaged (it's written whole or not at all, so this means someone edited it): keep a copy, start a new one.
  }
  if (stored && typeof stored.version === "number" && stored.version > 1) {
    throw new UserError("A newer omgskills wrote your install list. Run npx omgskills@latest instead.");
  }
  if (!stored || stored.version !== 1 || !Array.isArray(stored.installs) || !Array.isArray(stored.sets)) {
    const copy = `${file}.damaged-${Date.now()}`;
    await fs.rename(file, copy).catch(() => {});
    process.stderr.write(`Your install list couldn't be read, so omgskills started a new one (the old one is at ${copy}).\n`);
    return { version: 1, installs: [], sets: [] };
  }
  return stored;
}

export async function saveState(state: State): Promise<void> {
  await writeJsonFile(stateFile(), state);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One install-changing run at a time on this computer, so two runs never overwrite each other's records. A lock
 * left by a run that has stopped is taken over; a live one is waited for (up to a minute).
 */
export async function withStateLock<T>(run: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const file = lockFile();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + (options.waitMs ?? 60_000);
  for (;;) {
    try {
      const handle = await fs.open(file, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder: { pid?: number; at?: string } = {};
      try {
        holder = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        // Being written right now, or damaged.
      }
      const since = holder.at ? new Date(holder.at).getTime() : (await fs.stat(file).catch(() => null))?.mtimeMs ?? 0;
      const age = Date.now() - since;
      const stale = !holder.pid ? age > 10_000 : (!processAlive(holder.pid) || age > 30 * 60_000);
      if (stale) {
        await fs.rm(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new UserError("Another omgskills command is still running here. Try again when it's done.");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  try {
    return await run();
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

export function sameOrigin(left: InstallOrigin, right: InstallOrigin): boolean {
  if (left.type === "set" && right.type === "set") {
    return left.handle === right.handle && left.slug === right.slug && left.itemId === right.itemId;
  }
  if (left.type === "library" && right.type === "library") return left.id === right.id;
  if (left.type === "mine" && right.type === "mine") return left.key === right.key;
  return false;
}

export function samePath(left: string, right: string): boolean {
  return process.platform === "win32" || process.platform === "darwin"
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);
}
