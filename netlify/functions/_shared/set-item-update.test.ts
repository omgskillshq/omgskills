import assert from "node:assert/strict";
import test from "node:test";
import { fileChanges, lineDiff, readSetItemUpdate } from "./set-item-update.js";
import { updateCloudGroupItemWithClient } from "./group-items.js";
import { cloudBlobKey } from "./cloud-store.js";

const r1 = "11111111-1111-4111-8111-111111111111";
const r2 = "22222222-2222-4222-8222-222222222222";

test("a SKILL.md change shows the old line, then the new one, with a few unchanged lines around it", () => {
  const before = ["# Notes", "a", "b", "c", "d", "e", "f", "g", "old", "h"].join("\n");
  const after = ["# Notes", "a", "b", "c", "d", "e", "f", "g", "new", "h", "added"].join("\n");
  assert.deepEqual(lineDiff(before, after), [
    { kind: "gap", count: 5 },
    { kind: "same", text: "e" }, { kind: "same", text: "f" }, { kind: "same", text: "g" },
    { kind: "removed", text: "old" }, { kind: "added", text: "new" },
    { kind: "same", text: "h" },
    { kind: "added", text: "added" },
  ]);
  assert.deepEqual(lineDiff("same", "same"), [{ kind: "gap", count: 1 }]);
  // A new SKILL.md is all added lines, with no phantom empty line removed.
  assert.deepEqual(lineDiff("", "first\nsecond"), [{ kind: "added", text: "first" }, { kind: "added", text: "second" }]);
});

test("files are added, changed or removed by path; an unchanged file isn't listed", () => {
  assert.deepEqual(fileChanges(
    [{ path: "SKILL.md", blobSha: "a" }, { path: "old.sh", blobSha: "b" }, { path: "same.md", blobSha: "c" }],
    [{ path: "SKILL.md", blobSha: "a2" }, { path: "new.py", blobSha: "d" }, { path: "same.md", blobSha: "c" }],
  ), [
    { path: "SKILL.md", change: "changed" },
    { path: "new.py", change: "added" },
    { path: "old.sh", change: "removed" },
  ]);
});

function fakeDb(item: Record<string, unknown> | null, files: Record<string, unknown>[]) {
  const calls: { text: string; values?: unknown[] }[] = [];
  return {
    calls,
    async query<T>(text: string, values?: unknown[]) {
      calls.push({ text, values });
      if (text.includes("FROM skill_group_items item")) return { rows: (item ? [item] : []) as T[] };
      return { rows: files as T[] };
    },
  };
}

const item = {
  name: "notes", ownerUserId: "owner", currentReleaseId: r1, newestReleaseId: r2,
  currentSavedAt: "2026-11-20T10:00:00.000Z", newestSavedAt: "2026-11-28T10:00:00.000Z",
  newestScan: { status: "clean", scannedAt: "2026-11-28T10:05:00.000Z", findings: [], findingCount: 0 }, newestSecret: false,
};

test("the owner's review lists what changed, compares SKILL.md, and carries the new version's scan", async () => {
  const db = fakeDb(item, [
    { releaseId: r1, path: "SKILL.md", blobSha: "old", byteSize: 10, storageKey: "k-old" },
    { releaseId: r2, path: "SKILL.md", blobSha: "new", byteSize: 10, storageKey: null },
    { releaseId: r2, path: "run.sh", blobSha: "sh", byteSize: 5, storageKey: null },
  ]);
  const read: string[] = [];
  const store = { async get(key: string) { read.push(key); return Buffer.from(key === "k-old" ? "one\ntwo" : "one\nthree"); } };
  const update = await readSetItemUpdate(db, store, { groupId: "g", itemId: "i", ownerUserId: "owner" });
  assert.deepEqual(update?.files, [{ path: "SKILL.md", change: "changed" }, { path: "run.sh", change: "added" }]);
  assert.deepEqual(update?.skillMd, { tooLong: false, lines: [
    { kind: "same", text: "one" }, { kind: "removed", text: "two" }, { kind: "added", text: "three" },
  ] });
  assert.equal(update?.newest.scan?.status, "clean");
  assert.equal(update?.newest.shareable, true);
  // Only the SKILL.md files are read, from the owner's own storage.
  assert.deepEqual(read.sort(), ["k-old", cloudBlobKey("owner", "new")].sort());
  // Only the Set's owner, for their own saved skill.
  assert.deepEqual(db.calls[0].values, ["i", "g", "owner"]);
  assert.match(db.calls[0].text, /source\.owner_user_id = g\.owner_user_id/);
});

