export const CATALOG_DOWNLOAD_STORE: string;
export const CATALOG_DOWNLOADS_PER_DAY: number;
export const LARGE_CATALOG_FILE: RegExp;

type CounterStore = {
  getWithMetadata(key: string, options?: { consistency?: "strong" | "eventual" }): Promise<{ data: string; etag?: string } | null>;
  set(key: string, value: string, options?: { onlyIfNew: true } | { onlyIfMatch: string }): Promise<{ modified: boolean }>;
  delete(key: string): Promise<unknown>;
  list(options?: { directories?: boolean; prefix?: string }): Promise<{ blobs: { key: string }[]; directories: string[] }>;
};

export function utcDay(time: number): string;
export function counterKey(time: number, address: string): string;
export function secondsUntilReset(time: number): number;
export function expiredDays(directories: string[], time: number): string[];
export function createCatalogDownloadLimiter(options: {
  store: () => Pick<CounterStore, "getWithMetadata" | "set">;
  limit?: number;
  now?: () => number;
  timeoutMs?: number;
}): (request: Request, context: { ip?: string }) => Promise<Response | undefined>;
export function removeExpiredCounters(
  store: Pick<CounterStore, "list" | "delete">,
  options?: { now?: () => number; deadline?: number },
): Promise<{ removed: number; finished: boolean }>;
