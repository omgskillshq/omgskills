import { useEffect, useRef, useState } from "react";
import type { PortalApi } from "../../portal-api";
import type { PortalSet, LoadState } from "../../app/model";
import { startSetRead } from "../read-session";
import { PortalApiError } from "../../api-error";

type Result = { key: string; id: string; set: PortalSet | null; state: LoadState; error: string; refreshing?: boolean };

/**
 * What the Set's page shows after a read failed. A failed reload keeps the Set already on screen, marked out of
 * date, like the account keeps its last loaded data. A Set that is gone (deleted, or no longer shared) is not kept:
 * its page would look live, with controls that can only fail.
 */
export function afterFailedRead(previous: Result, id: string, key: string, error: unknown): Result {
  const gone = error instanceof PortalApiError && error.status === 404;
  const message = gone ? "This Set no longer exists, or isn't shared with you any more."
    : error instanceof Error ? error.message : "Could not load this set.";
  return !gone && previous.id === id && previous.set ? { ...previous, key, error: message, refreshing: true }
    : { key, id, set: null, state: "error", error: message };
}

export function useSetDetail(api: PortalApi, id: string, revision: number, enabled: boolean) {
  const apiRef = useRef(api);
  apiRef.current = api;
  const [attempt, setAttempt] = useState(0);
  const key = `${id}:${revision}:${attempt}:${enabled}`;
  const [result, setResult] = useState<Result>({ key: "", id: "", set: null, state: "loading", error: "" });
  useEffect(() => {
    if (!enabled || !id) return;
    return startSetRead((path, init) => apiRef.current(path, init), id,
      set => setResult({ key, id, set: { ...set, membershipSkillIds: set.role === "owner" && !set.items.some(item => item.kind === "synced" && !item.syncedSkillId)
        ? set.items.flatMap(item => item.syncedSkillId ? [item.syncedSkillId] : []) : undefined }, state: "ready", error: "" }),
      error => setResult(previous => afterFailedRead(previous, id, key, error)));
  }, [id, key, enabled]);
  // A reload of the same Set (an account refresh, a save) keeps the loaded one on screen until the new answer lands.
  const current = enabled && id && result.key === key ? result
    : enabled && id && result.id === id && result.set ? { set: result.set, state: "ready" as const, error: "", refreshing: true }
    : { set: null, state: id && enabled ? "loading" as const : "ready" as const, error: "" };
  return { ...current, retry: () => setAttempt(value => value + 1) };
}
