// The person's own activity, newest first: skills added to My skills or removed, favorites, and their Sets (made,
// deleted, shared, what went in and out, updates approved). From the last year.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PortalApiError } from "../../api-error";
import type { PortalApi } from "../../portal-api";
import { updatePolicies, updatePolicyLabels, type UpdatePolicy } from "../model";

export type ActivityEntry = {
  id: string;
  at: string;
  event: (typeof events)[number];
  skill: string | null;
  set: { id: string | null; name: string } | null;
  detail: string | null;
};

const events = ["skill_added", "skill_removed", "skill_favorited", "skill_unfavorited", "set_created", "set_deleted",
  "set_skill_added", "set_skill_removed", "set_visibility", "set_invited", "set_uninvited", "set_update_approved",
  "set_policy_changed"] as const;
const skillEvents: string[] = ["skill_added", "skill_removed", "skill_favorited", "skill_unfavorited", "set_skill_added",
  "set_skill_removed", "set_update_approved"];
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** The server's entries, checked one by one; one that doesn't read is left out (a newer kind, say). */
export function parseActivity(value: unknown): ActivityEntry[] | null {
  const entries = (value as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return null;
  return entries.flatMap((raw): ActivityEntry[] => {
    const v = raw as Partial<Record<keyof ActivityEntry, unknown>> | null;
    if (!v || !isText(v.id) || !isText(v.at) || Number.isNaN(Date.parse(v.at))) return [];
    const event = v.event as ActivityEntry["event"];
    if (!events.includes(event)) return [];
    const set = v.set as { id?: unknown; name?: unknown } | null | undefined;
    const parsedSet = set && isText(set.name) ? { id: isText(set.id) ? set.id : null, name: set.name } : null;
    if (event.startsWith("set_") && !parsedSet) return [];
    if (skillEvents.includes(event) && !isText(v.skill)) return [];
    if (["set_visibility", "set_invited", "set_uninvited", "set_policy_changed"].includes(event) && !isText(v.detail)) return [];
    return [{ id: v.id, at: v.at, event, skill: isText(v.skill) ? v.skill : null, set: parsedSet,
      detail: isText(v.detail) ? v.detail : null }];
  });
}

export async function loadActivity(api: PortalApi): Promise<ActivityEntry[]> {
  const entries = parseActivity(await api<unknown>("/api/portal/activity", { cache: "no-store" }));
  if (!entries) throw new Error("Unexpected activity response.");
  return entries;
}

const visibilityText: Record<string, string> = { public: "public", restricted: "invite only", private: "only visible to you" };

/** What the person did, as a sentence; the Set's name is `set` (a link while the Set is there). */
export function activityText(entry: ActivityEntry, set: ReactNode = entry.set?.name): ReactNode {
  const skill = entry.skill;
  switch (entry.event) {
    case "skill_added": return <>Added {skill} to My skills</>;
    case "skill_removed": return <>Removed {skill} from My skills</>;
    case "skill_favorited": return <>Favorited {skill}</>;
    case "skill_unfavorited": return <>Removed {skill} from Favorites</>;
    case "set_created": return <>Created the Set {set}</>;
    case "set_deleted": return <>Deleted the Set {set}</>;
    case "set_skill_added": return <>Added {skill} to {set}</>;
    case "set_skill_removed": return <>Took {skill} out of {set}</>;
    case "set_visibility": return <>Made {set} {visibilityText[entry.detail!] ?? entry.detail}</>;
    case "set_invited": return <>Invited {entry.detail} to {set}</>;
    case "set_uninvited": return <>Removed {entry.detail} from {set}</>;
    case "set_update_approved": return <>Updated {skill} in {set}</>;
    case "set_policy_changed": return <>Set updates for {set} to {updatePolicies.includes(entry.detail as UpdatePolicy)
      ? updatePolicyLabels[entry.detail as UpdatePolicy] : entry.detail}</>;
  }
}

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; entries: ActivityEntry[] };

export function ActivityPanel({ api, denied, openSet }: { api: PortalApi; denied: () => void; openSet: (id: string) => void }) {
  const callbacks = useRef({ api, denied });
  callbacks.current = { api, denied };
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    loadActivity(callbacks.current.api).then(entries => { if (live) setLoaded({ state: "ready", entries }); }, cause => {
      if (!live) return;
      if (cause instanceof PortalApiError && cause.status === 401) callbacks.current.denied();
      setLoaded({ state: "error", message: cause instanceof Error && cause.message ? cause.message : "Activity could not be loaded." });
    });
    return () => { live = false; };
  }, [attempt]);
  return <div className="ua-account-page ua-activity">
    {loaded.state === "loading" && <p className="ua-muted" role="status">Loading activity…</p>}
    {loaded.state === "error" && <div className="ua-set-history">
      <p role="alert">{loaded.message}</p>
      <button type="button" className="ua-pill" onClick={() => setAttempt(n => n + 1)}>Try again</button>
    </div>}
    {loaded.state === "ready" && !loaded.entries.length && <p className="ua-muted">Nothing yet. Skills you add or remove,
      favorites, and changes to your Sets show here.</p>}
    {loaded.state === "ready" && loaded.entries.length > 0 && <>
      <ol className="ua-set-history" aria-label="Activity">
        {loaded.entries.map(entry => <li key={entry.id}>
          <span>{activityText(entry, entry.set?.id
            ? <button type="button" className="ua-link" onClick={() => openSet(entry.set!.id!)}>{entry.set.name}</button>
            : entry.set?.name)}</span>
          <time className="ua-muted" dateTime={entry.at}>{when(entry.at)}</time>
        </li>)}
      </ol>
      <p className="ua-muted">The last year of activity.</p>
    </>}
  </div>;
}
