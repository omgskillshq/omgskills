import assert from "node:assert/strict";
import test from "node:test";
import { portalGroupItem, type PortalGroupItemRow } from "./portal-group-item.js";

const row = (overrides: Partial<PortalGroupItemRow> = {}): PortalGroupItemRow => ({
  id: "item", kind: "synced", syncedSkillId: "synced", catalogSkillId: null, itemGithubUrl: null,
  snapshotName: "notes", snapshotDescription: null, note: null, position: 0, skillName: null,
  skillDescription: null, githubUrl: null, source: "claude", ...overrides,
});

test("a skill shared from cloud save says so, and only its owner hears about a newer version", () => {
  const shared = row({ sourceKind: "cloud", releaseId: "r1", savedReleaseId: "r2", sharedByOwner: true });
  assert.equal(portalGroupItem(shared, "owner").cloudShared, true);
  assert.equal(portalGroupItem(shared, "owner").updateAvailable, true);
  assert.equal(portalGroupItem(shared, "invited").cloudShared, true);
  assert.equal(portalGroupItem(shared, "invited").updateAvailable, undefined);
  assert.equal(portalGroupItem({ ...shared, savedReleaseId: "r1" }, "owner").updateAvailable, undefined);
  // A Set copied from someone else's holds their version: their newer saves are never offered here.
  assert.equal(portalGroupItem({ ...shared, sharedByOwner: false }, "owner").updateAvailable, undefined);
  // Nor is one whose item was taken out of sharing.
  assert.equal(portalGroupItem({ ...shared, metadataOnlyReason: "cloud_deleted" }, "owner").updateAvailable, undefined);
  assert.equal(portalGroupItem(shared, "public").cloudShared, undefined);
  assert.equal(portalGroupItem(row(), "owner").cloudShared, undefined);
});

test("public Set viewers see only the name of a cloud skill, including after deletion", () => {
  for (const fields of [{ sourceKind: "cloud" }, { metadataOnlyReason: "cloud_deleted" },
    { metadataOnlyReason: "cloud_confirmed_secret" }, { metadataOnlyReason: "cloud_too_large" }, { metadataOnlyReason: "synced_local_only" }]) {
    const item = row({ ...fields, skillDescription: "private description", note: "private note",
      githubUrl: "https://github.com/example/private", source: "codex" });
    const publicItem = portalGroupItem(item, "public");
    assert.equal(publicItem.name, "notes");
    assert.equal(publicItem.description, "");
    assert.equal(publicItem.githubUrl, null);
    assert.equal(publicItem.source, "synced");
    assert.equal(portalGroupItem(item, "owner").description, "private description");
  }
});

test("people who can install a private item can find its instructions; public viewers can't", () => {
  for (const sourceKind of ["cloud", "private_github"]) {
    const item = row({ sourceKind, releaseId: "r1", sharedByOwner: true });
    assert.equal(portalGroupItem(item, "invited").sharedReleaseId, "r1");
    assert.equal(portalGroupItem(item, "owner").sharedReleaseId, "r1");
    assert.equal(portalGroupItem(item, "public").sharedReleaseId, undefined);
    assert.equal(portalGroupItem({ ...item, metadataOnlyReason: "cloud_deleted" }, "invited").sharedReleaseId, undefined);
  }
  assert.equal(portalGroupItem(row({ releaseId: "r1" }), "invited").sharedReleaseId, undefined);
  // A duplicated Set holds someone else's version: no instructions to show.
  assert.equal(portalGroupItem(row({ sourceKind: "cloud", releaseId: "r1", sharedByOwner: false }), "owner").sharedReleaseId, undefined);
});

test("only the owner learns which saved skill a cloud item is, so My skills can mark it as in the Set", () => {
  const shared = row({ syncedSkillId: null, sourceKind: "cloud", releaseId: "r1", savedKey: "notes", sharedByOwner: true });
  assert.equal(portalGroupItem(shared, "owner").cloudKey, "notes");
  assert.equal(portalGroupItem(shared, "invited").cloudKey, undefined);
  assert.equal(portalGroupItem(shared, "public").cloudKey, undefined);
  assert.equal(portalGroupItem(row({ savedKey: "notes" }), "owner").cloudKey, undefined, "only cloud-shared items");
  assert.equal(portalGroupItem({ ...shared, sharedByOwner: false }, "owner").cloudKey, undefined, "not someone else's, in a duplicated Set");
});

test("people who can install a private item see its scan result first; public viewers don't", () => {
  const scan = { status: "flagged" as const, scannedAt: "2026-11-21T10:00:00.000Z", findingCount: 1,
    findings: [{ rule: "download_and_run", label: "download_and_run", severity: "high", path: "SKILL.md", line: 3 }] };
  const item = row({ sourceKind: "cloud", releaseId: "r1", sharedByOwner: true, scan });
  assert.deepEqual(portalGroupItem(item, "invited").scan, scan);
  assert.deepEqual(portalGroupItem(item, "owner").scan, scan);
  assert.equal(portalGroupItem(item, "public").scan, undefined);
  // Not scanned yet reads as null, never as clean.
  assert.equal(portalGroupItem({ ...item, scan: null }, "invited").scan, null);
  assert.equal(portalGroupItem({ ...item, scan: undefined }, "invited").scan, null);
  // No shared version, no scan.
  assert.equal(portalGroupItem({ ...item, metadataOnlyReason: "cloud_deleted" }, "invited").scan, undefined);
  assert.equal(portalGroupItem({ ...item, sharedByOwner: false }, "owner").scan, undefined);
});

test("public viewers see a Mac skill on a public release as that release, never the owner's local copy", () => {
  const fromMac = row({ skillDescription: "My local notes about it", snapshotDescription: "Research the last 30 days.",
    githubUrl: "https://github.com/me/my-fork", releaseId: "r1", releaseCommitSha: "c".repeat(40) });
  const github = { ...fromMac, sourceKind: "public_github", sourceRepositorySlug: "mvanhorn/last30days", sourceNormalizedRoot: "skills/last30days" };
  const shown = portalGroupItem(github, "public");
  assert.equal(shown.description, "Research the last 30 days.");
  assert.equal(shown.githubUrl, `https://github.com/mvanhorn/last30days/tree/${"c".repeat(40)}/skills/last30days`);
  assert.equal(portalGroupItem({ ...github, sourceNormalizedRoot: "." }, "public").githubUrl,
    `https://github.com/mvanhorn/last30days/tree/${"c".repeat(40)}`);
  // A library release: named by its library skill, so the web shows the library's details.
  const library = { ...fromMac, sourceKind: "catalog", sourceCatalogSkillId: "mvanhorn/last30days:last30days" };
  const publicLibrary = portalGroupItem(library, "public");
  assert.equal(publicLibrary.description, "");
  assert.equal(publicLibrary.githubUrl, null);
  assert.equal(publicLibrary.catalogSkillId, "mvanhorn/last30days:last30days");
  assert.equal(portalGroupItem(library, "owner").catalogSkillId, "mvanhorn/last30days:last30days");
  // The owner and invitees still see their own description; a view-only item isn't a public release.
  assert.equal(portalGroupItem(github, "owner").description, "My local notes about it");
  assert.equal(portalGroupItem(github, "invited").githubUrl, "https://github.com/me/my-fork");
  assert.equal(portalGroupItem({ ...github, releaseId: null, metadataOnlyReason: "synced_ambiguous" }, "public").description,
    "My local notes about it");
});
