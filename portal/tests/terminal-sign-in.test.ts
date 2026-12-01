import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatTerminalCode, terminalLabel, TerminalSignInContent, type TerminalView } from "../src/terminal-sign-in/TerminalSignInPage";
import { deviceKind, parseDevices } from "../src/integration/device-session";
import { deviceMarks, macTookApproval } from "../src/browser-pairing";

const render = (view: TerminalView) => renderToStaticMarkup(createElement(TerminalSignInContent,
  { view, submitCode: () => {}, decide: () => {} }));

test("codes are read loosely and shown as XXXX-XXXX; other text is refused", () => {
  assert.equal(formatTerminalCode("bcdfghjk"), "BCDF-GHJK");
  assert.equal(formatTerminalCode(" BCDF-GHJK "), "BCDF-GHJK");
  for (const bad of ["", null, "BCDF-GHJ", "AEIO-BCDF", "BCDF-GHJK-M"]) assert.equal(formatTerminalCode(bad), null);
  assert.equal(terminalLabel("linux"), "Terminal on Linux");
  assert.equal(terminalLabel("other"), "Terminal");
});

test("the page asks for the code, then shows which terminal it is with the code to compare", () => {
  const enter = render({ state: "enter", error: "That isn't a code from omgskills." });
  assert.match(enter, /Enter the code shown in your terminal/);
  assert.match(enter, /role="alert"[^>]*>That isn&#x27;t a code from omgskills\./);
  const ready = render({ state: "ready", code: "BCDF-GHJK", request: { deviceName: "build-box", platform: "windows" } });
  assert.match(ready, /<h1>Sign in a terminal\?<\/h1>/);
  assert.match(ready, /Terminal on Windows running <code>npx omgskills<\/code>, calling\s+itself <strong>build-box<\/strong>/);
  assert.match(ready, /BCDF-GHJK/);
  // The warning and what it may read are shown, not folded away.
  assert.doesNotMatch(ready, /<details/);
  assert.match(ready, /Only approve if you just ran the command yourself\./);
  assert.match(ready, /including private skills shared with you/);
  assert.match(ready, />Approve</);
  assert.match(ready, />Don&#x27;t allow</);
  assert.match(render({ state: "approved", request: { deviceName: "build-box", platform: "linux" } }), /Go back to your terminal/);
  assert.match(render({ state: "denied" }), /won&#x27;t get access/);
  assert.match(render({ state: "invalid", message: "That code isn't valid or has expired." }), /role="alert"/);
});

test("devices say whether they're the Mac app or a terminal", () => {
  const device = { id: "6f1c3a52-4b8e-4c1a-9d2f-1a2b3c4d5e6f", deviceName: "box", lastUsedAt: null, createdAt: "2026-12-01T00:00:00Z",
    expiresAt: "2027-12-01T00:00:00Z", revokedAt: null, status: "active" };
  assert.equal(deviceKind(parseDevices({ devices: [device] })[0]), "Mac app");
  assert.equal(deviceKind(parseDevices({ devices: [{ ...device, client: null, platform: null }] })[0]), "Mac app");
  assert.equal(deviceKind(parseDevices({ devices: [{ ...device, client: "terminal", platform: "linux" }] })[0]), "Terminal on Linux");
  assert.equal(deviceKind(parseDevices({ devices: [{ ...device, client: "terminal", platform: "other" }] })[0]), "Terminal");
  assert.throws(() => parseDevices({ devices: [{ ...device, client: "tv" }] }), /Invalid device response/);
});

test("connecting a Mac isn't fooled by a terminal signing in at the same time", () => {
  const before = deviceMarks([{ id: "mac", expiresAt: "2027-01-01T00:00:00Z" }]);
  assert.equal(macTookApproval(before, [{ id: "mac", expiresAt: "2027-01-01T00:00:00Z" },
    { id: "terminal", expiresAt: "2027-12-01T00:00:00Z", client: "terminal" }]), false);
  assert.equal(macTookApproval(before, [{ id: "mac", expiresAt: "2027-01-01T00:00:00Z" },
    { id: "new-mac", expiresAt: "2027-12-01T00:00:00Z", client: null }]), true);
});
