import Foundation
import Testing
@testable import omgskills

private enum GroupTransactionTestFailure: Error {
    case injected
}

struct ManagedGroupSnapshotInstallerTests {
    @Test func installsRootLevelCatalogSkillID() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let manifest = try fixture.manifest(items: [
            fixture.installable(
                name: "root-skill",
                kind: "catalog",
                source: fixture.catalogSource(
                    catalogSkillID: "owner/repo",
                    normalizedRoot: "."
                )
            )
        ])

        let result = try await fixture.installer().installGroupSnapshot(
            fixture.request(manifest),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )

        #expect(result.installedCount == 1)
        #expect(fixture.targetExists("root-skill"))
    }

    @Test func installsMixedSourcesAndReportsMetadataOnlyItems() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let installer = fixture.installer()
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "catalog-skill", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(name: "public-skill", kind: "github", source: fixture.publicSource()),
            fixture.installable(name: "private-skill", kind: "github", source: fixture.privateSource()),
            fixture.metadataOnly(name: "local-note", reason: "synced_local_only")
        ])

        let result = try await installer.installGroupSnapshot(
            fixture.request(manifest),
            credential: fixture.credential,
            packageLoader: loader
        )

        #expect(result.installedCount == 3)
        #expect(result.updatedCount == 0)
        #expect(result.metadataOnlyItems == [ManagedGroupMetadataOnlyItem(
            id: "item-3",
            name: "local-note",
            position: 3,
            reason: .syncedLocalOnly
        )])
        #expect(await loader.loadedNames() == ["catalog-skill", "public-skill", "private-skill"])
        for name in ["catalog-skill", "public-skill", "private-skill"] {
            #expect(FileManager.default.fileExists(
                atPath: fixture.targetRoot.appendingPathComponent("\(name)/SKILL.md").path
            ))
            let provenance = try #require(SkillInstallProvenanceStore.read(
                targetRoot: fixture.targetRoot,
                targetName: name
            ))
            #expect(provenance.groupId == fixture.groupID)
            #expect(provenance.groupRoute == "/u/owner/sets/team-skills")
            #expect(provenance.groupRevision == 7)
            #expect(provenance.installMode == ManagedSkillInstallMode.snapshot.rawValue)
        }

        let updateResult = try await installer.installGroupSnapshot(
            fixture.request(manifest),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        #expect(updateResult.installedCount == 0)
        #expect(updateResult.updatedCount == 3)
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ) == nil)
    }

    @Test func subscribedInstallWritesReceiptAndDetectsCompleteLocalEdits() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "example", kind: "catalog", source: fixture.catalogSource()),
            fixture.metadataOnly(name: "local-note", reason: "synced_local_only")
        ])

        _ = try await installer.installGroupSnapshot(
            fixture.request(manifest, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )

        let savedReceipt = try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        )
        let receipt = try #require(savedReceipt)
        #expect(receipt.groupRevision == 7)
        #expect(receipt.items.map(\.name) == ["example", "local-note"])
        #expect(SkillInstallProvenanceStore.read(
            targetRoot: fixture.targetRoot,
            targetName: "example"
        )?.installMode == ManagedSkillInstallMode.subscribed.rawValue)

        let clean = try #require(await installer.detectGroupSubscription(
            manifest: manifest,
            route: fixture.route,
            destination: fixture.destination
        ))
        #expect(clean.hasUpstreamChanges == false)
        #expect(clean.hasLocalChanges == false)

        let nestedFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o644],
            ofItemAtPath: nestedFile.path
        )
        try Data("locally changed\n".utf8).write(to: nestedFile)

        let modified = try #require(await installer.detectGroupSubscription(
            manifest: manifest,
            route: fixture.route,
            destination: fixture.destination
        ))
        #expect(modified.hasUpstreamChanges == false)
        #expect(modified.hasLocalChanges)
        #expect(modified.changes.first?.localState == .modified)
    }

    @Test func failedReceiptWriteRollsBackTargetsAndPreviousReceipt() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let firstManifest = try fixture.manifest(revision: 7, items: [
            fixture.installable(name: "example", kind: "catalog", source: fixture.catalogSource())
        ])
        let firstInstaller = fixture.installer()
        _ = try await firstInstaller.installGroupSnapshot(
            fixture.request(firstManifest, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let previousTarget = try fixture.targetDestination("example")
        let savedReceipt = try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        )
        let previousReceipt = try #require(savedReceipt)
        let nextManifest = try fixture.manifest(revision: 8, items: [])
        let failingInstaller = fixture.installer(beforeSubscriptionWrite: {
            throw GroupTransactionTestFailure.injected
        })

        await #expect(throws: GroupTransactionTestFailure.self) {
            try await failingInstaller.applyGroupSubscriptionUpdate(
                fixture.request(nextManifest, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: RecordingGroupPackageLoader(package: fixture.package)
            )
        }

        #expect(try fixture.targetDestination("example") == previousTarget)
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ) == previousReceipt)
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func subscribedUpdateAppliesOnlyChangedPackagesAndCleanRemovals() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-old"
            ),
            fixture.installable(
                id: "removed",
                name: "removed",
                kind: "github",
                source: fixture.publicSource()
            ),
            fixture.installable(
                id: "unchanged",
                name: "unchanged",
                kind: "github",
                source: fixture.privateSource()
            )
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let unchangedBefore = try fixture.targetDestination("unchanged")
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-new"
            ),
            fixture.installable(
                id: "unchanged",
                name: "unchanged",
                kind: "github",
                source: fixture.privateSource()
            ),
            fixture.installable(
                id: "added",
                name: "added",
                kind: "github",
                source: fixture.publicSource(id: "source-added")
            )
        ])
        let loader = RecordingGroupPackageLoader(package: fixture.package)

        let result = try await installer.applyGroupSubscriptionUpdate(
            fixture.request(current, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: loader
        )

        #expect(result.installedCount == 1)
        #expect(result.updatedCount == 1)
        #expect(result.removedCount == 1)
        #expect(await loader.loadedNames() == ["updated", "added"])
        #expect(!fixture.targetExists("removed"))
        #expect(try fixture.targetDestination("unchanged") == unchangedBefore)
        #expect(SkillInstallProvenanceStore.read(
            targetRoot: fixture.targetRoot,
            targetName: "updated"
        )?.releaseId == "release-new")
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        )?.groupRevision == 8)
    }

    @Test func subscribedUpdateBlocksChangedLocallyModifiedPackageBeforeLoading() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "example",
                name: "example",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-old"
            )
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let previousTarget = try fixture.targetDestination("example")
        let previousReceipt = try #require(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ))
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "example",
                name: "example",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-new"
            )
        ])
        let loader = RecordingGroupPackageLoader(package: fixture.package)

        await #expect(throws: ManagedSkillInstaller.InstallError.subscriptionHasLocalConflicts) {
            try await installer.applyGroupSubscriptionUpdate(
                fixture.request(current, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: loader
            )
        }

        #expect(await loader.loadedNames().isEmpty)
        #expect(try fixture.targetDestination("example") == previousTarget)
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ) == previousReceipt)
    }

    @Test func subscribedUpdateReplacesEditsOnlyWhenChosenAndKeepsThemInTheTrash() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-old")
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-new")
        ])
        let base = try fixture.request(current, mode: .subscribed)
        let chosen = ManagedGroupSnapshotInstallRequest(manifest: base.manifest, route: base.route,
                                                        destination: base.destination, mode: .subscribed, replacingEdits: true)

        let result = try await installer.applyGroupSubscriptionUpdate(
            chosen, credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))

        #expect(result.updatedCount == 1)
        // The edit is safe in the Trash, and the skill is the Set's version again.
        let kept = fixture.trashRoot.appendingPathComponent("example (your edits)/references/info.txt")
        #expect(try String(contentsOf: kept, encoding: .utf8) == "local edit\n")
        #expect(try String(contentsOf: localFile, encoding: .utf8) != "local edit\n")
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 8)
    }

    @Test func onlyAnEditToAnUpdatedOrRemovedSkillCanBeTradedForTheSetsVersion() {
        func change(_ action: GroupSubscriptionPackageAction, _ state: GroupSubscriptionLocalState) -> GroupSubscriptionChange {
            GroupSubscriptionChange(id: "a", name: "a", kind: .updated, wasReordered: false, isMetadataOnly: false,
                                    localState: state, packageAction: action)
        }
        #expect(change(.update, .modified).isReplaceableEdit)
        #expect(change(.remove, .modified).isReplaceableEdit)
        // A rename keeps the same release folder, which holds the edits.
        #expect(!change(.rename, .modified).isReplaceableEdit)
        #expect(!change(.update, .replaced).isReplaceableEdit)
        #expect(!change(.update, .unreadable).isReplaceableEdit)
    }

    @Test func subscribedUpdateNeverReplacesASkillItDoesNotOwnEvenWhenChosen() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-old")
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        // Someone put their own folder where the Set's skill was.
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("# mine\n".utf8).write(to: target.appendingPathComponent("SKILL.md"))
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-new")
        ])
        let base = try fixture.request(current, mode: .subscribed)
        let chosen = ManagedGroupSnapshotInstallRequest(manifest: base.manifest, route: base.route,
                                                        destination: base.destination, mode: .subscribed, replacingEdits: true)

        await #expect(throws: ManagedSkillInstaller.InstallError.subscriptionHasLocalConflicts) {
            try await installer.applyGroupSubscriptionUpdate(
                chosen, credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        }
        #expect(try String(contentsOf: target.appendingPathComponent("SKILL.md"), encoding: .utf8) == "# mine\n")
        #expect(!FileManager.default.fileExists(atPath: fixture.trashRoot.path))
    }

    @Test func subscribedUpdatePreservesLocalEditsOnUnchangedPackage() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-old"
            ),
            fixture.installable(
                id: "local",
                name: "local",
                kind: "github",
                source: fixture.publicSource()
            )
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let localFile = fixture.targetRoot.appendingPathComponent("local/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        let localData = Data("keep this edit\n".utf8)
        try localData.write(to: localFile)
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-new"
            ),
            fixture.installable(
                id: "local",
                name: "local",
                kind: "github",
                source: fixture.publicSource()
            )
        ])

        _ = try await installer.applyGroupSubscriptionUpdate(
            fixture.request(current, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )

        #expect(try Data(contentsOf: localFile) == localData)
        let diff = try #require(await installer.detectGroupSubscription(
            manifest: current,
            route: fixture.route,
            destination: fixture.destination
        ))
        #expect(diff.hasUpstreamChanges == false)
        #expect(diff.hasLocalChanges)
    }

    @Test func subscribedUpdateRenamesPackageAsOneRecoverableTransaction() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "renamed",
                name: "old-name",
                kind: "catalog",
                source: fixture.catalogSource()
            )
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "renamed",
                name: "new-name",
                kind: "catalog",
                source: fixture.catalogSource()
            )
        ])

        let result = try await installer.applyGroupSubscriptionUpdate(
            fixture.request(current, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )

        #expect(result.installedCount == 1)
        #expect(result.removedCount == 1)
        #expect(!fixture.targetExists("old-name"))
        #expect(fixture.targetExists("new-name"))
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        )?.items.first?.name == "new-name")
    }

    @Test(arguments: [false, true])
    func subscribedRenameCollisionPreservesEveryTargetAndReceipt(managedCollision: Bool) async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "renamed", name: "old-name", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(id: "other", name: "other", kind: "catalog", source: fixture.catalogSource(), releaseID: "old-other")
        ])
        _ = try await installer.installGroupSnapshot(fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        let occupied = fixture.targetRoot.appendingPathComponent("occupied", isDirectory: true)
        if managedCollision {
            _ = try await installer.install(fixture.singleRequest(name: "occupied", releaseID: "independent")) { fixture.package }
        } else {
            try FileManager.default.createDirectory(at: occupied, withIntermediateDirectories: true)
            try Data("independent".utf8).write(to: occupied.appendingPathComponent("SKILL.md"))
        }
        let oldTarget = try fixture.targetDestination("old-name")
        let otherTarget = try fixture.targetDestination("other")
        let occupiedBytes = try Data(contentsOf: occupied.appendingPathComponent("SKILL.md"))
        let receiptURL = GroupSubscriptionStore.recordURL(groupId: fixture.groupID, targetRoot: fixture.targetRoot)
        let receiptBytes = try Data(contentsOf: receiptURL)
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "renamed", name: "occupied", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(id: "other", name: "other", kind: "catalog", source: fixture.catalogSource(), releaseID: "new-other")
        ])
        let loader = RecordingGroupPackageLoader(package: fixture.package)

        await #expect(throws: ManagedSkillInstaller.InstallError.targetOwnedByAnotherInstall) {
            try await installer.applyGroupSubscriptionUpdate(fixture.request(current, mode: .subscribed),
                credential: fixture.credential, packageLoader: loader)
        }

        #expect(try fixture.targetDestination("old-name") == oldTarget)
        #expect(try fixture.targetDestination("other") == otherTarget)
        #expect(try Data(contentsOf: occupied.appendingPathComponent("SKILL.md")) == occupiedBytes)
        #expect(try Data(contentsOf: receiptURL) == receiptBytes)
        #expect(await loader.loadedNames().isEmpty)
    }

    @Test func subscribedUpdateFailureAfterRemovalRestoresEveryTargetAndReceipt() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let initialInstaller = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-old"
            ),
            fixture.installable(
                id: "removed-a",
                name: "removed-a",
                kind: "github",
                source: fixture.publicSource()
            ),
            fixture.installable(
                id: "removed-b",
                name: "removed-b",
                kind: "github",
                source: fixture.privateSource()
            )
        ])
        _ = try await initialInstaller.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let targetNames = ["updated", "removed-a", "removed-b"]
        let targetsBefore = try Dictionary(uniqueKeysWithValues: targetNames.map {
            ($0, try fixture.targetDestination($0))
        })
        let receiptBefore = try #require(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ))
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-new"
            )
        ])
        let failingInstaller = fixture.installer { index, _ in
            if index == 2 { throw GroupTransactionTestFailure.injected }
        }

        await #expect(throws: GroupTransactionTestFailure.self) {
            try await failingInstaller.applyGroupSubscriptionUpdate(
                fixture.request(current, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: RecordingGroupPackageLoader(package: fixture.package)
            )
        }

        for name in targetNames {
            #expect(try fixture.targetDestination(name) == targetsBefore[name])
        }
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ) == receiptBefore)
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func subscribedUpdateValidatesEveryPackageBeforeChangingTargets() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-old"
            )
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let targetBefore = try fixture.targetDestination("updated")
        let receiptBefore = try #require(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ))
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(
                id: "updated",
                name: "updated",
                kind: "catalog",
                source: fixture.catalogSource(),
                releaseID: "release-new"
            ),
            fixture.installable(
                id: "added",
                name: "added",
                kind: "github",
                source: fixture.publicSource()
            )
        ])

        await #expect(throws: SkillPackageValidationError.self) {
            try await installer.applyGroupSubscriptionUpdate(
                fixture.request(current, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: RecordingGroupPackageLoader(
                    package: fixture.package,
                    invalidCall: 2
                )
            )
        }

        #expect(try fixture.targetDestination("updated") == targetBefore)
        #expect(!fixture.targetExists("added"))
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        ) == receiptBefore)
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func reorderOnlySubscribedUpdateAdvancesReceiptWithoutLoadingPackages() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "alpha", name: "alpha", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(id: "beta", name: "beta", kind: "github", source: fixture.publicSource())
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let alphaBefore = try fixture.targetDestination("alpha")
        let betaBefore = try fixture.targetDestination("beta")
        let current = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "beta", name: "beta", kind: "github", source: fixture.publicSource()),
            fixture.installable(id: "alpha", name: "alpha", kind: "catalog", source: fixture.catalogSource())
        ])
        let loader = RecordingGroupPackageLoader(package: fixture.package)

        let result = try await installer.applyGroupSubscriptionUpdate(
            fixture.request(current, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: loader
        )

        #expect(result.installedCount == 0)
        #expect(result.updatedCount == 0)
        #expect(result.removedCount == 0)
        #expect(await loader.loadedNames().isEmpty)
        #expect(try fixture.targetDestination("alpha") == alphaBefore)
        #expect(try fixture.targetDestination("beta") == betaBefore)
        #expect(try GroupSubscriptionStore.read(
            groupId: fixture.groupID,
            targetRoot: fixture.targetRoot
        )?.groupRevision == 8)
    }

    @Test func preflightRejectsPortableNameCollisionsBeforeLoading() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        for names in [("Review", "review"), ("caf\u{00E9}", "cafe\u{0301}")] {
            let manifest = try fixture.manifest(items: [
                fixture.installable(name: names.0, kind: "catalog", source: fixture.catalogSource()),
                fixture.installable(name: names.1, kind: "catalog", source: fixture.catalogSource(id: "source-2"))
            ])

            await #expect(throws: ManagedSkillInstaller.InstallError.invalidGroupManifest) {
                try await fixture.installer().installGroupSnapshot(
                    fixture.request(manifest),
                    credential: fixture.credential,
                    packageLoader: loader
                )
            }
        }
        #expect(await loader.loadedNames().isEmpty)
    }

    @Test func subscribedInstallSkipsUnmanagedTargetsBeforeLoading() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let target = fixture.targetRoot.appendingPathComponent("blocked", isDirectory: true)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("unmanaged".utf8).write(to: target.appendingPathComponent("SKILL.md"))
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "blocked", kind: "catalog", source: fixture.catalogSource())
        ])

        let result = try await fixture.installer().installGroupSnapshot(
                fixture.request(manifest, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: loader
            )
        #expect(result.alreadyPresentNames == ["blocked"])
        #expect(result.installedCount == 0)
        let receipt = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        #expect(receipt.items.first?.state == .alreadyInstalled)
        #expect(await loader.loadedNames().isEmpty)
        #expect(try Data(contentsOf: target.appendingPathComponent("SKILL.md")) == Data("unmanaged".utf8))
    }

    @Test func subscribedInstallSkipsSkillsInstalledOutsideThisSetBeforeLoading() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        _ = try await installer.install(fixture.singleRequest(name: "shared", releaseID: "single")) {
            fixture.package
        }
        let before = try fixture.targetDestination("shared")
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "shared", kind: "catalog", source: fixture.catalogSource())
        ])

        let result = try await installer.installGroupSnapshot(
                fixture.request(manifest, mode: .subscribed),
                credential: fixture.credential,
                packageLoader: loader
            )
        #expect(result.alreadyPresentNames == ["shared"])
        #expect(result.installedCount == 0)
        #expect(await loader.loadedNames().isEmpty)
        #expect(try fixture.targetDestination("shared") == before)
        #expect(SkillInstallProvenanceStore.read(
            targetRoot: fixture.targetRoot,
            targetName: "shared"
        )?.releaseId == "single")
    }

    @Test func subscribedUpdatesNeverAdoptRenameOrRemoveSkippedSkills() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        _ = try await installer.install(fixture.singleRequest(name: "shared", releaseID: "single")) { fixture.package }
        let before = try fixture.targetDestination("shared")
        let original = try fixture.manifest(items: [
            fixture.installable(id: "skipped", name: "shared", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(id: "owned", name: "fresh", kind: "catalog", source: fixture.catalogSource())
        ])
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let initial = try await installer.installGroupSnapshot(fixture.request(original, mode: .subscribed),
            credential: fixture.credential, packageLoader: loader)
        #expect(initial.installedCount == 1)
        #expect(initial.alreadyPresentNames == ["shared"])
        #expect(await loader.loadedNames() == ["fresh"])
        let clean = try #require(await installer.detectGroupSubscription(manifest: original,
            route: fixture.route, destination: fixture.destination))
        #expect(!clean.hasUpstreamChanges && !clean.hasBlockingLocalConflicts)

        let next = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "skipped", name: "renamed", kind: "catalog", source: fixture.catalogSource(), releaseID: "new-skip"),
            fixture.installable(id: "owned", name: "fresh", kind: "catalog", source: fixture.catalogSource(), releaseID: "new-owned"),
            fixture.installable(id: "new-collision", name: "shared", kind: "catalog", source: fixture.catalogSource())
        ])
        let updateLoader = RecordingGroupPackageLoader(package: fixture.package)
        let update = try await installer.applyGroupSubscriptionUpdate(fixture.request(next, mode: .subscribed),
            credential: fixture.credential, packageLoader: updateLoader)
        #expect(update.updatedCount == 1)
        #expect(update.alreadyPresentNames == ["shared"])
        #expect(await updateLoader.loadedNames() == ["fresh"])
        #expect(!fixture.targetExists("renamed"))
        #expect(try fixture.targetDestination("shared") == before)
        let saved = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        #expect(saved.items.filter(\.isAlreadyInstalled).map(\.id) == ["skipped", "new-collision"])
        let removed = try fixture.manifest(revision: 9, items: [
            fixture.installable(id: "owned", name: "fresh", kind: "catalog", source: fixture.catalogSource(), releaseID: "new-owned")
        ])
        let removalLoader = RecordingGroupPackageLoader(package: fixture.package)
        let removal = try await installer.applyGroupSubscriptionUpdate(fixture.request(removed, mode: .subscribed),
            credential: fixture.credential, packageLoader: removalLoader)
        #expect(removal.removedCount == 0)
        #expect(await removalLoader.loadedNames().isEmpty)
        #expect(try fixture.targetDestination("shared") == before)
    }

    @Test func groupInstallsCarrySetNamesIntoScannedInventoryAndReports() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "example", kind: "catalog", source: fixture.catalogSource())
        ])
        _ = try await fixture.installer().installGroupSnapshot(fixture.request(manifest),
            credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        let provenance = try #require(SkillInstallProvenanceStore.read(targetRoot: fixture.targetRoot, targetName: "example"))
        #expect(provenance.groupName == "Team Skills")
        let scan = InstalledSkillsScanner.scan(roots: [.init(url: fixture.targetRoot, origin: "Claude")])
        let skill = try #require(scan.installations.first)
        #expect(skill.installedFromSet == "Team Skills")
        #expect(try SkillSyncService.presencePayloadSkill(skill).installedFromSet == "Team Skills")
        #expect(SkillSyncService.payloadSkill(skill).installedFromSet == "Team Skills")
    }

    @Test func snapshotInstallSkipsSkillsAlreadyInstalledAnotherWay() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        _ = try await installer.install(fixture.singleRequest(name: "shared", releaseID: "single")) {
            fixture.package
        }
        let sharedBefore = try fixture.targetDestination("shared")
        let unmanaged = fixture.targetRoot.appendingPathComponent("blocked", isDirectory: true)
        try FileManager.default.createDirectory(at: unmanaged, withIntermediateDirectories: true)
        try Data("unmanaged".utf8).write(to: unmanaged.appendingPathComponent("SKILL.md"))
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "blocked", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(name: "fresh", kind: "github", source: fixture.publicSource()),
            fixture.installable(name: "shared", kind: "catalog", source: fixture.catalogSource())
        ])

        let result = try await installer.installGroupSnapshot(
            fixture.request(manifest),
            credential: fixture.credential,
            packageLoader: loader
        )

        #expect(result.installedCount == 1)
        #expect(result.alreadyPresentNames == ["blocked", "shared"])
        #expect(await loader.loadedNames() == ["fresh"])
        #expect(fixture.targetExists("fresh"))
        #expect(try fixture.targetDestination("shared") == sharedBefore)
        #expect(try Data(contentsOf: unmanaged.appendingPathComponent("SKILL.md")) == Data("unmanaged".utf8))
    }

    @Test func loaderFailureLeavesEveryActiveTargetUnchanged() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = RecordingGroupPackageLoader(package: fixture.package, failingCall: 2)
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "first", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(name: "second", kind: "github", source: fixture.publicSource())
        ])

        await #expect(throws: GroupTransactionTestFailure.self) {
            try await fixture.installer().installGroupSnapshot(
                fixture.request(manifest),
                credential: fixture.credential,
                packageLoader: loader
            )
        }
        #expect(!fixture.targetExists("first"))
        #expect(!fixture.targetExists("second"))
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func validationFailureLeavesEveryActiveTargetUnchanged() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = RecordingGroupPackageLoader(
            package: fixture.package,
            invalidCall: 2
        )
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "first", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(name: "second", kind: "github", source: fixture.publicSource())
        ])

        await #expect(throws: SkillPackageValidationError.self) {
            try await fixture.installer().installGroupSnapshot(
                fixture.request(manifest),
                credential: fixture.credential,
                packageLoader: loader
            )
        }
        #expect(!fixture.targetExists("first"))
        #expect(!fixture.targetExists("second"))
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func activationFailureRestoresUpdatedTargetsAndRemovesNewTargets() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer { index, _ in
            if index == 2 { throw GroupTransactionTestFailure.injected }
        }
        _ = try await fixture.installer().installGroupSnapshot(
            fixture.request(fixture.manifest(revision: 6, items: [
                fixture.installable(name: "first", kind: "catalog", source: fixture.catalogSource(), releaseID: "old-first"),
                fixture.installable(name: "third", kind: "github", source: fixture.privateSource(), releaseID: "old-third")
            ])),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        let firstBefore = try fixture.targetDestination("first")
        let thirdBefore = try fixture.targetDestination("third")
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "first", kind: "catalog", source: fixture.catalogSource()),
            fixture.installable(name: "second", kind: "github", source: fixture.publicSource()),
            fixture.installable(name: "third", kind: "github", source: fixture.privateSource())
        ])

        await #expect(throws: GroupTransactionTestFailure.self) {
            try await installer.installGroupSnapshot(
                fixture.request(manifest),
                credential: fixture.credential,
                packageLoader: RecordingGroupPackageLoader(package: fixture.package)
            )
        }

        #expect(try fixture.targetDestination("first") == firstBefore)
        #expect(!fixture.targetExists("second"))
        #expect(try fixture.targetDestination("third") == thirdBefore)
        #expect(SkillInstallProvenanceStore.read(
            targetRoot: fixture.targetRoot,
            targetName: "first"
        )?.releaseId == "old-first")
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func nextMutationRecoversAnInterruptedTransactionBeforeCleanup() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        _ = try await installer.install(fixture.singleRequest(name: "example", releaseID: "old")) {
            fixture.package
        }
        let oldDestination = try fixture.targetDestination("example")
        _ = try await installer.install(fixture.singleRequest(name: "example", releaseID: "new")) {
            fixture.package
        }
        let newDestination = try fixture.targetDestination("example")
        try fixture.writeJournal(
            targetName: "example",
            previousActivationContent: oldDestination,
            preparedActivationContent: newDestination
        )

        _ = try await fixture.installer().cleanup(targetRoots: [fixture.targetRoot])

        #expect(try fixture.targetDestination("example") == oldDestination)
        #expect(SkillInstallProvenanceStore.read(
            targetRoot: fixture.targetRoot,
            targetName: "example"
        )?.releaseId == "old")
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func malformedJournalFailsClosedWithoutTouchingTargets() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        _ = try await installer.install(fixture.singleRequest(name: "example", releaseID: "old")) {
            fixture.package
        }
        let destination = try fixture.targetDestination("example")
        try FileManager.default.createDirectory(
            at: fixture.journalURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("{\"version\":99}".utf8).write(to: fixture.journalURL)

        await #expect(throws: ManagedSkillInstaller.InstallError.invalidTransactionJournal) {
            try await fixture.installer().cleanup(targetRoots: [fixture.targetRoot])
        }

        #expect(try fixture.targetDestination("example") == destination)
        #expect(FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }

    @Test func suspendedGroupLoadBlocksOtherMutationsAndCancellationLeavesNoTargets() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let loader = SuspendingGroupPackageLoader(package: fixture.package)
        let installer = fixture.installer()
        let manifest = try fixture.manifest(items: [
            fixture.installable(name: "example", kind: "catalog", source: fixture.catalogSource())
        ])

        do {
            try await withThrowingTaskGroup(of: ManagedGroupSnapshotInstallResult.self) { group in
                group.addTask {
                    try await installer.installGroupSnapshot(
                        fixture.request(manifest),
                        credential: fixture.credential,
                        packageLoader: loader
                    )
                }
                await loader.waitUntilStarted()
                await #expect(throws: ManagedSkillInstaller.InstallError.operationInProgress) {
                    try await installer.cleanup(targetRoots: [fixture.targetRoot])
                }
                group.cancelAll()
                await loader.release()
                _ = try await group.next()
            }
            Issue.record("Expected the group installation to preserve cancellation")
        } catch is CancellationError {
            // Expected.
        }

        #expect(!fixture.targetExists("example"))
        #expect(!FileManager.default.fileExists(atPath: fixture.journalURL.path))
    }
}

