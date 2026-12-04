import Foundation
import Observation

protocol GroupSnapshotInstalling: GroupSubscriptionDetecting, Sendable {
    func installGroupSnapshot(
        _ request: ManagedGroupSnapshotInstallRequest,
        credential: StoredDeviceCredential,
        packageLoader: any GroupSkillPackageLoading
    ) async throws -> ManagedGroupSnapshotInstallResult

    func applyGroupSubscriptionUpdate(
        _ request: ManagedGroupSnapshotInstallRequest,
        credential: StoredDeviceCredential,
        packageLoader: any GroupSkillPackageLoading
    ) async throws -> ManagedGroupSnapshotInstallResult
}

extension GroupSnapshotInstalling {
    func detectGroupSubscription(
        manifest: GroupManifest,
        route: DeviceGroupManifestRoute,
        destination: ManagedGroupSnapshotDestination
    ) async throws -> GroupSubscriptionDiff? {
        nil
    }
}

extension ManagedSkillInstaller: GroupSnapshotInstalling {}

enum GroupSnapshotInstallTarget: String, CaseIterable, Hashable, Identifiable, Sendable {
    case claude
    case codex

    var id: String { rawValue }

    var title: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        }
    }

    func destination(homeDirectory: URL) -> ManagedGroupSnapshotDestination {
        let rootComponent: String
        let rootIdentifier: String
        let agent: ManagedSkillTargetAgent

        switch self {
        case .claude:
            rootComponent = ".claude/skills"
            rootIdentifier = "claude-user-global"
            agent = .claude
        case .codex:
            rootComponent = ".codex/skills"
            rootIdentifier = "codex-user-global"
            agent = .codex
        }

        return ManagedGroupSnapshotDestination(
            agent: agent,
            scope: .userGlobal,
            rootIdentifier: rootIdentifier,
            rootURL: homeDirectory
                .appendingPathComponent(rootComponent, isDirectory: true)
                .standardizedFileURL
        )
    }
}

/// Where the Set window installs: one skills folder, or every one.
enum GroupSnapshotInstallPlace: Hashable, Identifiable, Sendable {
    case one(GroupSnapshotInstallTarget)
    case all

    static var choices: [Self] { GroupSnapshotInstallTarget.allCases.map(Self.one) + [.all] }

    var id: String {
        switch self {
        case .one(let target): target.rawValue
        case .all: "all"
        }
    }

    var targets: [GroupSnapshotInstallTarget] {
        switch self {
        case .one(let target): [target]
        case .all: GroupSnapshotInstallTarget.allCases
        }
    }

    var title: String { GroupSnapshotInstallPlace.title(targets) }

    static func title(_ targets: [GroupSnapshotInstallTarget]) -> String {
        let names = targets.map(\.title)
        guard let last = names.last else { return "" }
        return names.count == 1 ? last : names.dropLast().joined(separator: ", ") + " and " + last
    }
}

struct GroupSnapshotInstallItem: Identifiable, Equatable, Sendable {
    enum Availability: Equatable, Sendable {
        case installable
        case metadataOnly(reason: String)
    }

    let id: String
    let name: String
    let description: String?
    let note: String?
    let position: Int
    let availability: Availability
    /// What the background scan found, for private items; nil when there's nothing to show.
    var scan: GroupItemScanVerdict? = nil
}

struct GroupSnapshotInstallSummary: Equatable, Sendable {
    let installedCount: Int
    let updatedCount: Int
    let removedCount: Int
    let skippedCount: Int
    let alreadyInstalledCount: Int

    init(
        installedCount: Int,
        updatedCount: Int,
        removedCount: Int = 0,
        skippedCount: Int,
        alreadyInstalledCount: Int = 0
    ) {
        self.installedCount = installedCount
        self.updatedCount = updatedCount
        self.removedCount = removedCount
        self.skippedCount = skippedCount
        self.alreadyInstalledCount = alreadyInstalledCount
    }
}

