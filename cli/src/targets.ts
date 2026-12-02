import path from "node:path";
import { exists, homeDir } from "./files.js";

export const AGENTS = ["claude", "codex", "cursor"] as const;
export type Agent = typeof AGENTS[number];

export const AGENT_LABELS: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };

export type Target = { agent: Agent; scope: "user" | "project"; root: string };

/** Each agent's home folder (whether it's installed) and where it reads skills, for you and for a project. */
const LAYOUT: Record<Agent, { home: string; user: string[]; project: string[] }> = {
  claude: { home: ".claude", user: [".claude", "skills"], project: [".claude", "skills"] },
  codex: { home: ".codex", user: [".codex", "skills"], project: [".agents", "skills"] },
  cursor: { home: ".cursor", user: [".cursor", "skills"], project: [".cursor", "skills"] }
};

export function parseAgents(value: string | undefined): Agent[] | null {
  if (!value) return null;
  const names = value.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const agents = names.map((name) => name === "claude-code" ? "claude" : name);
  const unknown = agents.filter((name) => !(AGENTS as readonly string[]).includes(name));
  if (unknown.length || !agents.length) throw new Error(`Unknown agent: ${unknown.join(", ") || value}. Use claude, codex or cursor.`);
  return [...new Set(agents)] as Agent[];
}

/**
 * Where to install: every agent found on this computer (by its home folder), or the ones asked for. With no
 * agent found, Claude Code's folder. `project` installs into this folder instead of your home.
 */
export async function findTargets(options: { agents?: Agent[] | null; project?: string | null } = {}): Promise<Target[]> {
  const home = homeDir();
  let agents = [...(options.agents ?? [])];
  if (!agents.length) {
    for (const agent of AGENTS) {
      if (await exists(path.join(home, LAYOUT[agent].home))) agents.push(agent);
    }
    if (!agents.length) agents = ["claude"];
  }
  const roots = new Map<string, Target>();
  for (const agent of agents) {
    const root = options.project
      ? path.join(path.resolve(options.project), ...LAYOUT[agent].project)
      : path.join(home, ...LAYOUT[agent].user);
    if (!roots.has(root)) roots.set(root, { agent, scope: options.project ? "project" : "user", root });
  }
  return [...roots.values()];
}

/** "~/.claude/skills" rather than the full path, when it's under home. */
export function displayPath(target: string): string {
  const home = homeDir();
  const relative = path.relative(home, target);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `~${path.sep}${relative}` : target;
}
