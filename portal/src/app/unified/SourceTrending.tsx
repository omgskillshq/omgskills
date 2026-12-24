import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight, Download } from "lucide-react";
import { type SourceTrendingEntry, type SourceTrendingFeed } from "../../../../scripts/source-trending-format.mjs";
import { loadSourceTrending, sourceTrendingDestination, sourceTrendingIsStale } from "./source-trending";
import { Avatar } from "./Avatar";
import { AppLink } from "./AppLink";

type EntryHref = (entry: SourceTrendingEntry) => string | null;

const compactCount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** Lists saved before skills.sh dropped its trending board count the last 24 hours instead. */
function installCount(entry: SourceTrendingEntry) {
  const count = entry.installs ?? entry.installs24h ?? 0;
  return { short: compactCount.format(count),
    label: `${count.toLocaleString("en-US")} ${entry.installs === undefined ? "installs in 24 hours" : "installs"}` };
}

// Today's three-column grid, built like the compact catalog rows it replaced:
// rank, avatar, name, "@owner · installs", and a round open button (link-out arrow when not reviewed).
function SourceTrendingGrid({ entries, onOpen, entryHref }: { entries: SourceTrendingEntry[]; onOpen: (entry: SourceTrendingEntry) => void; entryHref?: EntryHref }) {
  return <div className="ua-trending">{entries.map((entry, index) => {
    const github = entry.source.includes("/");
    const owner = github ? entry.source.split("/")[0] : entry.source;
    const destination = sourceTrendingDestination(entry);
    const installs = installCount(entry);
    const content = <>
      <Avatar src={github ? `https://github.com/${encodeURIComponent(owner)}.png?size=80` : undefined} name={entry.source} />
      <span className="ua-row-text">
        <span className="ua-row-heading">
          <span className="ua-row-name">{entry.name}</span>
          <span className="ua-row-stars ua-row-stars-mobile" aria-label={installs.label}><Download aria-hidden="true" />{installs.short}</span>
        </span>
        <span className="ua-row-description">
          {github ? `@${owner}` : owner}
          <span className="ua-trending-separator" aria-hidden="true"> · </span>
          <span className="ua-trending-stars" aria-label={installs.label}><Download aria-hidden="true" />{installs.short}</span>
        </span>
      </span>
    </>;
    const label = entry.catalogId ? `Open ${entry.name}` : `View ${entry.name} on ${destination.label}, not reviewed`;
    return <div className="ua-row ua-row-compact" key={`${entry.source}:${entry.skillId}`}>
      <span className="ua-rank">{index + 1}</span>
      {entry.catalogId
        ? <AppLink href={entryHref?.(entry) ?? null} className="ua-row-main" onActivate={() => onOpen(entry)} aria-label={label}>{content}</AppLink>
        : <a className="ua-row-main" href={destination.href} target="_blank" rel="noopener noreferrer" aria-label={label}>{content}</a>}
      <span className="ua-row-stars" />
      {entry.catalogId
        ? <AppLink href={entryHref?.(entry) ?? null} className="ua-pill ua-link ua-row-open" aria-label={`${label} details`} title={`${label} details`} onActivate={() => onOpen(entry)}><ChevronRight aria-hidden="true" /></AppLink>
        : <a className="ua-pill ua-link ua-row-open" href={destination.href} target="_blank" rel="noopener noreferrer" tabIndex={-1} aria-hidden="true"><ArrowUpRight aria-hidden="true" /></a>}
    </div>;
  })}</div>;
}

// Ranks count 1, 2, 3 in our list; skills we hide (copies, blocked) leave no gaps.
export function SourceTrendingRows({ entries, onOpen, entryHref }: { entries: SourceTrendingEntry[]; onOpen: (entry: SourceTrendingEntry) => void; entryHref?: EntryHref }) {
  return <div className="ua-source-trending-rows">{entries.map((entry, index) => {
    const github = entry.source.includes("/");
    const destination = sourceTrendingDestination(entry);
    const installs = installCount(entry);
    const content = <>
      <Avatar src={github ? `https://github.com/${encodeURIComponent(entry.source.split("/")[0])}.png?size=80` : undefined} name={entry.source} />
      <span className="ua-row-text"><span className="ua-row-name">{entry.name}</span>
        <span className="ua-row-description">{entry.source}{!entry.catalogId && " · Not reviewed"}</span></span>
      {!entry.catalogId && <ArrowUpRight aria-hidden="true" />}
    </>;
    return <div className="ua-row ua-source-trending-row" key={`${entry.source}:${entry.skillId}`}>
      <span className="ua-rank">{index + 1}</span>
      {entry.catalogId ? <AppLink href={entryHref?.(entry) ?? null} className="ua-row-main" onActivate={() => onOpen(entry)} aria-label={`Open ${entry.name}`}>{content}</AppLink>
        : <a className="ua-row-main" href={destination.href} target="_blank" rel="noopener noreferrer" aria-label={`View ${entry.name} on ${destination.label}, not reviewed`}>{content}</a>}
      <span className="ua-source-trending-installs" aria-label={installs.label}>{installs.short}</span>
    </div>;
  })}</div>;
}

/** "Updated Nov 10, 6:17 AM" for the page heading; says when the snapshot is out of date. */
export function sourceTrendingUpdated(feed: SourceTrendingFeed) {
  const time = new Date(feed.fetchedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return sourceTrendingIsStale(feed) ? `Last updated ${time}` : `Updated ${time}`;
}

/** The whole list; with a limit (Today's grid), at most two skills per repo while there are others to show. */
export function sourceTrendingList(feed: SourceTrendingFeed, limit?: number) {
  if (limit === undefined) return feed.entries;
  const perRepo = new Map<string, number>();
  const first = feed.entries.filter(entry => {
    const repo = entry.source.toLowerCase(), count = perRepo.get(repo) ?? 0;
    perRepo.set(repo, count + 1);
    return count < 2;
  });
  const shown = new Set(first);
  return [...first, ...feed.entries.filter(entry => !shown.has(entry))].slice(0, limit);
}

export function SourceTrending({ limit, onOpen, entryHref, onLoad, grid = false }: {
  limit?: number; onOpen: (entry: SourceTrendingEntry) => void; onLoad?: (feed: SourceTrendingFeed) => void; grid?: boolean;
  /** The page a reviewed entry links to, so the list is real links. */
  entryHref?: EntryHref;
}) {
  const [feed, setFeed] = useState<SourceTrendingFeed>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void loadSourceTrending(controller.signal).then(value => {
      if (!controller.signal.aborted) { setFeed(value); onLoad?.(value); }
    }).catch(error => {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "The list is unavailable.");
    });
    return () => controller.abort();
  }, [revision]);
  if (!feed && !error) return <p className="ua-muted" role="status" aria-label="Loading most installed skills">Loading...</p>;
  const entries = feed ? sourceTrendingList(feed, limit) : [];
  return <div className="ua-source-trending">
    {error && <p className="ua-muted" role="status">{error}{feed && " Showing the previous snapshot."}{" "}
      <button type="button" className="ua-pill" aria-label="Retry most installed skills" onClick={() => setRevision(value => value + 1)}>Retry</button></p>}
    {feed && (grid ? <SourceTrendingGrid entries={entries} onOpen={onOpen} entryHref={entryHref} />
      : <SourceTrendingRows entries={entries} onOpen={onOpen} entryHref={entryHref} />)}
    {feed && !entries.length && <p className="ua-muted">No skills available.</p>}
  </div>;
}