struct GroupSnapshotInstallFailure: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case reconnectRequired
        case contentReadRequired
        case temporarilyUnavailable
        case packageUnavailable
        case installation
    }

    let kind: Kind
    let message: String

    var canRetry: Bool {
        switch kind {
        case .reconnectRequired, .contentReadRequired:
            false
        case .temporarilyUnavailable, .packageUnavailable, .installation:
            true
        }
    }
}

@MainActor
@Observable
final class GroupSnapshotInstallModel {
    enum Phase: Equatable, Sendable {
        case ready
        case installing
        case cancelling
        case success(GroupSnapshotInstallSummary)
        case failure(GroupSnapshotInstallFailure)
        case cancelled
    }

    enum SubscriptionPhase: Equatable, Sendable {
        case none
        case checking
        case existing(GroupSubscriptionDiff)
        case failure(String)
    }

    let groupName: String
    let groupDescription: String?
    let groupRevision: Int
    let items: [GroupSnapshotInstallItem]

    var selectedPlace: GroupSnapshotInstallPlace?
    /// Keep updated unless the person turns it off: new versions come in the background.
    var installMode: ManagedSkillInstallMode = .subscribed
    private(set) var phase: Phase = .ready
    private(set) var subscriptionPhase: SubscriptionPhase = .none
    /// With every place chosen: the places that already keep this Set updated, which an install leaves alone.
    private(set) var followedTargets: [GroupSnapshotInstallTarget] = []
    /// Each place this install finished in, in order, so a retry or cancel after a partial install is told apart.
    private(set) var completedTargets: [GroupSnapshotInstallTarget] = []
    /// What happened in each finished place; counts are per place, never added across places.
    private(set) var completedSummaries: [GroupSnapshotInstallTarget: GroupSnapshotInstallSummary] = [:]

    /// The one place chosen; nil with none or every place. Updating a followed Set works on one place at a time.
    var selectedTarget: GroupSnapshotInstallTarget? {
        get {
            guard case .one(let target) = selectedPlace else { return nil }
            return target
        }
        set { selectedPlace = newValue.map(GroupSnapshotInstallPlace.one) }
    }

    /// The places an install writes to: the chosen ones not already following this Set.
    var installTargets: [GroupSnapshotInstallTarget] {
        (selectedPlace?.targets ?? []).filter { !followedTargets.contains($0) }
    }

    @ObservationIgnored private let manifest: GroupManifest
    @ObservationIgnored private let route: DeviceGroupManifestRoute
    @ObservationIgnored private let credential: StoredDeviceCredential
    @ObservationIgnored private let installer: any GroupSnapshotInstalling
    @ObservationIgnored private let packageLoader: any GroupSkillPackageLoading
    @ObservationIgnored private let updateCoordinator: UpdateInstallCoordinator
    @ObservationIgnored private let homeDirectory: URL
    @ObservationIgnored private var activeTask: Task<Void, Never>?
    @ObservationIgnored private var activeAttemptID: UUID?
    @ObservationIgnored private var lastReplacingEdits = false

    init(
        manifest: GroupManifest,
        route: DeviceGroupManifestRoute,
        credential: StoredDeviceCredential,
        installer: any GroupSnapshotInstalling,
        packageLoader: any GroupSkillPackageLoading,
        updateCoordinator: UpdateInstallCoordinator,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) {
        self.manifest = manifest
        self.route = route
        self.credential = credential
        self.installer = installer
        self.packageLoader = packageLoader
        self.updateCoordinator = updateCoordinator
        self.homeDirectory = homeDirectory.standardizedFileURL
        groupName = manifest.group.name
        groupDescription = manifest.group.description
        groupRevision = manifest.group.revision
        items = manifest.items.map { item in
            GroupSnapshotInstallItem(
                id: item.id,
                name: item.name,
                description: item.description,
                note: item.note,
                position: item.position,
                availability: Self.presentationAvailability(for: item.installability),
                scan: item.scan.map(GroupItemScanVerdict.init)
            )
        }
    }

    /// Skills whose scan found something worth a look, by name, for the note above the list.
    var worthALookNames: [String] {
        items.filter { $0.scan?.isWorthALook == true }.map(\.name)
    }

