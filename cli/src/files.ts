import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where the CLI keeps its sign-in and its list of installs: %APPDATA%\omgskills on Windows, else ~/.config/omgskills. */
export function configDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.OMGSKILLS_CONFIG_DIR) return path.resolve(env.OMGSKILLS_CONFIG_DIR);
  if (platform === "win32") return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "omgskills");
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "omgskills");
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OMGSKILLS_HOME ? path.resolve(env.OMGSKILLS_HOME) : os.homedir();
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Writes the whole file or nothing (a crash leaves the old one), readable by this user only. */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}
