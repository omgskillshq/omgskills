import { useEffect, useRef, useState, type ReactNode } from "react";
import { Box } from "lucide-react";
import { MY_SKILLS_MCP_URL } from "./McpPanel";

// The app's version of the static /developers/ page (scripts/build-web-library.mjs,
// renderDevelopersPage); keep the two in step.
const site = "https://omgskills.com";
const localConfig = `{
  "mcpServers": {
    "omgskills": {
      "command": "npx",
      "args": ["-y", "omgskills-mcp"]
    }
  }
}`;

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return <button type="button" className="ua-dv-copy-button" aria-label={copied ? `Copied ${label}` : `Copy ${label}`} onClick={async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch { /* Clipboard blocked. */ }
  }}>{copied ? "Copied" : "Copy"}</button>;
}

function CopyField({ value }: { value: string }) {
  return <div className="ua-dv-field">
    <code>{value}</code>
    <CopyButton value={value} label={value} />
  </div>;
}

function Tools({ names, more }: { names: string[]; more?: boolean }) {
  return <ul className="ua-dv-tools" aria-label="Tools">
    {names.map((name) => <li key={name}><code>{name}</code></li>)}
    {more && <li className="ua-dv-more">+ more</li>}
  </ul>;
}

type LinkRow = { title: string; href: string; children: ReactNode };

function Links({ rows }: { rows: LinkRow[] }) {
  return <ul className="ua-dv-links">
    {rows.map(({ title, href, children }) => <li key={title}>
      <a href={href} rel={href.startsWith(site) || href.startsWith("mailto:") ? undefined : "noreferrer"}>
        <span><strong>{title}</strong><span>{children}</span></span>
        <span className="ua-dv-arrow" aria-hidden="true">→</span>
      </a>
    </li>)}
  </ul>;
}

type Tone = "library" | "mine" | "npm" | "openapi" | "status" | "data" | "safety";

function Card({ tone, title, description, aside, children, art }: {
  tone: Tone;
  title: string;
  description?: ReactNode;
  /** Shown beside the title on wide cards, under it otherwise. */
  aside?: ReactNode;
  children?: ReactNode;
  art: ReactNode;
}) {
  return <section className="ua-dv-card" data-tone={tone}>
    <div className={aside ? "ua-dv-body ua-dv-split" : "ua-dv-body"}>
      <div className="ua-dv-heading">
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {aside}
      {children}
    </div>
    <div className="ua-dv-art" aria-hidden="true">
      {art}
      <div className="ua-dv-tint" />
    </div>
  </section>;
}

// Illustrations: flat, grayscale drawings at the bottom of each card; the colour comes only from the card's tint.

const Dots = () => <div className="ua-dv-dots" />;
const Bar = ({ width, className }: { width: string; className: string }) => <div className={`ua-dv-bar ${className}`} style={{ width }} />;

function LibraryArt() {
  const cards = [
    { offset: 44, icon: "a", live: false },
    { offset: 22, icon: "b", live: true },
    { offset: 0, icon: "c", live: true },
    { offset: 22, icon: "b", live: false },
    { offset: 44, icon: "a", live: true },
  ];
  return <div className="ua-dv-gray">
    <Dots />
    <div className="ua-dv-skill-row">
      {cards.map((card, index) => <div key={index} className="ua-dv-skill" style={{ marginTop: card.offset }}>
        <div className="ua-dv-skill-top"><div className={`ua-dv-skill-icon ua-dv-icon-${card.icon}`} /><span data-live={card.live} /></div>
        <Bar width="78%" className="ua-dv-bar-title" />
        <Bar width="92%" className="ua-dv-bar-soft" />
        <Bar width="60%" className="ua-dv-bar-soft" />
        <div className="ua-dv-skill-tags"><span /><span /></div>
        <div className="ua-dv-skill-foot"><span /><Bar width="40%" className="ua-dv-bar-faint" /></div>
      </div>)}
    </div>
  </div>;
}

const agents = [
  { name: "Claude", x: -125, y: 164, logo: <span className="ua-dv-logo-claude" /> },
  { name: "ChatGPT", x: -90, y: 106, logo: <span className="ua-dv-logo-chatgpt" /> },
  { name: "Cursor", x: -34, y: 74, logo: <Box className="ua-dv-logo-cursor" strokeWidth={1.75} /> },
  { name: "Codex", x: 34, y: 74, logo: <span className="ua-dv-logo-tile ua-dv-logo-codex" /> },
  { name: "Grok", x: 90, y: 106, logo: <span className="ua-dv-logo-grok" /> },
  { name: "Muse", x: 125, y: 164, logo: <span className="ua-dv-logo-tile ua-dv-logo-muse" /> },
];

function AgentsArt() {
  return <>
    <Dots />
    <div className="ua-dv-orbit">
      {[180, 260, 380].map((size) => <div key={size} className="ua-dv-ring" style={{ width: size, height: size }} />)}
      <div className="ua-dv-hub" />
      {agents.map((agent) => <div key={agent.name} className="ua-dv-agent" style={{ left: `calc(50% + ${agent.x}px)`, top: agent.y }}>
        {agent.logo}
      </div>)}
    </div>
  </>;
}