    var installableCount: Int {
        items.reduce(into: 0) { count, item in
            if case .installable = item.availability {
                count += 1
            }
        }
    }

    var metadataOnlyCount: Int {
        items.count - installableCount
    }

    var isOperationActive: Bool {
        switch phase {
        case .installing, .cancelling:
            true
        case .ready, .success, .failure, .cancelled:
            false
        }
    }

    /// View-only skills are skipped without asking: they have nothing to install.
    var canInstall: Bool {
        phase == .ready
            && activeTask == nil
            && subscriptionPhase == .none
            && !installTargets.isEmpty
            && installableCount > 0
    }

    var existingSubscription: GroupSubscriptionDiff? {
        guard case .existing(let diff) = subscriptionPhase else { return nil }
        return diff
    }

    /// Updating keeps what the person changed or removed here as they have it, so only a skill this Set doesn't own
    /// here, or one that can't be read, holds it back. Nothing to do when the only news is for kept skills.
    var canApplySubscriptionUpdate: Bool {
        guard phase == .ready,
              activeTask == nil,
              let diff = existingSubscription,
              diff.hasUpstreamChanges,
              diff.canKeepEdits,
              !onlyKeptChanges else {
            return false
        }
        return true
    }

    /// The Set's only news is for skills the person changed or removed here, which updating keeps as they are.
    var onlyKeptChanges: Bool {
        guard let diff = existingSubscription, diff.hasUpstreamChanges, diff.canKeepEdits else { return false }
        return diff.changes.allSatisfy { $0.kind == .unchanged || $0.isKeptByUpdate }
    }

    /// Skills edited here that the update would replace, when edits are all that holds it back.
    var editedNames: [String] {
        guard let diff = existingSubscription else { return [] }
        let conflicts = diff.changes.filter(\.hasBlockingLocalConflict)
        guard !conflicts.isEmpty, conflicts.allSatisfy(\.isReplaceableEdit) else { return [] }
        return conflicts.map(\.name)
    }

    /// Skills changed here (edited, or replaced with the person's own folder) that updating leaves as they are.
    var keptChangedNames: [String] {
        guard let diff = existingSubscription, diff.hasUpstreamChanges, diff.canKeepEdits else { return [] }
        return diff.keptChanges.filter(\.isChangedHere).map(\.name)
    }

    /// Skills another install (another Set, a library install) now owns here, which updating leaves as they are.
    var keptElsewhereNames: [String] {
        guard let diff = existingSubscription, diff.hasUpstreamChanges, diff.canKeepEdits else { return [] }
        return diff.keptChanges.filter { $0.localState == .managedElsewhere }.map(\.name)
    }

    /// The skills holding this update back, when updating can't keep the person's changes: the ones it can't keep
    /// (can't be read, or renamed by the Set), or every changed one when the Set gives a kept skill's folder away.
    var blockingNames: [String] {
        guard let diff = existingSubscription, !diff.canKeepEdits else { return [] }
        let held = diff.changes.filter { $0.hasBlockingLocalConflict || $0.restoresRemovedSkill }
        let notKept = held.filter { !$0.isKeptByUpdate }
        return (notKept.isEmpty ? held : notKept).map(\.name)
    }

    /// "a here blocks this update. ..." naming what holds it back.
    static func blockedText(_ names: [String]) -> String {
        guard !names.isEmpty else { return "Local changes block this update. Restore or reinstall the affected skills first." }
        return "\(SetInstallList.text(names)) here \(names.count == 1 ? "blocks" : "block") this update. "
            + "Restore or reinstall \(names.count == 1 ? "it" : "them") first."
    }

    /// Skills the person deleted here that applying this update puts back.
    var restoredNames: [String] {
        existingSubscription?.changes.filter(\.restoresRemovedSkill).map(\.name) ?? []
    }