test("nothing to review when the Set has the newest version or the item isn't the owner's saved skill", async () => {
  const store = { async get() { throw new Error("not read"); } };
  assert.equal(await readSetItemUpdate(fakeDb({ ...item, newestReleaseId: r1 }, []), store, { groupId: "g", itemId: "i", ownerUserId: "owner" }), null);
  assert.equal(await readSetItemUpdate(fakeDb(null, []), store, { groupId: "g", itemId: "i", ownerUserId: "owner" }), null);
});

test("an unchanged SKILL.md isn't read; one that can't be read as text says so, never shown as the same", async () => {
  const store = { async get(): Promise<Buffer> { throw new Error("SKILL.md should not be read"); } };
  const same = await readSetItemUpdate(fakeDb(item, [
    { releaseId: r1, path: "SKILL.md", blobSha: "x", byteSize: 1, storageKey: null },
    { releaseId: r2, path: "SKILL.md", blobSha: "x", byteSize: 1, storageKey: null },
    { releaseId: r2, path: "ref.md", blobSha: "y", byteSize: 1, storageKey: null },
  ]), store, { groupId: "g", itemId: "i", ownerUserId: "owner" });
  assert.equal(same?.skillMd, null);
  const binary = { async get() { return Buffer.from([0xff, 0xfe, 0x00]); } };
  const unreadable = await readSetItemUpdate(fakeDb(item, [
    { releaseId: r1, path: "SKILL.md", blobSha: "a", byteSize: 3, storageKey: null },
    { releaseId: r2, path: "SKILL.md", blobSha: "b", byteSize: 3, storageKey: null },
  ]), binary, { groupId: "g", itemId: "i", ownerUserId: "owner" });
  assert.deepEqual(unreadable?.skillMd, { lines: [], tooLong: false, unreadable: true });
});

test("a version with a confirmed key or password is shown as not shareable", async () => {
  const update = await readSetItemUpdate(fakeDb({ ...item, newestSecret: true }, []), { async get() { return Buffer.from(""); } },
    { groupId: "g", itemId: "i", ownerUserId: "owner" });
  assert.equal(update?.newest.shareable, false);
});

test("updating applies only the version the owner reviewed; a newer save since then is refused", async () => {
  const updates: unknown[][] = [];
  const logged: unknown[][] = [];
  const client = {
    async query(text: string, values?: unknown[]) {
      if (text.includes("INSERT INTO skill_group_history")) { logged.push(values ?? []); return { rows: [], rowCount: 1 }; }
      if (text.includes("UPDATE skill_group_items item SET release_id")) {
        updates.push(values ?? []); return { rows: [{ fromReleaseId: r1 }], rowCount: 1 };
      }
      if (text.includes("FROM skill_group_items item")) return { rows: [{ sourceId: "s", sourceOwnerId: "owner" }], rowCount: 1 };
      if (text.includes("FROM cloud_saved_skills saved")) return { rows: [{ sourceId: "s", releaseId: r2, confirmedSecret: false }], rowCount: 1 };
      if (text.includes("FOR UPDATE")) return { rows: [{ revision: 1 }], rowCount: 1 };
      if (text.includes("UPDATE skill_groups")) return { rows: [{ revision: 2 }], rowCount: 1 };
      if (text.includes("UPDATE skill_group_items item SET release_id")) {
        updates.push(values ?? []); return { rows: [{ fromReleaseId: r1 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  await assert.rejects(
    updateCloudGroupItemWithClient(client as never, "g", "i", { reviewedReleaseId: r1, approvedBy: "owner" }),
    (error: unknown) => error instanceof Response && error.status === 409,
  );
  assert.equal(updates.length, 0);
  const done = await updateCloudGroupItemWithClient(client as never, "g", "i", { reviewedReleaseId: r2, approvedBy: "owner" });
  assert.deepEqual([done.releaseId, done.updated], [r2, true]);
  assert.equal(updates.length, 1);
  assert.deepEqual(logged, [["g", "i", "update_approved", "owner", r1, r2]]);
});
