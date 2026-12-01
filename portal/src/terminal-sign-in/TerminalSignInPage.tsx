import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useAuth, useClerk } from "@clerk/react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { PortalApiError } from "../api-error";
import { usePortalApi, type PortalApi } from "../portal-api";

const LETTERS = "BCDFGHJKMNPQRSTVWXYZ";
const PLATFORMS: Record<string, string> = { macos: "Mac", windows: "Windows", linux: "Linux" };

/** A typed or linked code as XXXX-XXXX, or null when it can't be one. */
export function formatTerminalCode(value: string | null | undefined): string | null {
  const code = (value ?? "").toUpperCase().replace(/[\s-]/g, "");
  return code.length === 8 && [...code].every(letter => LETTERS.includes(letter)) ? `${code.slice(0, 4)}-${code.slice(4)}` : null;
}

export function terminalLabel(platform: string) {
  return PLATFORMS[platform] ? `Terminal on ${PLATFORMS[platform]}` : "Terminal";
}

export type TerminalRequest = { deviceName: string; platform: string };
export type TerminalView =
  | { state: "enter"; error?: string }
  | { state: "loading" }
  | { state: "ready"; code: string; request: TerminalRequest; busy?: boolean; error?: string }
  | { state: "approved"; request: TerminalRequest }
  | { state: "denied" }
  | { state: "invalid"; message: string };

function Shell({ children }: { children: ReactNode }) {
  return <main className="shell auth-shell connect-shell">
    <section className="connect-panel">
      <span className="connect-logo" role="img" aria-label="omgskills">👀</span>
      {children}
    </section>
  </main>;
}

/** The page without Clerk or the network: enter the code, check it, approve or turn it down. */
export function TerminalSignInContent({ view, submitCode, decide }: {
  view: TerminalView; submitCode: (code: string) => void; decide: (approve: boolean) => void;
}) {
  const [typed, setTyped] = useState("");
  if (view.state === "enter") {
    const submit = (event: FormEvent) => { event.preventDefault(); submitCode(typed); };
    return <Shell>
      <h1>Sign in a terminal</h1>
      <p className="connect-lead">Enter the code shown in your terminal.</p>
      <form onSubmit={submit}>
        <Input aria-label="Code" autoFocus autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX" value={typed}
          onChange={event => setTyped(event.target.value)} style={{ textAlign: "center", fontSize: 22, letterSpacing: 2 }} />
        {view.error && <p role="alert" className="connect-error">{view.error}</p>}
        <div className="actions"><Button type="submit" disabled={!typed.trim()}>Continue</Button></div>
      </form>
    </Shell>;
  }
  if (view.state === "loading") return <Shell><h1>Sign in a terminal</h1><p className="status">Loading...</p></Shell>;
  if (view.state === "invalid") {
    return <Shell><h1>Sign in a terminal</h1><p role="alert" className="connect-error">{view.message}</p></Shell>;
  }
  if (view.state === "approved") {
    return <Shell>
      <h1>You're signed in</h1>
      <p className="connect-lead">Go back to your terminal; it carries on by itself.</p>
      <p className="status">{view.request.deviceName} ({terminalLabel(view.request.platform)}) can now read your Sets and
        My skills. You can disconnect it any time in Settings, Devices.</p>
    </Shell>;
  }
  if (view.state === "denied") {
    return <Shell><h1>Not signed in</h1><p className="connect-lead">The terminal won't get access. You can close this page.</p></Shell>;
  }
  const { request, code, busy, error } = view;
  return <Shell>
    <h1>Sign in a terminal?</h1>
    <p className="connect-lead">{terminalLabel(request.platform)} running <code>npx omgskills</code>, calling
      itself <strong>{request.deviceName}</strong>.</p>
    <p className="status">Check this code matches your terminal:</p>
    <p style={{ fontSize: 28, fontWeight: 700, letterSpacing: 3, margin: "4px 0 16px" }} aria-label="Code">{code}</p>
    <p role="note"><strong>Only approve if you just ran the command yourself.</strong> If someone sent you this link,
      don't allow it.</p>
    <ul className="connect-permission" aria-label="Access" style={{ textAlign: "left" }}>
      <li>Read the Sets you own or were invited to, including private skills shared with you</li>
      <li>Read your My skills</li>
      <li>Install them on that computer</li>
    </ul>
    {error && <p role="alert" className="connect-error">{error}</p>}
    <div className="actions">
      <Button type="button" disabled={busy} onClick={() => decide(true)}>{busy ? "Approving..." : "Approve"}</Button>
      <Button type="button" disabled={busy} variant="outline" onClick={() => decide(false)}>Don't allow</Button>
    </div>
  </Shell>;
}

const message = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";

/** The flow with an API: a code from the link (or typed), looked up, then decided once. */
export function useTerminalSignIn(api: PortalApi | null, initialCode: string | null) {
  const [view, setView] = useState<TerminalView>(() => initialCode ? { state: "loading" } : { state: "enter" });
  const looked = useRef(false);
  const lookUp = (typed: string) => {
    const code = formatTerminalCode(typed);
    if (!code) { setView({ state: "enter", error: "That isn't a code from omgskills. It looks like XXXX-XXXX." }); return; }
    if (!api) return;
    setView({ state: "loading" });
    api<TerminalRequest>(`/api/portal/terminal-sign-in?code=${encodeURIComponent(code)}`, { cache: "no-store" })
      .then(request => setView({ state: "ready", code, request }))
      .catch(error => setView({ state: "enter", error: message(error) }));
  };
  useEffect(() => {
    if (!api || looked.current || !initialCode) return;
    looked.current = true;
    lookUp(initialCode);
  });
  // One decision at a time: a second click before the page updates sends nothing.
  const deciding = useRef(false);
  const decide = (approve: boolean) => {
    if (view.state !== "ready" || deciding.current || !api) return;
    deciding.current = true;
    const ready = view;
    setView({ ...ready, busy: true, error: undefined });
    api(`/api/portal/terminal-sign-in`, { method: "POST", body: JSON.stringify({ code: ready.code, decision: approve ? "approve" : "deny" }) })
      .then(() => setView(approve ? { state: "approved", request: ready.request } : { state: "denied" }))
      // The code is gone (expired or already decided): nothing to retry. Anything else: try again.
      .catch(error => setView(error instanceof PortalApiError && error.status === 404
        ? { state: "invalid", message: message(error) } : { ...ready, busy: false, error: message(error) }))
      .finally(() => { deciding.current = false; });
  };
  return { view, submitCode: lookUp, decide };
}

/** /app/terminal: signed out, Clerk's sign-in first, then back here with the code. */
export function TerminalSignInPage({ search = window.location.search }: { search?: string }) {
  const { isLoaded, isSignedIn } = useAuth();
  const clerk = useClerk();
  const api = usePortalApi();
  useEffect(() => {
    if (isLoaded && !isSignedIn) void clerk.redirectToSignIn({ signInForceRedirectUrl: window.location.href,
      signUpForceRedirectUrl: window.location.href });
  }, [isLoaded, isSignedIn, clerk]);
  const flow = useTerminalSignIn(isLoaded && isSignedIn ? api : null, new URLSearchParams(search).get("code"));
  if (!isLoaded || !isSignedIn) return <Shell><h1>Sign in a terminal</h1><p className="status">Loading...</p></Shell>;
  return <TerminalSignInContent {...flow} />;
}