    /// The person may take the Set's version over their edits (each edited copy goes to the Trash first), and get
    /// back skills they removed here.
    var canReplaceEdits: Bool {
        guard phase == .ready, activeTask == nil, let diff = existingSubscription, diff.hasUpstreamChanges else { return false }
        let conflicts = diff.changes.filter(\.hasBlockingLocalConflict)
        guard conflicts.allSatisfy(\.isReplaceableEdit) else { return false }
        return !editedNames.isEmpty || !restoredNames.isEmpty
    }

    func selectTarget(_ target: GroupSnapshotInstallTarget?) {
        selectPlace(target.map(GroupSnapshotInstallPlace.one))
    }

    func selectPlace(_ place: GroupSnapshotInstallPlace?) {
        guard selectedPlace != place, !isOperationActive else { return }
        selectedPlace = place
        installMode = .subscribed
        followedTargets = []
        completedTargets = []
        completedSummaries = [:]
        subscriptionPhase = place == nil ? .none : .checking
    }

    /// One place: its followed Set, if any, so the window offers its update. Every place: which already follow it.
    func refreshSubscription() async {
        guard let place = selectedPlace else {
            subscriptionPhase = .none
            return
        }
        subscriptionPhase = .checking
        do {
            var followed: [GroupSnapshotInstallTarget] = []
            var single: GroupSubscriptionDiff?
            for target in place.targets {
                let diff = try await installer.detectGroupSubscription(
                    manifest: manifest,
                    route: route,
                    destination: target.destination(homeDirectory: homeDirectory)
                )
                try Task.checkCancellation()
                if diff != nil { followed.append(target) }
                single = diff
            }
            guard selectedPlace == place else { return }
            if case .one = place {
                followedTargets = []
                subscriptionPhase = single.map(SubscriptionPhase.existing) ?? .none
            } else {
                followedTargets = followed
                subscriptionPhase = .none
            }
        } catch is CancellationError {
            return
        } catch {
            guard selectedPlace == place else { return }
            subscriptionPhase = .failure(error.localizedDescription)
        }
    }

    var canDismiss: Bool {
        !isOperationActive
    }

    @discardableResult
    func startInstall() -> Task<Void, Never>? {
        let targets = installTargets.filter { !completedTargets.contains($0) }
        guard canInstall, !targets.isEmpty else { return nil }

        return startOperation(.install, targets: targets)
    }

    @discardableResult
    func startSubscriptionUpdate(replacingEdits: Bool = false) -> Task<Void, Never>? {
        guard replacingEdits ? canReplaceEdits : canApplySubscriptionUpdate, let selectedTarget else { return nil }
        lastReplacingEdits = replacingEdits

        return startOperation(.subscriptionUpdate, targets: [selectedTarget], replacingEdits: replacingEdits)
    }

    private enum RequestedOperation: Equatable, Sendable {
        case install
        case subscriptionUpdate
    }

    /// Installs in each place in turn. A place that finishes counts even if a later one fails or is cancelled,
    /// so Try again picks up only the places still to do.
    private func startOperation(
        _ operation: RequestedOperation,
        targets: [GroupSnapshotInstallTarget],
        replacingEdits: Bool = false
    ) -> Task<Void, Never> {
        let requests = targets.map { target in
            (target, ManagedGroupSnapshotInstallRequest(
                manifest: manifest,
                route: route,
                destination: target.destination(homeDirectory: homeDirectory),
                mode: operation == .subscriptionUpdate ? .subscribed : installMode,
                replacingEdits: operation == .subscriptionUpdate && replacingEdits,
                // A plain update leaves what the person changed or removed here as they have it.
                keepingEdits: operation == .subscriptionUpdate && !replacingEdits
            ))
        }
        let attemptID = UUID()
        let activity = updateCoordinator.beginActivity(.skillInstall)
        let installer = installer
        let credential = credential
        let packageLoader = packageLoader

        activeAttemptID = attemptID
        phase = .installing

        let task = Task { @MainActor [weak self] in
            defer {
                activity.finish()
                self?.finishAttempt(attemptID)
            }

            do {
                for (target, request) in requests {
                    try Task.checkCancellation()
                    let result = switch operation {
                    case .install:
                        try await installer.installGroupSnapshot(
                            request,
                            credential: credential,
                            packageLoader: packageLoader
                        )
                    case .subscriptionUpdate:
                        try await installer.applyGroupSubscriptionUpdate(
                            request,
                            credential: credential,
                            packageLoader: packageLoader
                        )
                    }
                    guard let self, activeAttemptID == attemptID else { return }
                    completedTargets.append(target)
                    completedSummaries[target] = GroupSnapshotInstallSummary(
                        installedCount: result.installedCount,
                        updatedCount: result.updatedCount,
                        removedCount: result.removedCount,
                        skippedCount: result.metadataOnlyItems.count,
                        alreadyInstalledCount: result.alreadyPresentNames.count
                    )
                }
                guard let self, activeAttemptID == attemptID, let last = completedTargets.last,
                      let summary = completedSummaries[last] else { return }
                phase = .success(summary)
            } catch is CancellationError {
                guard self?.activeAttemptID == attemptID else { return }
                self?.phase = .cancelled
            } catch {
                guard self?.activeAttemptID == attemptID else { return }
                self?.phase = .failure(Self.failure(for: error))
            }
        }
        activeTask = task
        return task
    }

