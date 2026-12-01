import { add, list, login, logout, mine, remove, search, update, type Context } from "./commands.js";
import { HttpError, UserError } from "./http.js";
import { consoleOutput, plain } from "./output.js";
import { SkillPackageValidationError } from "./skill-package.js";
import { withStateLock } from "./state.js";
import { parseAgents } from "./targets.js";
import { VERSION } from "./version.js";

const HELP = `omgskills ${VERSION}: install agent skills into Claude Code, Codex and Cursor.

  npx omgskills add <Set link>         Install a Set and keep it updated
  npx omgskills add <skill link | ID>  Install a skill from the library
  npx omgskills add <name>             Install one of My skills (or find it in the library)
  npx omgskills search <words>         Search the library (and My skills, when signed in)
  npx omgskills mine                   List My skills
  npx omgskills update                 Update everything installed here
  npx omgskills list                   Show what's installed
  npx omgskills remove <name | Set>    Remove a skill or a Set
  npx omgskills login | logout         Sign this computer in or out

Options:
  --project          Install into this folder (for this project) instead of for you
  --agent <names>    Only these: claude, codex, cursor (comma-separated). Default: every one found
  -h, --help         Show this
  -v, --version      Show the version

Skills install as plain files into each agent's skills folder. Skills you change are never overwritten.
More: https://omgskills.com/developers/`;

type Parsed = { command: string | null; args: string[]; agents: string | undefined; project: boolean; help: boolean; version: boolean };

export function parseArgs(argv: string[]): Parsed {
  const parsed: Parsed = { command: null, args: [], agents: undefined, project: false, help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--") {
      parsed.args.push(...argv.slice(index + 1));
      break;
    }
    if (value === "-h" || value === "--help") parsed.help = true;
    else if (value === "-v" || value === "--version") parsed.version = true;
    else if (value === "--project" || value === "-p") parsed.project = true;
    else if (value === "--agent" || value === "--agents" || value === "-a") {
      parsed.agents = argv[index + 1];
      index += 1;
      if (parsed.agents === undefined) throw new UserError("--agent needs a name: claude, codex or cursor.");
    } else if (value.startsWith("--agent=") || value.startsWith("--agents=")) parsed.agents = value.slice(value.indexOf("=") + 1);
    else if (value.startsWith("-") && value.length > 1) throw new UserError(`Unknown option ${value}. See npx omgskills --help.`);
    else if (parsed.command === null) parsed.command = value.toLowerCase();
    else parsed.args.push(value);
  }
  return parsed;
}

const ALIASES: Record<string, string> = { install: "add", i: "add", find: "search", ls: "list", rm: "remove", uninstall: "remove", upgrade: "update", signin: "login", "sign-in": "login", signout: "logout", "sign-out": "logout" };

export async function main(argv: string[]): Promise<number> {
  const out = consoleOutput();
  try {
    const parsed = parseArgs(argv);
    if (parsed.version) {
      out.line(VERSION);
      return 0;
    }
    const command = parsed.command ? ALIASES[parsed.command] ?? parsed.command : null;
    if (parsed.help || !command || command === "help") {
      out.line(HELP);
      return 0;
    }
    let agents;
    try {
      agents = parseAgents(parsed.agents);
    } catch (error) {
      throw new UserError((error as Error).message);
    }
    const ctx: Context = { out, agents, project: parsed.project ? process.cwd() : null };
    const rest = parsed.args.join(" ");
    switch (command) {
      case "add": {
        if (!parsed.args.length) throw new UserError("Say what to add: npx omgskills add <Set link | skill link | name>");
        let status = 0;
        for (const item of parsed.args) status = Math.max(status, await withStateLock(() => add(ctx, item)));
        return status;
      }
      case "search": return await search(ctx, rest);
      case "mine": return await mine(ctx);
      case "update": return await withStateLock(() => update(ctx));
      case "list": return await list(ctx);
      case "remove": {
        if (!parsed.args.length) throw new UserError("Say what to remove: npx omgskills remove <name | Set link>");
        let status = 0;
        for (const item of parsed.args) status = Math.max(status, await withStateLock(() => remove(ctx, item)));
        return status;
      }
      case "login": return await login(ctx);
      case "logout": return await logout(ctx);
      default:
        throw new UserError(`Unknown command ${plain(command, 40)}. See npx omgskills --help.`);
    }
  } catch (error) {
    if (error instanceof UserError) out.warn(error.message);
    else if (error instanceof SkillPackageValidationError) out.warn(`That skill's files didn't pass our checks (${error.code}), so nothing was installed.`);
    else if (error instanceof HttpError) out.warn(error.status === 429 ? "omgskills is busy. Try again in a minute." : `omgskills answered ${error.status}: ${plain(error.message)}`);
    else out.warn(`Something went wrong: ${error instanceof Error ? plain(error.message) : String(error)}`);
    return 1;
  }
}