function TerminalArt() {
  const line = (dot: string, bar: string, width: string) => <div className="ua-dv-term-line">
    <span className={`ua-dv-term-dot ${dot}`} /><Bar width={width} className={bar} />
  </div>;
  return <div className="ua-dv-gray">
    <Dots />
    <div className="ua-dv-term">
      <div className="ua-dv-term-head">
        <span className="ua-dv-term-light ua-dv-warm" /><span className="ua-dv-term-light" /><span className="ua-dv-term-light" />
        <div className="ua-dv-term-tabs"><span /><span /></div>
      </div>
      {line("ua-dv-warm", "ua-dv-term-strong", "46%")}
      {line("", "ua-dv-term-soft", "68%")}
      {line("", "ua-dv-term-soft", "54%")}
      <div className="ua-dv-term-progress"><span /></div>
      {line("ua-dv-done", "ua-dv-term-strong", "38%")}
      {line("ua-dv-done", "ua-dv-term-soft", "58%")}
      <div className="ua-dv-term-line"><span className="ua-dv-term-dot ua-dv-warm" /><span className="ua-dv-term-cursor" /></div>
    </div>
  </div>;
}

function SpecArt() {
  const child = (left: string, tag: string) => <div className="ua-dv-spec-child" style={{ left }}>
    <div className="ua-dv-spec-child-top"><span className={tag} /><Bar width="40%" className="ua-dv-bar-faint" /></div>
    <Bar width="85%" className="ua-dv-bar-mid" />
    <Bar width="60%" className="ua-dv-bar-soft" />
    <div className="ua-dv-spec-detail">
      <Bar width="70%" className="ua-dv-bar-mid" />
      <Bar width="50%" className="ua-dv-bar-faint" />
      <Bar width="62%" className="ua-dv-bar-faint" />
    </div>
  </div>;
  return <div className="ua-dv-gray ua-dv-spec">
    <Dots />
    <div className="ua-dv-spec-root"><span /><Bar width="60%" className="ua-dv-bar-title" /><i /></div>
    <div className="ua-dv-spec-stem" />
    <div className="ua-dv-spec-branch ua-dv-spec-left" />
    <div className="ua-dv-spec-branch ua-dv-spec-right" />
    {child("calc(50% - min(124px, 31%))", "ua-dv-tag-green")}
    {child("50%", "ua-dv-tag-blue")}
    {child("calc(50% + min(124px, 31%))", "ua-dv-tag-green")}
  </div>;
}

function GaugeArt() {
  return <div className="ua-dv-gray">
    <Dots />
    <div className="ua-dv-gauge-ticks" />
    <div className="ua-dv-gauge-arc" />
    <div className="ua-dv-gauge-dash" />
    <div className="ua-dv-gauge-face">
      <span className="ua-dv-gauge-status" />
      <Bar width="56px" className="ua-dv-bar-title" />
      <div className="ua-dv-gauge-bars">
        {[60, 85, 70, 100, 40, 90, 80].map((height, index) => <span key={index} data-warn={index === 4} style={{ height: `${height}%` }} />)}
      </div>
    </div>
  </div>;
}

function TableArt() {
  const rows = [
    { name: "80%", meta: "55%", pill: "green" },
    { name: "62%", meta: "70%", pill: "blue" },
    { name: "88%", meta: "45%", pill: "green" },
    { name: "70%", meta: "60%", pill: "amber" },
    { name: "76%", meta: "50%", pill: "green" },
    { name: "58%", meta: "66%", pill: "blue" },
  ];
  return <>
    <div className="ua-dv-gray ua-dv-dots ua-dv-dots-full" />
    <div className="ua-dv-gray">
      <div className="ua-dv-table-back" />
      <div className="ua-dv-table">
        <div className="ua-dv-table-row ua-dv-table-head">
          <div />
          {["40%", "50%", "70%", "80%"].map((width, index) => <Bar key={index} width={width} className="ua-dv-bar-head" />)}
        </div>
        {rows.map((row, index) => <div key={index} className="ua-dv-table-row">
          <span className="ua-dv-table-check" />
          <Bar width={row.name} className="ua-dv-bar-faint" />
          <Bar width={row.meta} className="ua-dv-bar-soft" />
          <span className={`ua-dv-table-pill ua-dv-pill-${row.pill}`} />
          <div className="ua-dv-table-spark">{[40, 70, 55, 100, 80].map((height, bar) => <span key={bar} data-peak={bar === 3} style={{ height: `${height}%` }} />)}</div>
        </div>)}
      </div>
    </div>
  </>;
}