    func cancelInstall() {
        guard phase == .installing else { return }
        phase = .cancelling
        activeTask?.cancel()
    }

    @discardableResult
    func retryInstall() -> Task<Void, Never>? {
        guard !isOperationActive else { return nil }
        switch phase {
        case .failure(let failure) where failure.canRetry:
            phase = .ready
        case .cancelled:
            phase = .ready
        default:
            return nil
        }
        return existingSubscription == nil ? startInstall() : startSubscriptionUpdate(replacingEdits: lastReplacingEdits)
    }

    private func finishAttempt(_ attemptID: UUID) {
        guard activeAttemptID == attemptID else { return }
        activeAttemptID = nil
        activeTask = nil
    }

    private static func presentationAvailability(
        for installability: GroupManifestInstallability
    ) -> GroupSnapshotInstallItem.Availability {
        switch installability {
        case .installable:
            .installable
        case .metadataOnly(let reason):
            .metadataOnly(reason: metadataOnlyMessage(for: reason))
        }
    }

    private static func metadataOnlyMessage(for reason: GroupManifestMetadataOnlyReason) -> String {
        switch reason {
        case .releaseUnavailable:
            "No published version is available."
        case .sourceUnavailable:
            "The skill source is unavailable."
        case .sourceMismatch:
            "The skill source no longer matches this set."
        case .incompleteRelease:
            "The published version is incomplete."
        case .invalidRelease:
            "The published version could not be verified."
        case .releaseSourceMismatch:
            "The published version does not match its source."
        case .syncedMissing:
            "The shared skill is no longer available."
        case .syncedLocalOnly:
            "This skill only exists on the owner's Mac."
        case .syncedAmbiguous:
            "This shared skill matches more than one source."
        case .syncedUnresolved:
            "This shared skill could not be matched to an installable source."
        }
    }

    private static func failure(for error: Error) -> GroupSnapshotInstallFailure {
        guard let loaderError = error as? GroupSkillPackageLoaderError else {
            return GroupSnapshotInstallFailure(
                kind: .installation,
                message: error.localizedDescription
            )
        }

        let message = loaderError.errorDescription ?? "The set could not be installed."
        let kind: GroupSnapshotInstallFailure.Kind = switch loaderError {
        case .reconnectRequired:
            .reconnectRequired
        case .contentReadRequired:
            .contentReadRequired
        case .rateLimited, .temporarilyUnavailable, .server:
            .temporarilyUnavailable
        case .metadataOnly, .catalogSkillUnavailable, .invalidCatalogRepository,
             .invalidPublicRepository, .repositoryUnavailable, .packageUnavailable,
             .responseTooLarge, .invalidResponse:
            .packageUnavailable
        }
        return GroupSnapshotInstallFailure(kind: kind, message: message)
    }
}