private actor RecordingGroupPackageLoader: GroupSkillPackageLoading {
    private let package: SkillPackage
    private let failingCall: Int?
    private let invalidCall: Int?
    private var names: [String] = []

    init(
        package: SkillPackage,
        failingCall: Int? = nil,
        invalidCall: Int? = nil
    ) {
        self.package = package
        self.failingCall = failingCall
        self.invalidCall = invalidCall
    }

    func loadPackage(
        for item: GroupManifestItem,
        credential: StoredDeviceCredential
    ) async throws -> SkillPackage {
        names.append(item.name)
        if names.count == failingCall { throw GroupTransactionTestFailure.injected }
        if names.count == invalidCall {
            var entries = package.entries
            let entry = entries[0]
            entries[0] = SkillPackageEntry(
                path: entry.path,
                mode: entry.mode,
                data: Data("tampered".utf8),
                blobSha: entry.blobSha
            )
            return SkillPackage(coordinates: package.coordinates, entries: entries)
        }
        return package
    }

    func loadedNames() -> [String] {
        names
    }
}

private actor SuspendingGroupPackageLoader: GroupSkillPackageLoading {
    private let package: SkillPackage
    private var started = false
    private var startedContinuation: CheckedContinuation<Void, Never>?
    private var releaseContinuation: CheckedContinuation<Void, Never>?

    init(package: SkillPackage) {
        self.package = package
    }

    func loadPackage(
        for item: GroupManifestItem,
        credential: StoredDeviceCredential
    ) async throws -> SkillPackage {
        started = true
        startedContinuation?.resume()
        startedContinuation = nil
        await withCheckedContinuation { continuation in
            releaseContinuation = continuation
        }
        try Task.checkCancellation()
        return package
    }

    func waitUntilStarted() async {
        if started { return }
        await withCheckedContinuation { continuation in
            startedContinuation = continuation
        }
    }

    func release() {
        releaseContinuation?.resume()
        releaseContinuation = nil
    }
}

