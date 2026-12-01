# omgskills

Install agent skills into Claude Code, Codex and Cursor from any terminal: Windows, Linux or Mac.

```sh
npx omgskills add https://omgskills.com/u/<handle>/sets/<set>   # a Set, kept up to date
npx omgskills add anthropics/skills:pdf                         # a skill from the library
npx omgskills add my-skill                                      # one of My skills
```

Needs Node.js 20 or later. No other installs.

## Commands

| Command | What it does |
| --- | --- |
| `add <Set link>` | Installs every skill in a Set. `update` brings in the Set's changes. |
| `add <skill link or ID>` | Installs a library skill (a link from omgskills.com/library, or an ID from `search`). |
| `add <name>` | Installs one of My skills, or suggests library skills with that name. |
| `search <words>` | Searches the library, and My skills when you're signed in. |
| `mine` | Lists My skills. |
| `update` | Updates every Set and skill installed with this command. |
| `list` | Shows what's installed and where. |
| `remove <name or Set link>` | Removes a skill or a whole Set. |
| `login`, `logout` | Signs this computer in or out. |

Options: `--project` installs into the current folder (for this project only). `--agent claude,codex,cursor`
picks the agents; by default it installs for every one found on this computer.

## How it works

- **Where skills go:** `~/.claude/skills`, `~/.codex/skills` and `~/.cursor/skills` (with `--project`:
  `.claude/skills`, `.agents/skills` and `.cursor/skills` in the current folder). Plain files, no links.
- **Checked downloads:** every file is checked against the exact version omgskills pinned (git hashes), from
  GitHub for public skills and from omgskills for private ones. If anything doesn't match, nothing is installed.
- **Your changes are kept:** if you edit an installed skill, `update` and `remove` leave it alone and say so.
  A folder that wasn't installed by this command is never touched.
- **Sign-in only when needed:** public Sets and library skills need no account. For invite-only Sets, private
  skills and My skills, it shows a short code; approve it on omgskills.com and this computer gets its own
  sign-in (it appears in Settings > Devices, where you can remove it). Works over SSH.
- **Safety scans:** a private skill whose current version the safety scan flagged isn't installed; it waits
  until you've looked at it on omgskills.com.

Sign-in and the install list live in `~/.config/omgskills` (`%APPDATA%\omgskills` on Windows), readable only by you.

## License

MIT
