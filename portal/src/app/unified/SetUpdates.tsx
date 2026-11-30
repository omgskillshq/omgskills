// The Set owner's review of newer versions of skills in the Set (their own saves, or the library's), before they go in.
// Each skill shows what changed and what the scan found in the new version; "Update in Set" moves exactly that version.

import { useEffect, useState } from "react";
import type { CloudScan } from "../../cloud-save/cloud-save";
import { parseScan } from "../../cloud-save/scan-findings";
import { SetItemScan } from "./SetItemScan";

export type DiffLine = { kind: "same" | "added" | "removed"; text: string } | { kind: "gap"; count: number };
export type FileChange = { path: string; change: "added" | "changed" | "removed" };
export type SetItemUpdate = {
  itemId: string;
  name: string;
  /** Saved by the owner, or a library skill's newer version. */
  source: "saved" | "library";
  current: { releaseId: string; savedAt: string };
  newest: { releaseId: string; savedAt: string; scan: CloudScan | null; shareable: boolean };
  files: FileChange[];
  skillMd: { lines: DiffLine[]; tooLong: boolean; unreadable?: boolean } | null;
  /** Someone else's skill (a contributor's), not the reader's own. */
  byContributor?: boolean;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isText = (value: unknown): value is string => typeof value === "string";

/** The server's review, checked field by field; null when it isn't one. */
export function parseSetItemUpdate(value: unknown, itemId: string): SetItemUpdate | null {
  const v = value as Partial<Record<keyof SetItemUpdate, unknown>> | null;
  if (!v || v.itemId !== itemId || !isText(v.name) || (v.source !== "saved" && v.source !== "library")) return null;
  const current = v.current as { releaseId?: unknown; savedAt?: unknown } | undefined;
  const newest = v.newest as { releaseId?: unknown; savedAt?: unknown; scan?: unknown; shareable?: unknown } | undefined;
  if (!current || !isText(current.releaseId) || !uuid.test(current.releaseId) || !isText(current.savedAt)) return null;
  if (!newest || !isText(newest.releaseId) || !uuid.test(newest.releaseId) || !isText(newest.savedAt)
    || typeof newest.shareable !== "boolean") return null;
  const scan = parseScan(newest.scan);
  if (scan === undefined || !Array.isArray(v.files)) return null;
  const files = v.files.filter((file): file is FileChange => !!file && isText(file.path)
    && ["added", "changed", "removed"].includes(file.change));
  if (files.length !== v.files.length) return null;
  let skillMd: SetItemUpdate["skillMd"] = null;
  if (v.skillMd !== null) {
    const md = v.skillMd as { lines?: unknown; tooLong?: unknown; unreadable?: unknown } | undefined;
    if (!md || !Array.isArray(md.lines) || typeof md.tooLong !== "boolean") return null;
    const lines = md.lines.filter((line): line is DiffLine => !!line && (line.kind === "gap"
      ? Number.isInteger(line.count) : ["same", "added", "removed"].includes(line.kind) && isText(line.text)));
    if (lines.length !== md.lines.length) return null;
    skillMd = { lines, tooLong: md.tooLong, ...(md.unreadable === true ? { unreadable: true } : {}) };
  }
  return {
    itemId, name: v.name, source: v.source,
    current: { releaseId: current.releaseId, savedAt: current.savedAt },
    newest: { releaseId: newest.releaseId, savedAt: newest.savedAt, scan, shareable: newest.shareable },
    files, skillMd,
    ...((value as { byContributor?: unknown }).byContributor === true ? { byContributor: true } : {}),
  };
}

function day(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

const changeWord = { added: "Added", changed: "Changed", removed: "Removed" } as const;

function Diff({ lines }: { lines: DiffLine[] }) {
  return <pre className="ua-diff" aria-label="SKILL.md changes">
    {lines.map((line, index) => line.kind === "gap"
      ? <span key={index} className="ua-diff-gap">{line.count === 1 ? "1 line unchanged" : `${line.count} lines unchanged`}</span>
      : <span key={index} className={`ua-diff-${line.kind}`}>
        <span className="ua-diff-sign" aria-label={line.kind === "same" ? undefined : line.kind}>
          {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>{line.text || " "}
      </span>)}
  </pre>;
}

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; update: SetItemUpdate };

/** One skill's review: loaded when shown, applied as the exact version shown. */
function SkillUpdate({ name, load, apply, busy }: {
  name: string;
  load: () => Promise<SetItemUpdate>;
  apply: (update: SetItemUpdate) => Promise<void>;
  busy: boolean;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    load().then(update => { if (live) setLoaded({ state: "ready", update }); },
      failure => { if (live) setLoaded({ state: "error", message: failure instanceof Error ? failure.message : "Couldn't load the changes." }); });
    return () => { live = false; };
  // `load` is stable for one item; a retry bumps `attempt`.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);
  if (loaded.state === "loading") return <section className="ua-set-update"><h3>{name}</h3><p className="ua-muted">Loading the changes…</p></section>;
  if (loaded.state === "error") return <section className="ua-set-update"><h3>{name}</h3>
    <p role="alert">{loaded.message}</p>
    <button type="button" className="ua-pill" onClick={() => setAttempt(n => n + 1)}>Try again</button>
  </section>;
  const { update } = loaded;
  const otherFiles = update.files.filter(file => file.path !== "SKILL.md");
  return <section className="ua-set-update" aria-label={update.name}>
    <h3>{update.name}</h3>
    <p className="ua-muted">{update.source === "library" ? "New in the library" : "Saved"} {day(update.newest.savedAt)} · the Set has the {day(update.current.savedAt)} version</p>
    {update.newest.shareable && update.skillMd && (update.skillMd.unreadable
      ? <div className="ua-set-update-retry">
        <p className="ua-muted">SKILL.md changed, but it couldn't be read right now. Load it again to see the changes before you update.</p>
        <button type="button" className="ua-pill" onClick={() => setAttempt(n => n + 1)}>Try again</button>
      </div>
      : update.skillMd.tooLong
      ? <p className="ua-muted">SKILL.md changed. It's too long to compare here.</p>
      : <Diff lines={update.skillMd.lines} />)}
    {update.newest.shareable && !update.skillMd && <p className="ua-muted">SKILL.md is the same.</p>}
    {update.newest.shareable && otherFiles.length > 0 && <ul className="ua-set-update-files" aria-label="Other files">
      {otherFiles.map(file => <li key={file.path}><span className={`ua-file-change ua-file-${file.change}`}>{changeWord[file.change]}</span> {file.path}</li>)}
    </ul>}
    {/* Library skills are scanned only when we've picked them for a collection: no "not scanned yet" for the rest. */}
    {(update.source === "saved" || update.newest.scan) && <SetItemScan scan={update.newest.scan} />}
    {error && <p role="alert">{error}</p>}
    {update.newest.shareable
      // Never moved in unseen: an unreadable SKILL.md has to load first.
      ? <button type="button" className="ua-pill ua-primary" disabled={busy || applying || update.skillMd?.unreadable === true} onClick={() => {
        setApplying(true); setError("");
        apply(update).catch(failure => {
          setError(failure instanceof Error ? failure.message : "Couldn't update the Set.");
          // A newer save since this review: show that one instead.
          setAttempt(n => n + 1);
        }).finally(() => setApplying(false));
      }}>{applying ? "Updating…" : "Update in Set"}</button>
      : <p className="ua-muted">This version has a key or password{update.byContributor ? "" : " you confirmed"}, so it can't be shared. The Set keeps the {day(update.current.savedAt)} version.</p>}
  </section>;
}

/** Every skill in the Set with a newer version, reviewed one by one. */
export function SetUpdates({ items, load, apply, busy }: {
  items: { itemId: string; name: string }[];
  load: (itemId: string) => Promise<SetItemUpdate>;
  apply: (update: SetItemUpdate) => Promise<void>;
  busy: boolean;
}) {
  if (!items.length) return <p className="ua-muted">The Set has the newest version of every skill.</p>;
  return <div className="ua-set-updates">
    <p className="ua-muted">People in this Set get a version only after you update it here.</p>
    {items.map(item => <SkillUpdate key={item.itemId} name={item.name} busy={busy}
      load={() => load(item.itemId)} apply={apply} />)}
  </div>;
}