private struct GroupTransactionFixture: Sendable {
    let root: URL
    let managedRoot: URL
    let targetRoot: URL
    let package: SkillPackage
    let credential = GroupSkillPackageTestSupport.credential()
    let groupID = "10000000-0000-4000-8000-000000000001"

    init() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString,
            isDirectory: true
        )
        managedRoot = root.appendingPathComponent("managed", isDirectory: true)
        targetRoot = root.appendingPathComponent("skills", isDirectory: true)
        package = GroupSkillPackageTestSupport.package
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    var journalURL: URL {
        managedRoot.appendingPathComponent("transactions/active.json")
    }

    /// Where these tests' "Trash" is: never the real one.
    var trashRoot: URL { root.appendingPathComponent("trash", isDirectory: true) }

    func installer(
        beforeGroupSwitch: @escaping ManagedSkillInstaller.BeforeGroupActivationSwitch = { _, _ in },
        beforeSubscriptionWrite: @escaping ManagedSkillInstaller.BeforeSubscriptionWrite = {}
    ) -> ManagedSkillInstaller {
        let trash = trashRoot
        return ManagedSkillInstaller(
            managedRoot: managedRoot,
            pathAnchor: root,
            beforeGroupActivationSwitch: beforeGroupSwitch,
            beforeSubscriptionWrite: beforeSubscriptionWrite,
            moveToTrash: { item in
                try FileManager.default.createDirectory(at: trash, withIntermediateDirectories: true)
                try FileManager.default.moveItem(at: item, to: trash.appendingPathComponent(item.lastPathComponent))
            }
        )
    }

    var route: DeviceGroupManifestRoute {
        get throws {
            try DeviceGroupManifestRoute(handle: "owner", groupSlug: "team-skills")
        }
    }

    var destination: ManagedGroupSnapshotDestination {
        ManagedGroupSnapshotDestination(
            agent: .claude,
            scope: .userGlobal,
            rootIdentifier: "claude-user-global",
            rootURL: targetRoot
        )
    }

    func request(
        _ manifest: GroupManifest,
        mode: ManagedSkillInstallMode = .snapshot
    ) throws -> ManagedGroupSnapshotInstallRequest {
        ManagedGroupSnapshotInstallRequest(
            manifest: manifest,
            route: try route,
            destination: destination,
            mode: mode
        )
    }

    func singleRequest(name: String, releaseID: String) -> ManagedSkillInstallRequest {
        ManagedSkillInstallRequest(
            sourceKind: .privateGitHub,
            sourceId: "legacy-\(name)",
            releaseId: releaseID,
            groupRevision: nil,
            catalogSkillId: nil,
            githubUrl: nil,
            expectedCoordinates: package.coordinates,
            mode: .snapshot,
            destination: ManagedSkillDestination(
                agent: .claude,
                scope: .userGlobal,
                rootIdentifier: "claude-user-global",
                rootURL: targetRoot,
                targetName: name
            )
        )
    }

    func manifest(revision: Int = 7, items: [[String: Any]]) throws -> GroupManifest {
        let object: [String: Any] = [
            "type": GroupManifest.expectedType,
            "version": GroupManifest.supportedVersion,
            "group": [
                "id": groupID,
                "name": "Team Skills",
                "description": "Test group",
                "slug": "team-skills",
                "revision": revision
            ],
            "items": items.enumerated().map { position, item in
                var positioned = item
                if positioned["id"] == nil {
                    positioned["id"] = "item-\(position)"
                }
                positioned["position"] = position
                return positioned
            }
        ]
        return try JSONDecoder().decode(
            GroupManifest.self,
            from: JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        )
    }

    func installable(
        id: String? = nil,
        name: String,
        kind: String,
        source: [String: Any],
        releaseID: String? = nil
    ) -> [String: Any] {
        var item: [String: Any] = [
            "kind": kind,
            "name": name,
            "description": NSNull(),
            "note": NSNull(),
            "installability": [
                "status": "installable",
                "source": source,
                "release": [
                    "id": releaseID ?? "release-\(name.lowercased())",
                    "commitSha": package.coordinates.commitSha,
                    "treeSha": package.coordinates.treeSha,
                    "skillMdSha": package.coordinates.skillMdSha
                ]
            ]
        ]
        if let id { item["id"] = id }
        return item
    }

    func metadataOnly(id: String? = nil, name: String, reason: String) -> [String: Any] {
        var item: [String: Any] = [
            "kind": "synced",
            "name": name,
            "description": NSNull(),
            "note": NSNull(),
            "installability": ["status": "metadata_only", "reason": reason]
        ]
        if let id { item["id"] = id }
        return item
    }

    func catalogSource(
        id: String = "source-catalog",
        catalogSkillID: String = "owner/repo:example",
        normalizedRoot: String = "skills/example"
    ) -> [String: Any] {
        [
            "id": id,
            "kind": "catalog",
            "catalogSkillId": catalogSkillID,
            "normalizedRoot": normalizedRoot
        ]
    }

    func publicSource(id: String = "source-public") -> [String: Any] {
        [
            "id": id,
            "kind": "public_github",
            "repositoryId": "123",
            "repositorySlug": "owner/repo",
            "normalizedRoot": "skills/example"
        ]
    }

    func privateSource(id: String = "source-private") -> [String: Any] {
        ["id": id, "kind": "private_github"]
    }

    func targetExists(_ name: String) -> Bool {
        let target = targetRoot.appendingPathComponent(name)
        return FileManager.default.fileExists(atPath: target.path) ||
            (try? FileManager.default.destinationOfSymbolicLink(atPath: target.path)) != nil
    }

    func targetDestination(_ name: String) throws -> URL {
        let target = targetRoot.appendingPathComponent(name)
        let path = try FileManager.default.destinationOfSymbolicLink(atPath: target.path)
        return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
    }

    func writeJournal(
        targetName: String,
        previousActivationContent: URL,
        preparedActivationContent: URL
    ) throws {
        let previousActivation = previousActivationContent.deletingLastPathComponent()
        let preparedActivation = preparedActivationContent.deletingLastPathComponent()
        let object: [String: Any] = [
            "version": 1,
            "transactionId": "50000000-0000-4000-8000-000000000001",
            "groupId": groupID,
            "groupRoute": "/u/owner/sets/team-skills",
            "groupRevision": 7,
            "targetAgent": "claude",
            "targetScope": "user_global",
            "targetRootIdentifier": "claude-user-global",
            "targetRootRelativePath": "skills",
            "entries": [[
                "targetName": targetName,
                "previousActivationRelativePath": relativePath(previousActivation, under: managedRoot),
                "preparedActivationRelativePath": relativePath(preparedActivation, under: managedRoot)
            ]]
        ]
        try FileManager.default.createDirectory(
            at: journalURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
            .write(to: journalURL, options: .atomic)
    }

    func remove() {
        if let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey]
        ) {
            while let item = enumerator.nextObject() as? URL {
                if (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                    try? FileManager.default.setAttributes(
                        [.posixPermissions: 0o755],
                        ofItemAtPath: item.path
                    )
                }
            }
        }
        try? FileManager.default.removeItem(at: root)
    }

    private func relativePath(_ url: URL, under root: URL) -> String {
        String(url.standardizedFileURL.path.dropFirst(root.standardizedFileURL.path.count + 1))
    }
}

