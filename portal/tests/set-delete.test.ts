import test from "node:test";
import assert from "node:assert/strict";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { register } from "node:module";
import { makeFixtures } from "../src/preview/fixtures";
import type { PortalSet } from "../src/app/model";
import type { SetCommand } from "../src/integration/set-data";
import type { UnifiedManagement } from "../src/app/unified/management";

// The management hook's file loads browser-only styles; Node gets an empty module for them.
register(`data:text/javascript,${encodeURIComponent('export async function load(url, context, next) { return url.endsWith(".css") ? { format: "module", source: "export default {}", shortCircuit: true } : next(url, context); }')}`);
const { deleteWarning, useManagement } = await import("../src/integration/unified/useManagement");

const set = (changes: Partial<PortalSet>): PortalSet => ({ ...makeFixtures().sets.find(entry => !entry.isFavorites)!,
  hidden: false, emails: [], allowedEmails: undefined, ...changes });

test("deleting a Set says who else loses it, and that it can't be undone", () => {
  assert.equal(deleteWarning(set({ visibility: "private" })), "This deletes the Set for good. It can't be undone.");
  assert.equal(deleteWarning(set({ visibility: "restricted", emails: ["a@example.test"] })),
    "This deletes the Set for good. The person you invited loses it too. It can't be undone.");
  assert.equal(deleteWarning(set({ visibility: "restricted", emails: ["a@example.test", "b@example.test", "c@example.test"],
    allowedEmails: [{ id: "1", email: "a@example.test" }, { id: "2", email: "b@example.test" }, { id: "3", email: "c@example.test" }] })),
    "This deletes the Set for good. The 3 people you invited lose it too. It can't be undone.");
  assert.equal(deleteWarning(set({ visibility: "public" })),
    "This deletes the Set for good. Its link stops working for everyone. It can't be undone.");
  // Saved emails don't count while the Set isn't invite-only, and a hidden Set is already gone for other people.
  assert.equal(deleteWarning(set({ visibility: "private", emails: ["a@example.test"] })), "This deletes the Set for good. It can't be undone.");
  assert.equal(deleteWarning(set({ visibility: "public", hidden: true })), "This deletes the Set for good. It can't be undone.");
});

type Props = { children?: ReactNode; title?: string; className?: string; onSubmit?: (event: { preventDefault: () => void }) => void };
const element = (node: ReactNode) => node as ReactElement<Props>;
/** Every element in a dialog's tree, without rendering it (the dialog itself needs a browser). */
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  return [element(node), ...elements(element(node).props.children)];
}
function words(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(words).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement(node) ? words(element(node).props.children) : "";
}

/** The management hook with "Delete set" chosen for one Set, as the Set's menu does. */
function choose(target: (sets: PortalSet[]) => PortalSet, save?: (command: SetCommand) => Promise<{ groupId: string; refreshed: boolean }>) {
  const data = makeFixtures();
  const chosen = target(data.sets);
  const commands: SetCommand[] = [];
  const left: string[] = [];
  let management!: UnifiedManagement;
  let asked = false;
  function Harness() {
    management = useManagement({ data, mine: [], busy: false, blocked: false, scope: `set:${chosen.id}:`, base: "/app/", local: true,
      saveSet: command => { commands.push(command); return save?.(command) ?? Promise.resolve({ groupId: chosen.id, refreshed: true }); },
      saveMembership: async () => { throw new Error("Unexpected membership change"); },
      detail: { set: chosen, state: "ready", error: "", retry: () => {} }, leaveSet: id => left.push(id) });
    // Choosing it while rendering makes the hook render again with the question open.
    if (!asked) { asked = true; management.deleteSet!(chosen); }
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { chosen, commands, left, dialog: () => management.dialog("light") };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("Delete set asks first, then deletes that Set and leaves its page", async () => {
  const h = choose(sets => sets.find(set => set.role === "owner" && !set.isFavorites)!);
  const dialog = element(h.dialog());
  assert.equal(dialog.props.title, `Delete ${h.chosen.name}?`);
  assert.match(words(dialog), /This deletes the Set for good\..*It can't be undone\./);
  assert.match(words(dialog), /The skills stay in My skills and on any Mac that installed them\./);
  const buttons = elements(dialog).filter(entry => entry.type === "button").map(entry => [words(entry), entry.props.className]);
  assert.deepEqual(buttons, [["Cancel", "ua-pill"], ["Delete set", "ua-pill ua-primary ua-danger-action"]]);
  assert.deepEqual(h.commands, [], "Nothing is deleted before the person confirms");

  elements(dialog).find(entry => entry.type === "form")!.props.onSubmit!({ preventDefault: () => {} });
  await settle();
  assert.deepEqual(h.commands, [{ kind: "delete", id: h.chosen.id }]);
  assert.deepEqual(h.left, [h.chosen.id]);
});

test("a delete that fails stays on the Set's page", async () => {
  const h = choose(sets => sets.find(set => set.role === "owner" && !set.isFavorites)!,
    async () => { throw new Error("Could not confirm the save. Refresh before trying again."); });
  elements(element(h.dialog())).find(entry => entry.type === "form")!.props.onSubmit!({ preventDefault: () => {} });
  await settle();
  assert.equal(h.commands.length, 1);
  assert.deepEqual(h.left, []);
});

test("Favorites and Sets shared with the person can't be deleted", () => {
  for (const pick of [(sets: PortalSet[]) => sets.find(set => set.isFavorites)!, (sets: PortalSet[]) => sets.find(set => set.role === "invited")!]) {
    const h = choose(pick);
    assert.equal(h.dialog(), null);
    assert.deepEqual(h.commands, []);
  }
});
