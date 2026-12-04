// The Set owner's look at the Set's history: which skill moved to a newer version, who approved it (or auto-update, or
// a shared copy switched to the library skill it matched), and changes to the Set's updates setting. Newest first.

import { useEffect, useState } from "react";
import { updatePolicies, updatePolicyLabels, type UpdatePolicy } from "../model";

export type SetHistoryEntry = {
  id: string;
  at: string;
  event: "update_approved" | "update_auto" | "library_linked" | "public_linked" | "item_added" | "item_removed" | "policy_changed";
  skill: string | null;
  policy: UpdatePolicy | null;
  /** "you", the person's name, or null: auto-update, or a person whose account is gone. */
  by: string | null;
};

const events = ["update_approved", "update_auto", "library_linked", "public_linked", "item_added", "item_removed", "policy_changed"] as const;
const isText = (value: unknown): value is string => typeof value === "string";

/** The server's history, checked entry by entry; null when it isn't one. */
export function parseSetHistory(value: unknown): SetHistoryEntry[] | null {
  const entries = (value as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return null;
  const parsed = entries.map((raw): SetHistoryEntry | null => {
    const v = raw as Partial<Record<keyof SetHistoryEntry, unknown>> | null;
    if (!v || !isText(v.id) || !isText(v.at) || Number.isNaN(Date.parse(v.at))
      || !events.includes(v.event as SetHistoryEntry["event"]) || (v.by !== null && !isText(v.by))) return null;
    const event = v.event as SetHistoryEntry["event"];
    if (event === "policy_changed" ? !updatePolicies.includes(v.policy as UpdatePolicy) : !isText(v.skill)) return null;
    return {
      id: v.id, at: v.at, event,
      skill: event === "policy_changed" ? null : v.skill as string,
      policy: event === "policy_changed" ? v.policy as UpdatePolicy : null,
      by: v.by as string | null,
    };
  });
  return parsed.every((entry): entry is SetHistoryEntry => entry !== null) ? parsed : null;
}

/** What happened, in a sentence. */
export function historyText(entry: SetHistoryEntry) {
  const who = entry.by === "you" ? "You" : entry.by ?? "Someone";
  if (entry.event === "update_auto") return `${entry.skill} updated automatically`;
  if (entry.event === "library_linked") return `${entry.skill} switched to the library's version`;
  if (entry.event === "public_linked") return `${entry.skill} now installs from its public GitHub source`;
  if (entry.event === "update_approved") return `${who} updated ${entry.skill}`;
  if (entry.event === "item_added") return `${who} added ${entry.skill}`;
  if (entry.event === "item_removed") return `${who} took out ${entry.skill}`;
  // No person: omgskills changed it (Sets switched to Automatic), or the person's account is gone.
  if (entry.by === null) return `Updates set to ${updatePolicyLabels[entry.policy!]}`;
  return `${who} set updates to ${updatePolicyLabels[entry.policy!]}`;
}

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; entries: SetHistoryEntry[] };

export function SetHistory({ load }: { load: () => Promise<SetHistoryEntry[]> }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    load().then(entries => { if (live) setLoaded({ state: "ready", entries }); },
      failure => { if (live) setLoaded({ state: "error", message: failure instanceof Error ? failure.message : "Couldn't load the history." }); });
    return () => { live = false; };
  // `load` is stable for one Set; a retry bumps `attempt`.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);
  if (loaded.state === "loading") return <p className="ua-muted">Loading the history…</p>;
  if (loaded.state === "error") return <div className="ua-set-history">
    <p role="alert">{loaded.message}</p>
    <button type="button" className="ua-pill" onClick={() => setAttempt(n => n + 1)}>Try again</button>
  </div>;
  if (!loaded.entries.length) return <p className="ua-muted">Nothing yet. Skills added, taken out or moved to a newer version show here, with who did it.</p>;
  return <ol className="ua-set-history" aria-label="Set history">
    {loaded.entries.map(entry => <li key={entry.id}>
      <span>{historyText(entry)}</span>
      <time className="ua-muted" dateTime={entry.at}>{when(entry.at)}</time>
    </li>)}
  </ol>;
}