private actor SwitchableManifests: DeviceGroupManifestServing {
    private var manifest: GroupManifest
    init(manifest: GroupManifest) { self.manifest = manifest }
    func set(_ next: GroupManifest) { manifest = next }
    func fetchManifest(route: DeviceGroupManifestRoute, credential: StoredDeviceCredential) async throws -> GroupManifest {
        manifest
    }
}

private struct FixedManifests: DeviceGroupManifestServing {
    let manifest: GroupManifest
    func fetchManifest(route: DeviceGroupManifestRoute, credential: StoredDeviceCredential) async throws -> GroupManifest {
        manifest
    }
}

@MainActor
struct SetBackgroundUpdatesTests {
    private func updates(_ fixture: GroupTransactionFixture, installer: ManagedSkillInstaller, manifest: GroupManifest,
                         now: @escaping () -> Date = Date.init,
                         isBlocked: @escaping @MainActor () -> Bool = { false }) -> SetBackgroundUpdates {
        let other = fixture.root.appendingPathComponent("codex-skills", isDirectory: true)
        return SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: FixedManifests(manifest: manifest), installer: installer,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package), coordinator: UpdateInstallCoordinator(),
            home: fixture.root,
            destination: { target in
                target == .claude ? fixture.destination : ManagedGroupSnapshotDestination(
                    agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global", rootURL: other)
            },
            isBlocked: isBlocked, now: now, pause: { try await Task.sleep(for: .milliseconds(5)) })
    }

    private func followed(_ fixture: GroupTransactionFixture, installer: ManagedSkillInstaller) async throws {
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-old")
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed), credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package))
    }

    private func nextVersion(_ fixture: GroupTransactionFixture, scan: [String: Any]? = nil) throws -> GroupManifest {
        var item = fixture.installable(id: "example", name: "example", kind: "catalog",
                                       source: fixture.catalogSource(), releaseID: "release-new")
        if let scan { item["scan"] = scan }
        return try fixture.manifest(revision: 8, items: [item])
    }

    @Test func aCleanFollowedSetUpdatesOnItsOwnWithANote() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let updates = updates(fixture, installer: installer, manifest: try nextVersion(fixture))
        var changed = 0
        updates.onChanged = { changed += 1 }

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills())])
        #expect(updates.notes.first?.setName == "Team Skills")
        #expect(changed == 1)
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 8)
        // Closed, the note stays gone.
        updates.dismiss(updates.notes[0])
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.isEmpty)
    }

    @Test func anEditedCopyKeepsThePersonsVersionWithANoteAndNoQuestion() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let updates = updates(fixture, installer: installer, manifest: try nextVersion(fixture))

        await updates.requestRun(force: true)?.value

        let kept = SetUpdateNote.Kind.updated(count: 0, kept: KeptSkills(changed: ["example"]))
        #expect(updates.notes.map(\.kind) == [kept])
        #expect(!SetUpdateNotesView.isWaiting(kept))
        #expect(SetUpdateNotesView.text(updates.notes[0])
            == "Team Skills has a new version of example. You changed example here, so we kept your version.")
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
        #expect(!FileManager.default.fileExists(atPath: fixture.trashRoot.path))
        // Checked again, the same news isn't said twice once closed.
        updates.dismiss(updates.notes[0])
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.isEmpty)
    }

    @Test func theRestOfTheSetUpdatesWhileAnEditedSkillKeepsItsVersion() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let other = fixture.catalogSource(id: "source-other", catalogSkillID: "owner/repo:other", normalizedRoot: "skills/other")
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog", source: fixture.catalogSource(), releaseID: "release-old"),
            fixture.installable(id: "other", name: "other", kind: "catalog", source: other, releaseID: "release-old-other"),
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed), credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        let before = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let next = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog", source: fixture.catalogSource(), releaseID: "release-new"),
            fixture.installable(id: "other", name: "other", kind: "catalog", source: other, releaseID: "release-new-other"),
        ])
        let updates = updates(fixture, installer: installer, manifest: next)

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills(changed: ["example"]))])
        #expect(SetUpdateNotesView.text(updates.notes[0])
            == "Team Skills updated 1 skill in Claude. You changed example here, so we kept your version.")
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
        let after = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        #expect(after.groupRevision == 8)
        // The edited skill stays at the version this Mac had; the other one moved on.
        #expect(after.items.first { $0.id == "example" }?.state == before.items.first { $0.id == "example" }?.state)
        #expect(after.items.first { $0.id == "other" }?.state != before.items.first { $0.id == "other" }?.state)
        // The Set's version is still on offer (in the Set's window), never forced: the edit shows as an update.
        let diff = try #require(try await installer.detectGroupSubscription(manifest: next, route: fixture.route, destination: fixture.destination))
        #expect(diff.changes.first { $0.id == "example" }?.isReplaceableEdit == true)
        // Checked again: nothing more to do, and the note stays as it was.
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills(changed: ["example"]))])
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
    }

    @Test func aNewVersionTheScanFlaggedWaitsForThePerson() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let flagged: [String: Any] = ["status": "flagged", "scannedAt": "2026-11-29T10:00:00.000Z", "findingCount": 1,
            "findings": [["rule": "download_and_run", "label": "download_and_run", "severity": "high", "path": "run.sh", "line": 2]]]
        let updates = updates(fixture, installer: installer, manifest: try nextVersion(fixture, scan: flagged))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.waitingForScan(names: ["example"])])
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 7)
    }

    @Test func aPrivateVersionNotScannedYetWaitsQuietlyForTheNextRun() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        var item = fixture.installable(id: "example", name: "example", kind: "catalog",
                                       source: fixture.catalogSource(), releaseID: "release-new")
        item["scan"] = NSNull()
        let updates = updates(fixture, installer: installer, manifest: try fixture.manifest(revision: 8, items: [item]))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.isEmpty)
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 7)
    }

    @Test func anEditedSkillWhoseFolderTheSetGivesToAnotherSkillWaitsAndIsNeverOverwritten() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        // The Set swaps the edited skill for a different one with the same name.
        let swapped = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "replacement", name: "example", kind: "catalog",
                                source: fixture.catalogSource(id: "source-replacement", catalogSkillID: "owner/repo:replacement",
                                                              normalizedRoot: "skills/replacement"),
                                releaseID: "release-replacement"),
        ])
        let updates = updates(fixture, installer: installer, manifest: swapped)

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.waitingForEdits(names: ["example"])])
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 7)
        // Asked directly, the installer refuses to keep it too.
        let base = try fixture.request(swapped, mode: .subscribed)
        await #expect(throws: (any Error).self) {
            _ = try await installer.applyGroupSubscriptionUpdate(
                ManagedGroupSnapshotInstallRequest(manifest: base.manifest, route: base.route, destination: base.destination,
                                                   mode: .subscribed, keepingEdits: true),
                credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        }
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
    }

    @Test func aSkillThePersonDeletedStaysRemovedWithoutAsking() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        // The person deleted the skill from Claude's folder.
        try FileManager.default.removeItem(at: fixture.targetRoot.appendingPathComponent("example", isDirectory: true))
        let updates = updates(fixture, installer: installer, manifest: try nextVersion(fixture))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(removed: ["example"]))])
        #expect(SetUpdateNotesView.text(updates.notes[0])
            == "Team Skills has a new version of example. You removed example here, so it stays removed.")
        #expect(!FileManager.default.fileExists(atPath: fixture.targetRoot.appendingPathComponent("example").path))
    }

    @Test func aBlockedRunLeavesNotesAndDoesNotCountAsACheck() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        var blocked = false
        let updates = updates(fixture, installer: installer, manifest: try nextVersion(fixture), isBlocked: { blocked })
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.count == 1)
        blocked = true
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.count == 1)
        blocked = false
        // The blocked ask didn't count: a normal ask may still run once the interval allows; the note is still there.
        #expect(updates.notes.first?.revision == 8)
    }

    @Test func aKeptNoteClearsOnceThePersonTakesTheSetsVersionAndTheWindowCloses() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let localFile = fixture.targetRoot.appendingPathComponent("example/references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let next = try nextVersion(fixture)
        var windowOpen = false
        let updates = updates(fixture, installer: installer, manifest: next, isBlocked: { windowOpen })
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["example"]))])

        // The person opens the Set and takes its version; the window's own check runs while it's still open.
        windowOpen = true
        let base = try fixture.request(next, mode: .subscribed)
        _ = try await installer.applyGroupSubscriptionUpdate(
            ManagedGroupSnapshotInstallRequest(manifest: base.manifest, route: base.route, destination: base.destination,
                                               mode: .subscribed, replacingEdits: true),
            credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.count == 1)

        windowOpen = false
        for _ in 0..<200 where !updates.notes.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        #expect(updates.notes.isEmpty)
    }

    @Test func editedAndDeletedSkillsAreKeptAndTheRestStillUpdates() throws {
        func change(_ id: String, _ action: GroupSubscriptionPackageAction, _ state: GroupSubscriptionLocalState) -> GroupSubscriptionChange {
            GroupSubscriptionChange(id: id, name: id, kind: .updated, wasReordered: false, isMetadataOnly: false,
                                    localState: state, packageAction: action)
        }
        let diff = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8, changes: [
            change("edited", .update, .modified), change("deleted", .update, .missing),
            GroupSubscriptionChange(id: "same", name: "same", kind: .unchanged, wasReordered: false, isMetadataOnly: false,
                                    localState: .clean, packageAction: .none),
        ])
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let manifest = try fixture.manifest(revision: 8, items: [])
        let kept = KeptSkills(changed: ["edited"], removed: ["deleted"])
        #expect(SetUpdateDecision.decide(diff, manifest: manifest) == .keepOnly(kept))
        let more = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8,
                                         changes: diff.changes + [change("fresh", .update, .clean)])
        #expect(SetUpdateDecision.decide(more, manifest: manifest) == .apply(kept: kept))
        // A skill replaced with the person's own folder is kept like an edited one; the rest still updates.
        let replaced = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8,
                                             changes: [change("mine", .update, .replaced), change("fresh", .update, .clean)])
        #expect(SetUpdateDecision.decide(replaced, manifest: manifest) == .apply(kept: KeptSkills(changed: ["mine"])))
        let replacedAndRemoved = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8,
                                                       changes: [change("mine", .remove, .replaced), change("fresh", .update, .clean)])
        #expect(SetUpdateDecision.decide(replacedAndRemoved, manifest: manifest) == .apply(kept: KeptSkills(changed: ["mine"])))
        // A rename can't keep it: that waits for the person, naming it.
        let renamed = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8,
                                            changes: [change("mine", .rename, .replaced), change("fresh", .update, .clean)])
        #expect(SetUpdateDecision.decide(renamed, manifest: manifest) == .waitForEdits(["mine"]))
        // A skill here that can't be read still stops it, and says which.
        let unreadable = GroupSubscriptionDiff(groupId: "g", installedRevision: 7, currentRevision: 8,
                                               changes: [change("broken", .update, .unreadable), change("mine", .update, .replaced),
                                                         change("fresh", .update, .clean)])
        #expect(SetUpdateDecision.decide(unreadable, manifest: manifest) == .blocked(["broken"]))
        let note = SetUpdateNote(setName: "Team", target: .claude,
                                 route: try DeviceGroupManifestRoute(handle: "owner", groupSlug: "team"),
                                 groupId: "g", revision: 8, kind: .waitingForUnreadable(names: ["broken"]))
        #expect(SetUpdateNotesView.text(note).contains("broken"))
        #expect(SetUpdateNotesView.isWaiting(note.kind))
    }

    @Test(arguments: [false, true])
    func aReplacedCopyIsKeptWhileTheRestOfTheSetUpdatesInTheBackground(_ libraryOwnsIt: Bool) async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let baseline = try fixture.manifest(revision: 7, items: [
            fixture.installable(id: "mine", name: "mine", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-old"),
            fixture.installable(id: "fresh", name: "fresh", kind: "catalog",
                                source: fixture.catalogSource(id: "source-2"), releaseID: "release-old")
        ])
        _ = try await installer.installGroupSnapshot(
            fixture.request(baseline, mode: .subscribed),
            credential: fixture.credential,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package)
        )
        // Managed files are read-only, so the person put their own folder in the Set's skill's place.
        let target = fixture.targetRoot.appendingPathComponent("mine", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("# mine\n".utf8).write(to: target.appendingPathComponent("SKILL.md"))
        if libraryOwnsIt {
            // Or a library install took the folder: its install record says so.
            try SkillInstallProvenanceStore.write(catalogSkillId: "owner/repo:mine", githubUrl: "https://github.com/owner/repo",
                                                  skillMdSha: String(repeating: "a", count: 40),
                                                  targetRoot: fixture.targetRoot, targetName: "mine")
        }
        let freshBefore = try fixture.targetDestination("fresh")
        let next = try fixture.manifest(revision: 8, items: [
            fixture.installable(id: "mine", name: "mine", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-new"),
            fixture.installable(id: "fresh", name: "fresh", kind: "catalog",
                                source: fixture.catalogSource(id: "source-2"), releaseID: "release-new")
        ])

        let updates = updates(fixture, installer: installer, manifest: next)
        await updates.requestRun(force: true)?.value

        let kept = libraryOwnsIt ? KeptSkills(managedElsewhere: ["mine"]) : KeptSkills(changed: ["mine"])
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: kept)])
        let text = SetUpdateNotesView.text(updates.notes[0])
        if libraryOwnsIt {
            #expect(text.contains("mine here is managed by something else, so it was left as is."))
            #expect(!text.contains("You changed"))
        } else {
            #expect(text.contains("You changed mine here, so we kept your version."))
        }
        // Their folder is untouched; the other skill moved to the Set's new version.
        #expect(try String(contentsOf: target.appendingPathComponent("SKILL.md"), encoding: .utf8) == "# mine\n")
        #expect(try fixture.targetDestination("fresh") != freshBefore)
        let record = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        #expect(record.groupRevision == 8)
        // Its record entry stays at the version this Mac had, so the Set's version is still offered, never forced.
        let diff = try #require(try await installer.detectGroupSubscription(
            manifest: next, route: fixture.request(next, mode: .subscribed).route, destination: fixture.destination))
        #expect(diff.keptChanges.map(\.name) == ["mine"])
        #expect(diff.keptChanges.first?.localState == (libraryOwnsIt ? .managedElsewhere : .replaced))
        let pending = diff.changes.filter { $0.kind != .unchanged }
        #expect(pending.allSatisfy { $0.isKeptByUpdate })
    }

    /// The followed skill's next version with these files (the fixture's own files unless given).
    private func version(_ fixture: GroupTransactionFixture, revision: Int, releaseID: String,
                         coordinates: SkillPackageCoordinates? = nil) throws -> GroupManifest {
        var item = fixture.installable(id: "example", name: "example", kind: "catalog",
                                       source: fixture.catalogSource(), releaseID: releaseID)
        if let coordinates, var installability = item["installability"] as? [String: Any],
           var release = installability["release"] as? [String: Any] {
            release["treeSha"] = coordinates.treeSha
            release["skillMdSha"] = coordinates.skillMdSha
            installability["release"] = release
            item["installability"] = installability
        }
        return try fixture.manifest(revision: revision, items: [item])
    }

    /// A folder of the person's own holding exactly these files.
    private func writeOwnCopy(_ entries: [SkillPackageEntry], to folder: URL) throws {
        for entry in entries {
            let file = folder.appendingPathComponent(entry.path)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try entry.data.write(to: file)
            try FileManager.default.setAttributes([.posixPermissions: entry.mode == "100755" ? 0o755 : 0o644],
                                                  ofItemAtPath: file.path)
        }
    }

    private let otherFiles = SkillPackageCoordinates(commitSha: GroupSkillPackageTestSupport.commitSha,
                                                     treeSha: String(repeating: "b", count: 40),
                                                     skillMdSha: String(repeating: "c", count: 40))

    /// "Make versions match" links one agent's copy to another's, and an owner's own skill is the Set's source: the
    /// copy here is the person's, and already what the Set's new version holds.
    @Test(arguments: [false, true])
    func aCopyOfThePersonsOwnThatAlreadyHoldsTheSetsNewFilesIsNotNews(_ linked: Bool) async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        let own = linked ? fixture.root.appendingPathComponent("other-agent/example", isDirectory: true) : target
        try writeOwnCopy(fixture.package.entries, to: own)
        // Finder's file is no part of a skill.
        try Data("finder".utf8).write(to: own.appendingPathComponent(".DS_Store"))
        if linked { try FileManager.default.createSymbolicLink(at: target, withDestinationURL: own) }
        let manifests = SwitchableManifests(manifest: try version(fixture, revision: 8, releaseID: "release-new"))
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let updates = SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: manifests, installer: installer, packageLoader: loader,
            coordinator: UpdateInstallCoordinator(), home: fixture.root,
            destination: { target in
                target == .claude ? fixture.destination : ManagedGroupSnapshotDestination(
                    agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global",
                    rootURL: fixture.root.appendingPathComponent("codex-skills", isDirectory: true))
            },
            isBlocked: { false })
        var changed = 0
        updates.onChanged = { changed += 1 }

        await updates.requestRun(force: true)?.value

        // Nothing to say and nothing installed: the record just catches up, and the folder stays the person's.
        #expect(updates.notes.isEmpty)
        #expect(changed == 0)
        #expect(await loader.loadedNames().isEmpty)
        let record = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
        #expect(record.groupRevision == 8)
        guard case .installable(_, let releaseId, _, _, _) = try #require(record.items.first).state else {
            Issue.record("not installable"); return
        }
        #expect(releaseId == "release-new")
        let isLink = try target.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true
        #expect(isLink == linked)
        if linked { #expect(try FileManager.default.destinationOfSymbolicLink(atPath: target.path) == own.path) }
        #expect(FileManager.default.fileExists(atPath: own.appendingPathComponent(".DS_Store").path))
        #expect(!FileManager.default.fileExists(atPath: fixture.trashRoot.path))
        let route = try fixture.request(try version(fixture, revision: 8, releaseID: "release-new"), mode: .subscribed).route
        let settledDiff = try #require(try await installer.detectGroupSubscription(
            manifest: try version(fixture, revision: 8, releaseID: "release-new"), route: route, destination: fixture.destination))
        #expect(!settledDiff.hasUpstreamChanges)

        // A later version with other files is news again, and their copy is kept.
        await manifests.set(try version(fixture, revision: 9, releaseID: "release-third", coordinates: otherFiles))
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["example"]))])
        #expect(try String(contentsOf: own.appendingPathComponent("references/info.txt"), encoding: .utf8) == "reference\n")
    }

    @Test func aKeptNoteGoesOnceTheSetsVersionIsWhatThePersonHas() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("# mine\n".utf8).write(to: target.appendingPathComponent("SKILL.md"))
        let manifests = SwitchableManifests(manifest: try version(fixture, revision: 8, releaseID: "release-new", coordinates: otherFiles))
        let updates = SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: manifests, installer: installer,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package),
            coordinator: UpdateInstallCoordinator(), home: fixture.root,
            destination: { target in
                target == .claude ? fixture.destination : ManagedGroupSnapshotDestination(
                    agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global",
                    rootURL: fixture.root.appendingPathComponent("codex-skills", isDirectory: true))
            },
            isBlocked: { false })
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["example"]))])

        // The Set takes the person's version (their save reached it): nothing is kept back any more.
        let mine = try CloudSaveFolder.read(directory: target).coordinates
        await manifests.set(try version(fixture, revision: 9, releaseID: "release-mine", coordinates: mine))
        await updates.requestRun(force: true)?.value

        #expect(updates.notes.isEmpty)
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 9)
        #expect(try String(contentsOf: target.appendingPathComponent("SKILL.md"), encoding: .utf8) == "# mine\n")
    }

    @Test func anEditThatIsExactlyTheSetsNewVersionUpdatesLikeACleanCopy() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        let localFile = target.appendingPathComponent("references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let before = try fixture.targetDestination("example")
        // The Set's next version holds the very files the person now has.
        let edited = try CloudSaveFolder.read(directory: target)
        let coordinates = SkillPackageCoordinates(commitSha: fixture.package.coordinates.commitSha,
                                                  treeSha: edited.coordinates.treeSha,
                                                  skillMdSha: edited.coordinates.skillMdSha)
        let next = try version(fixture, revision: 8, releaseID: "release-new", coordinates: coordinates)
        let updates = SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: FixedManifests(manifest: next), installer: installer,
            packageLoader: RecordingGroupPackageLoader(package: SkillPackage(coordinates: coordinates, entries: edited.entries)),
            coordinator: UpdateInstallCoordinator(), home: fixture.root,
            destination: { target in
                target == .claude ? fixture.destination : ManagedGroupSnapshotDestination(
                    agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global",
                    rootURL: fixture.root.appendingPathComponent("codex-skills", isDirectory: true))
            },
            isBlocked: { false })

        await updates.requestRun(force: true)?.value

        // It's the Set's install again, at the new version; nothing of the person's was lost or needed keeping.
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills())])
        #expect(try fixture.targetDestination("example") != before)
        #expect(try String(contentsOf: localFile, encoding: .utf8) == "local edit\n")
        #expect(!FileManager.default.fileExists(atPath: fixture.trashRoot.path))
        let diff = try #require(try await installer.detectGroupSubscription(
            manifest: next, route: fixture.request(next, mode: .subscribed).route, destination: fixture.destination))
        #expect(!diff.hasUpstreamChanges)
        #expect(!diff.hasLocalChanges)
    }

    private func codex(_ fixture: GroupTransactionFixture) -> ManagedGroupSnapshotDestination {
        ManagedGroupSnapshotDestination(agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global",
                                        rootURL: fixture.root.appendingPathComponent("codex-skills", isDirectory: true))
    }

    private func updates(_ fixture: GroupTransactionFixture, installer: ManagedSkillInstaller,
                         manifests: any DeviceGroupManifestServing, package: SkillPackage? = nil) -> SetBackgroundUpdates {
        let other = codex(fixture)
        return SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: manifests, installer: installer,
            packageLoader: RecordingGroupPackageLoader(package: package ?? fixture.package),
            coordinator: UpdateInstallCoordinator(), home: fixture.root,
            destination: { $0 == .claude ? fixture.destination : other }, isBlocked: { false })
    }

    /// The followed skill with one file changed, as the Set's next version.
    private func changedPackage(_ fixture: GroupTransactionFixture) throws -> SkillPackage {
        let folder = fixture.root.appendingPathComponent("next-files", isDirectory: true)
        try writeOwnCopy(fixture.package.entries, to: folder)
        try Data("newer\n".utf8).write(to: folder.appendingPathComponent("references/info.txt"))
        let read = try CloudSaveFolder.read(directory: folder)
        return SkillPackage(
            coordinates: SkillPackageCoordinates(commitSha: fixture.package.coordinates.commitSha,
                                                 treeSha: read.coordinates.treeSha, skillMdSha: read.coordinates.skillMdSha),
            entries: read.entries)
    }

    /// "Make versions match" can leave one agent's copy a link to the other agent's install of the same Set skill.
    /// Whichever agent is checked first, the linked copy follows the install without "we kept your version".
    @Test(arguments: [GroupSnapshotInstallTarget.claude, .codex])
    func aCopyLinkedToTheOtherAgentsInstallFollowsItWithoutANote(_ linked: GroupSnapshotInstallTarget) async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let baseline = try version(fixture, revision: 7, releaseID: "release-old")
        _ = try await installer.installGroupSnapshot(
            ManagedGroupSnapshotInstallRequest(manifest: baseline, route: try fixture.route,
                                               destination: codex(fixture), mode: .subscribed),
            credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        let claudeCopy = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        let codexCopy = codex(fixture).rootURL.appendingPathComponent("example", isDirectory: true)
        let (link, install) = linked == .claude ? (claudeCopy, codexCopy) : (codexCopy, claudeCopy)
        try FileManager.default.removeItem(at: link)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: install)
        let next = try changedPackage(fixture)
        let manifest = try version(fixture, revision: 8, releaseID: "release-new", coordinates: next.coordinates)
        let updates = updates(fixture, installer: installer, manifests: FixedManifests(manifest: manifest), package: next)

        await updates.requestRun(force: true)?.value

        // One update, in the agent that holds the install; the linked copy is the same files, and still a link.
        #expect(updates.notes.map(\.target) == [linked == .claude ? .codex : .claude])
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills())])
        for root in [fixture.targetRoot, codex(fixture).rootURL] {
            #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: root)?.groupRevision == 8)
        }
        #expect(try FileManager.default.destinationOfSymbolicLink(atPath: link.path) == install.path)
        #expect(try String(contentsOf: link.appendingPathComponent("references/info.txt"), encoding: .utf8) == "newer\n")
        #expect(!FileManager.default.fileExists(atPath: fixture.trashRoot.path))

        // And it stays quiet.
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills())])
    }

    /// The same link in a Set whose other skill really updates: the update is still news, the link is not "kept".
    @Test func aLinkedCopyInASetThatAlsoUpdatesIsNotReportedAsKept() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        let next = try changedPackage(fixture)
        func manifest(_ revision: Int, _ release: String, _ coordinates: SkillPackageCoordinates) throws -> GroupManifest {
            try fixture.manifest(revision: revision, items: [
                ("example", fixture.catalogSource()),
                ("second", fixture.catalogSource(id: "source-second", catalogSkillID: "owner/repo:second",
                                                 normalizedRoot: "skills/second"))
            ].map { name, source -> [String: Any] in
                var item = fixture.installable(id: name, name: name, kind: "catalog", source: source,
                                               releaseID: "\(release)-\(name)")
                if var installability = item["installability"] as? [String: Any],
                   var release = installability["release"] as? [String: Any] {
                    release["treeSha"] = coordinates.treeSha
                    release["skillMdSha"] = coordinates.skillMdSha
                    installability["release"] = release
                    item["installability"] = installability
                }
                return item
            })
        }
        for destination in [fixture.destination, codex(fixture)] {
            _ = try await installer.installGroupSnapshot(
                ManagedGroupSnapshotInstallRequest(manifest: try manifest(7, "release-old", fixture.package.coordinates),
                                                   route: try fixture.route, destination: destination, mode: .subscribed),
                credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        }
        let link = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        let install = codex(fixture).rootURL.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: link)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: install)
        let updates = updates(fixture, installer: installer,
                              manifests: FixedManifests(manifest: try manifest(8, "release-new", next.coordinates)), package: next)

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.target) == [.claude, .codex])
        #expect(updates.notes.map(\.kind) == [.updated(count: 1, kept: KeptSkills()), .updated(count: 2, kept: KeptSkills())])
        #expect(try FileManager.default.destinationOfSymbolicLink(atPath: link.path) == install.path)
    }

    /// One more file, or a file that can now be run, is a change of the person's: their copy is kept.
    @Test(arguments: [true, false])
    func aCopyThatIsNearlyTheSetsNewVersionIsStillKept(_ extraFile: Bool) async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        try writeOwnCopy(fixture.package.entries, to: target)
        if extraFile {
            try Data("mine\n".utf8).write(to: target.appendingPathComponent("notes.txt"))
        } else {
            try FileManager.default.setAttributes([.posixPermissions: 0o755],
                                                  ofItemAtPath: target.appendingPathComponent("references/info.txt").path)
        }
        let updates = updates(fixture, installer: installer,
                              manifests: FixedManifests(manifest: try version(fixture, revision: 8, releaseID: "release-new")))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["example"]))])
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 7)
    }

    /// Cloud save never reads the hidden files of a folder it reaches through a link (a project's .env, say), so
    /// the Set's version of a skill linked in from a project doesn't have them.
    @Test func hiddenFilesOfALinkedFolderDontMakeItAnotherVersion() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        try FileManager.default.removeItem(at: target)
        let own = fixture.root.appendingPathComponent("project/skills/example", isDirectory: true)
        try writeOwnCopy(fixture.package.entries, to: own)
        try Data("KEY=1\n".utf8).write(to: own.appendingPathComponent(".env"))
        try FileManager.default.createSymbolicLink(at: target, withDestinationURL: own)
        let updates = updates(fixture, installer: installer,
                              manifests: FixedManifests(manifest: try version(fixture, revision: 8, releaseID: "release-new")))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.isEmpty)
        #expect(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot)?.groupRevision == 8)
        #expect(try String(contentsOf: own.appendingPathComponent(".env"), encoding: .utf8) == "KEY=1\n")
    }

    /// Updating the Set's install replaces its folder, so it only counts as the new version when it holds that
    /// version's files and nothing more: here Finder's file is one more, and the copy is kept.
    @Test func anEditedCopyHoldingMoreThanTheSetsNewFilesIsKept() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let target = fixture.targetRoot.appendingPathComponent("example", isDirectory: true)
        let localFile = target.appendingPathComponent("references/info.txt")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: localFile.path)
        try Data("local edit\n".utf8).write(to: localFile)
        let content = target.resolvingSymlinksInPath()
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: content.path)
        let extra = content.appendingPathComponent(".DS_Store")
        try Data("finder".utf8).write(to: extra)
        let before = try fixture.targetDestination("example")
        // The Set's next version holds the files the person now has; a saved version never has Finder's file.
        let edited = try CloudSaveFolder.read(directory: target)
        let coordinates = SkillPackageCoordinates(commitSha: fixture.package.coordinates.commitSha,
                                                  treeSha: edited.coordinates.treeSha,
                                                  skillMdSha: edited.coordinates.skillMdSha)
        let next = try version(fixture, revision: 8, releaseID: "release-new", coordinates: coordinates)
        let updates = updates(fixture, installer: installer, manifests: FixedManifests(manifest: next),
                              package: SkillPackage(coordinates: coordinates, entries: edited.entries))

        await updates.requestRun(force: true)?.value

        #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["example"]))])
        #expect(try fixture.targetDestination("example") == before)
        #expect(FileManager.default.fileExists(atPath: extra.path))
    }

    /// One skill of the person's own already at the Set's new version, another that differs: only the second is kept.
    @Test func aSetWithOneCopyAlreadyCurrentAndOneKeptSaysOnlyWhatIsKept() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        func items(_ release: String) -> [[String: Any]] {
            [fixture.installable(id: "example", name: "example", kind: "catalog",
                                 source: fixture.catalogSource(), releaseID: release),
             fixture.installable(id: "second", name: "second", kind: "catalog",
                                 source: fixture.catalogSource(id: "source-second", catalogSkillID: "owner/repo:second",
                                                               normalizedRoot: "skills/second"),
                                 releaseID: "\(release)-second")]
        }
        _ = try await installer.installGroupSnapshot(
            fixture.request(try fixture.manifest(revision: 7, items: items("release-old")), mode: .subscribed),
            credential: fixture.credential, packageLoader: RecordingGroupPackageLoader(package: fixture.package))
        for name in ["example", "second"] {
            try FileManager.default.removeItem(at: fixture.targetRoot.appendingPathComponent(name))
        }
        try writeOwnCopy(fixture.package.entries, to: fixture.targetRoot.appendingPathComponent("example", isDirectory: true))
        let second = fixture.targetRoot.appendingPathComponent("second", isDirectory: true)
        try FileManager.default.createDirectory(at: second, withIntermediateDirectories: true)
        try Data("# mine\n".utf8).write(to: second.appendingPathComponent("SKILL.md"))
        let loader = RecordingGroupPackageLoader(package: fixture.package)
        let updates = SetBackgroundUpdates(
            credential: { fixture.credential },
            manifests: FixedManifests(manifest: try fixture.manifest(revision: 8, items: items("release-new"))),
            installer: installer, packageLoader: loader, coordinator: UpdateInstallCoordinator(), home: fixture.root,
            destination: { [codex = codex(fixture)] in $0 == .claude ? fixture.destination : codex }, isBlocked: { false })

        for _ in 0..<2 {
            await updates.requestRun(force: true)?.value

            #expect(updates.notes.map(\.kind) == [.updated(count: 0, kept: KeptSkills(changed: ["second"]))])
            #expect(await loader.loadedNames().isEmpty)
            let record = try #require(try GroupSubscriptionStore.read(groupId: fixture.groupID, targetRoot: fixture.targetRoot))
            let releases = record.items.map { item -> String in
                if case .installable(_, let release, _, _, _) = item.state { return release }
                return "none"
            }
            #expect(releases == ["release-new", "release-old-second"])
            #expect(try String(contentsOf: second.appendingPathComponent("SKILL.md"), encoding: .utf8) == "# mine\n")
        }
    }

    @Test func aClosedNoteHidesOnlyThatVersionsNews() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let installer = fixture.installer()
        try await followed(fixture, installer: installer)
        let manifests = SwitchableManifests(manifest: try nextVersion(fixture))
        let other = fixture.root.appendingPathComponent("codex-skills", isDirectory: true)
        let updates = SetBackgroundUpdates(
            credential: { fixture.credential }, manifests: manifests, installer: installer,
            packageLoader: RecordingGroupPackageLoader(package: fixture.package), coordinator: UpdateInstallCoordinator(),
            home: fixture.root,
            destination: { target in
                target == .claude ? fixture.destination : ManagedGroupSnapshotDestination(
                    agent: .codex, scope: .userGlobal, rootIdentifier: "codex-user-global", rootURL: other)
            },
            isBlocked: { false })
        await updates.requestRun(force: true)?.value
        updates.dismiss(updates.notes[0])
        await manifests.set(try fixture.manifest(revision: 9, items: [
            fixture.installable(id: "example", name: "example", kind: "catalog",
                                source: fixture.catalogSource(), releaseID: "release-third")
        ]))
        await updates.requestRun(force: true)?.value
        #expect(updates.notes.map(\.revision) == [9])
    }

    @Test func checksAtMostEveryIntervalUnlessAsked() async throws {
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        var clock = Date(timeIntervalSince1970: 1_000_000)
        let updates = updates(fixture, installer: fixture.installer(), manifest: try nextVersion(fixture), now: { clock })
        await updates.requestRun()?.value
        #expect(updates.requestRun() == nil)
        clock.addTimeInterval(SetBackgroundUpdates.defaultInterval + 1)
        #expect(updates.requestRun() != nil)
    }

    @Test func onlyAWellFormedRouteAndTheRecordsOwnFileCount() throws {
        #expect(DeviceGroupManifestRoute(recordRoute: "/u/owner/sets/team-skills")?.groupSlug == "team-skills")
        #expect(DeviceGroupManifestRoute(recordRoute: "/u/owner/sets") == nil)
        #expect(DeviceGroupManifestRoute(recordRoute: "u/owner/sets/team-skills") == nil)
        #expect(DeviceGroupManifestRoute(recordRoute: "/x/owner/sets/team-skills") == nil)
        let fixture = try GroupTransactionFixture()
        defer { fixture.remove() }
        let folder = fixture.targetRoot.appendingPathComponent(".omgskills/groups", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("not json".utf8).write(to: folder.appendingPathComponent("junk.json"))
        #expect(GroupSubscriptionStore.records(targetRoot: fixture.targetRoot).isEmpty)
    }
}
