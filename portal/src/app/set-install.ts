// Only accept the existing server-issued group protocol, never an arbitrary href.
function setPageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const link = new URL(value);
    if (link.protocol !== "omgskills:" || link.hostname !== "group" || link.username || link.password ||
      link.port || link.pathname || link.hash || [...link.searchParams.keys()].join() !== "url") return null;
    const target = new URL(link.searchParams.get("url") || "");
    if (target.origin !== "https://omgskills.com" || target.username || target.password || target.search || target.hash ||
      !/^\/u\/[a-z0-9][a-z0-9-]*\/sets\/[a-z0-9][a-z0-9-]*\/?$/.test(target.pathname)) return null;
    return target.href;
  } catch { return null; }
}

export function setInstallLink(value: unknown, enabled: boolean, local: boolean): string | null {
  if (!enabled || local) return null;
  return setPageUrl(value) ? value as string : null;
}

/** The command that installs this Set from any terminal (Windows, Linux or Mac): `npx omgskills add <Set page>`. */
export function setTerminalCommand(value: unknown, local: boolean): string | null {
  if (local) return null;
  const url = setPageUrl(value);
  return url ? `npx omgskills add ${url}` : null;
}