function ShieldArt() {
  const badges = [
    { x: "-", y: 66, tone: "warm", mark: "ring" },
    { x: "+", y: 66, tone: "violet", mark: "square" },
    { x: "-", y: 200, tone: "green", mark: "lines" },
    { x: "+", y: 200, tone: "blue", mark: "ring" },
  ];
  return <div className="ua-dv-gray ua-dv-shield-art">
    <Dots />
    <div className="ua-dv-shield-ring" />
    <div className="ua-dv-shield-ring ua-dv-shield-ring-inner" />
    <div className="ua-dv-shield">
      <div>
        <svg width="48" height="48" viewBox="0 0 48 48"><path d="M12 25 L21 34 L37 16" /></svg>
      </div>
    </div>
    {badges.map((badge, index) => <div key={index} className={`ua-dv-badge ua-dv-badge-${badge.tone}`}
      style={{ left: `calc(50% ${badge.x} min(110px, 28%))`, top: badge.y }}>
      <span className={`ua-dv-badge-${badge.mark}`} />
    </div>)}
  </div>;
}

export function DevelopersPage() {
  return <div className="ua-dev">
    <section className="ua-dev-intro">
      <h2>When to use omgskills</h2>
      <p>Use omgskills to find trusted skills for Claude Code, Codex, and other agents, and to use your own skill library from any agent.</p>
      <p><strong>Discover:</strong> search the public catalog by task, tool, or creator through the read-only MCP endpoint, Markdown mirrors,
        or JSON manifests. For supported skills, <code>get_install_plan</code> returns commit-pinned installation instructions for your
        agent to run locally; the server itself does not write files.</p>
      <p><strong>Your library:</strong> connect the My skills MCP to any agent that supports MCP, such as Claude, ChatGPT, Cursor, Codex,
        Grok, or Muse, and sign in. The agent can then search and read the skills in your omgskills library, so the same skills work
        in every agent without copying files. It can also read the Sets you own or were invited to, so teammates without a Mac
        get the same skills. Both servers are read-only.</p>
    </section>
    <div className="ua-dv-grid">
      <Card tone="library" title="Library MCP" art={<LibraryArt />}
        description="Public, read-only, no authentication. Search, read and get install plans for any skill in the catalog."
        aside={<div className="ua-dv-stack">
          <CopyField value={`${site}/mcp`} />
          <Tools names={["search_skills", "get_skill", "get_install_plan", "get_skill_content", "related_skills"]} more />
        </div>} />
      <Card tone="mine" title="My skills MCP" art={<AgentsArt />}
        description="Add as a custom connector in any agent, then sign in. Local-only skills and anything with a key or password are never shared. See and disconnect agents in the app under MCP.">
        <CopyField value={MY_SKILLS_MCP_URL} />
        <Tools names={["search_my_skills", "read_my_skill", "read_skill_file", "list_my_sets", "read_set", "read_set_skill"]} />
      </Card>
      <Card tone="npm" title="npm local MCP" art={<TerminalArt />}
        description="The same catalog over stdio, for agents that prefer a local server.">
        <CopyField value="npx -y omgskills-mcp" />
        <div className="ua-dv-json">
          <CopyButton value={localConfig} label="MCP config" />
          <pre>{localConfig}</pre>
        </div>
      </Card>
      <Card tone="openapi" title="OpenAPI specification" art={<SpecArt />}
        description="Machine-readable description of every public endpoint: catalog manifest, data assets, discovery files, and the hosted MCP server.">
        <CopyField value={`${site}/openapi.json`} />
      </Card>
      <Card tone="status" title="Status & support" art={<GaugeArt />}>
        <Links rows={[
          { title: "MCP health", href: `${site}/mcp/health`, children: "Live catalog status and loaded skill count." },
          { title: "Contact", href: "mailto:hi@omgskills.com", children: "Questions, corrections, and support: hi@omgskills.com" },
        ]} />
      </Card>
      <Card tone="data" title="Public data" art={<TableArt />}
        description="Markdown mirrors and JSON manifests of the public catalog, free to read and index."
        aside={<Links rows={[
          { title: "Agent guide", href: `${site}/agents.md`, children: "When to use omgskills and the preferred machine-readable access paths." },
          { title: "Catalog manifest", href: `${site}/data/crawl4/manifest.json`, children: "Current public data assets and hashes." },
          { title: "AI catalog", href: `${site}/.well-known/ai-catalog.json`, children: "ARD discovery manifest for the hosted MCP server." },
          { title: "Markdown library", href: `${site}/library/index.md`, children: "Profiles, collections, and selected skill pages." },
          { title: "Curated export", href: `${site}/llms-gold.txt`, children: "One-file export of the generated Gold library." },
        ]} />} />
      <Card tone="safety" title="Links & safety" art={<ShieldArt />}
        description="The Library MCP reads only public catalog data. The My skills MCP reads only your own skills, after you sign in. Neither installs skills, writes files, or runs shell commands.">
        <Links rows={[
          { title: "Command line", href: "https://www.npmjs.com/package/omgskills", children: "Install Sets and skills from any terminal: npx omgskills add <Set link>." },
          { title: "npm package", href: "https://www.npmjs.com/package/omgskills-mcp", children: "Install the local MCP server." },
          { title: "Source", href: "https://github.com/omgskillshq/omgskills", children: "Repository, documentation, and issue tracking." },
        ]} />
      </Card>
    </div>
  </div>;
}
