import { siteOrigin } from "./http.js";

export type AddRequest =
  | { kind: "set"; handle: string; slug: string }
  | { kind: "library"; id?: string; page?: string }
  | { kind: "name"; name: string };

const SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;

function setFromPath(parts: string[]): AddRequest | null {
  const [first, handle, third, fourth] = parts;
  if ((first === "u" || first === "profiles") && handle && third === "sets" && fourth && parts.length === 4) {
    return SEGMENT.test(handle) && SEGMENT.test(fourth) ? { kind: "set", handle: handle.toLowerCase(), slug: fourth.toLowerCase() } : null;
  }
  if (first === "u" && handle && third && third.toLowerCase() !== "sets" && parts.length === 3) {
    return SEGMENT.test(handle) && SEGMENT.test(third) ? { kind: "set", handle: handle.toLowerCase(), slug: third.toLowerCase() } : null;
  }
  return null;
}

/**
 * What `add` was given: a Set link, a library skill link or ID (owner/repo:path), or a name to look up.
 */
export function parseAddInput(input: string): AddRequest | { kind: "invalid"; reason: string } {
  const value = input.trim();
  if (!value) return { kind: "invalid", reason: "Say what to add: a Set link, a skill link, or a skill name." };
  const site = new URL(siteOrigin());
  const looksLikeUrl = /^https?:\/\//i.test(value) || /^(www\.)?omgskills\.com\//i.test(value) || value.startsWith(`${site.host}/`);
  if (looksLikeUrl) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
      return { kind: "invalid", reason: "That link doesn't look right." };
    }
    const host = url.hostname.replace(/^www\./, "");
    if (host !== site.hostname.replace(/^www\./, "")) {
      return { kind: "invalid", reason: "Use a link from omgskills.com (a Set page or a library skill page)." };
    }
    const parts = url.pathname.split("/").filter(Boolean);
    const set = setFromPath(parts);
    if (set) return set;
    if (parts[0] === "library" && parts.length >= 3) return { kind: "library", page: `/${parts.join("/")}/` };
    return { kind: "invalid", reason: "That link isn't a Set or a library skill page." };
  }
  // A library ID: owner/repo:path/to/skill (as search shows them).
  if (/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}:\S+$/.test(value)) return { kind: "library", id: value };
  return { kind: "name", name: value };
}
