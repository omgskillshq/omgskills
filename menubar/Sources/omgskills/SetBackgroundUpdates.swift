import Foundation
import Observation

/// One Set this Mac follows ("Keep updated"), in one agent's skills folder.
struct FollowedSet: Equatable, Sendable {
    let record: GroupSubscriptionRecord
    let target: GroupSnapshotInstallTarget
    let route: DeviceGroupManifestRoute
}

extension GroupSubscriptionStore {
    /// Every Set followed in this skills folder. A record that can't be read is left out, never guessed at.
    static func records(targetRoot: URL) -> [GroupSubscriptionRecord] {
        let folder = targetRoot.appendingPathComponent(".omgskills/groups", isDirectory: true)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return [] }
        return names.sorted().compactMap { name in
            guard name.hasSuffix(".json") else { return nil }
            let groupFile = folder.appendingPathComponent(name)
            guard let data = try? Data(contentsOf: groupFile), data.count <= GroupSubscriptionRecord.maximumBytes,
                  let record = try? JSONDecoder().decode(GroupSubscriptionRecord.self, from: data),
                  (try? record.validate()) != nil,
                  // The file name must be the record's own: read it back the normal way.
                  (try? read(groupId: record.groupId, targetRoot: targetRoot)) == record
            else { return nil }
            return record
        }
    }

    /// The Sets this Mac follows, across every agent's skills folder.
    static func followedSets(destination: (GroupSnapshotInstallTarget) -> ManagedGroupSnapshotDestination) -> [FollowedSet] {
        GroupSnapshotInstallTarget.allCases.flatMap { target in
            records(targetRoot: destination(target).rootURL).compactMap { record in
                guard let route = DeviceGroupManifestRoute(recordRoute: record.groupRoute) else { return nil }
                return FollowedSet(record: record, target: target, route: route)
            }
        }
    }
}

extension DeviceGroupManifestRoute {
    /// The route a subscription saved: "/u/<handle>/sets/<slug>".
    init?(recordRoute: String) {
        let parts = recordRoute.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 5, parts[0].isEmpty, parts[1] == "u", parts[3] == "sets",
              let route = try? DeviceGroupManifestRoute(handle: String(parts[2]), groupSlug: String(parts[4]))
        else { return nil }
        self = route
    }
}

/// What happened to one followed Set in the background, for the panel.
struct SetUpdateNote: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        /// Applied on its own: how many skills were added, changed or removed.
        case updated(count: Int)
        /// Waiting for the person: skills they edited here would be replaced.
        case waitingForEdits(names: [String])
        /// Waiting for the person: the new version of these skills has something worth a look in its scan.
        case waitingForScan(names: [String])
    }

    let setName: String
    let target: GroupSnapshotInstallTarget
    let route: DeviceGroupManifestRoute
    let groupId: String
    let kind: Kind

    var id: String { "\(target.rawValue):\(groupId)" }
}

/// What to do with one followed Set's new version, decided before anything changes.
enum SetUpdateDecision: Equatable, Sendable {
    case upToDate
    case apply
    case waitForEdits([String])
    case waitForScan([String])
    /// Something here the Set doesn't own, or can't read: the Set's window explains; nothing to do in the background.
    case blocked

    static func decide(_ diff: GroupSubscriptionDiff, manifest: GroupManifest) -> SetUpdateDecision {
        guard diff.hasUpstreamChanges else { return .upToDate }
        let conflicts = diff.changes.filter(\.hasBlockingLocalConflict)
        if !conflicts.isEmpty {
            return conflicts.allSatisfy { $0.localState == .modified } ? .waitForEdits(conflicts.map(\.name)) : .blocked
        }
        // A skill whose new files the scan flagged waits for the person to look, as on first install.
        let incoming = Set(diff.changes.filter { [.install, .update, .rename].contains($0.packageAction) }.map(\.id))
        let flagged = manifest.items.filter { item in
            incoming.contains(item.id) && item.scan.map(GroupItemScanVerdict.init)?.isWorthALook == true
        }
        if !flagged.isEmpty { return .waitForScan(flagged.map(\.name)) }
        // Only a new order or wording: the record catches up, nothing on disk changes.
        return .apply
    }
}

/// Keeps followed Sets up to date in the background: a clean update applies on its own with a note; one that would
/// replace the person's edits, or brings something the scan flagged, waits for them in the Set's window.
@MainActor
@Observable
final class SetBackgroundUpdates {
    private(set) var notes: [SetUpdateNote] = []

    typealias Credential = @MainActor () -> StoredDeviceCredential?

    @ObservationIgnored private let credential: Credential
    @ObservationIgnored private let manifests: any DeviceGroupManifestServing
    @ObservationIgnored private let installer: any GroupSnapshotInstalling
    @ObservationIgnored private let packageLoader: any GroupSkillPackageLoading
    @ObservationIgnored private let coordinator: UpdateInstallCoordinator
    /// Each agent's skills folder (the user's own; tests use a folder of their own).
    @ObservationIgnored private let destination: @MainActor (GroupSnapshotInstallTarget) -> ManagedGroupSnapshotDestination
    @ObservationIgnored private let isBlocked: @MainActor () -> Bool
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let interval: TimeInterval
    @ObservationIgnored private var lastRun: Date?
    @ObservationIgnored private var task: Task<Void, Never>?
    /// Notes the person closed, by note and what it said, so the same news isn't shown again.
    @ObservationIgnored private var dismissed: Set<String> = []
    /// Fires after a Set changed this Mac's skills, so sync reports it.
    @ObservationIgnored var onChanged: @MainActor () -> Void = {}

    /// How often the Sets are checked at most; the inventory schedule asks more often.
    nonisolated static let defaultInterval: TimeInterval = 30 * 60

    init(credential: @escaping Credential, manifests: any DeviceGroupManifestServing,
         installer: any GroupSnapshotInstalling, packageLoader: any GroupSkillPackageLoading,
         coordinator: UpdateInstallCoordinator, home: URL,
         destination: (@MainActor (GroupSnapshotInstallTarget) -> ManagedGroupSnapshotDestination)? = nil,
         isBlocked: @escaping @MainActor () -> Bool,
         now: @escaping () -> Date = Date.init, interval: TimeInterval = SetBackgroundUpdates.defaultInterval) {
        self.credential = credential
        self.manifests = manifests
        self.installer = installer
        self.packageLoader = packageLoader
        self.coordinator = coordinator
        let home = home.standardizedFileURL
        self.destination = destination ?? { $0.destination(homeDirectory: home) }
        self.isBlocked = isBlocked
        self.now = now
        self.interval = interval
    }

    /// Checks the followed Sets unless a check ran recently (`force` checks now). Overlapping asks share one run.
    @discardableResult
    func requestRun(force: Bool = false) -> Task<Void, Never>? {
        if let task { return task }
        if !force, let lastRun, now().timeIntervalSince(lastRun) < interval { return nil }
        let run = Task { @MainActor [weak self] in
            await self?.run()
            self?.task = nil
        }
        task = run
        return run
    }

    func dismiss(_ note: SetUpdateNote) {
        dismissed.insert(Self.key(note))
        notes.removeAll { $0.id == note.id }
    }

    private static func key(_ note: SetUpdateNote) -> String { "\(note.id):\(note.kind)" }

    private func run() async {
        lastRun = now()
        let followed = GroupSubscriptionStore.followedSets(destination: destination)
        guard !followed.isEmpty, !isBlocked(), let credential = credential() else {
            notes = []
            return
        }
        var next: [SetUpdateNote] = []
        var changed = false
        for set in followed {
            if Task.isCancelled || isBlocked() { break }
            do {
                let manifest = try await manifests.fetchManifest(route: set.route, credential: credential)
                guard manifest.group.id == set.record.groupId else { continue }
                let destination = destination(set.target)
                guard let diff = try await installer.detectGroupSubscription(
                    manifest: manifest, route: set.route, destination: destination) else { continue }
                let note: SetUpdateNote.Kind?
                switch SetUpdateDecision.decide(diff, manifest: manifest) {
                case .upToDate, .blocked:
                    note = nil
                case .waitForEdits(let names):
                    note = .waitingForEdits(names: names)
                case .waitForScan(let names):
                    note = .waitingForScan(names: names)
                case .apply:
                    let activity = coordinator.beginActivity(.skillInstall)
                    defer { activity.finish() }
                    let result = try await installer.applyGroupSubscriptionUpdate(
                        ManagedGroupSnapshotInstallRequest(manifest: manifest, route: set.route,
                                                           destination: destination, mode: .subscribed),
                        credential: credential, packageLoader: packageLoader)
                    let count = result.installedCount + result.updatedCount + result.removedCount
                    if count > 0 { changed = true }
                    note = count > 0 ? .updated(count: count) : nil
                }
                if let note {
                    next.append(SetUpdateNote(setName: manifest.group.name, target: set.target, route: set.route,
                                              groupId: set.record.groupId, kind: note))
                }
            } catch {
                // Offline, signed out, or a Set that's gone or renamed: try again next time, say nothing now.
                continue
            }
        }
        // An earlier "updated" note stays until closed; anything waiting reflects this run only.
        let kept = notes.filter { note in
            if case .updated = note.kind { return !next.contains { $0.id == note.id } }
            return false
        }
        notes = (kept + next).filter { !dismissed.contains(Self.key($0)) }
        if changed { onChanged() }
    }
}

#if canImport(SwiftUI)
import SwiftUI

/// The panel's lines for followed Sets: what updated on its own, and what waits for the person.
struct SetUpdateNotesView: View {
    let updates: SetBackgroundUpdates
    let open: (SetUpdateNote) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(updates.notes) { note in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: Self.symbol(note.kind)).foregroundStyle(Self.isWaiting(note.kind) ? .orange : .secondary)
                    Text(Self.text(note)).font(.callout).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if Self.isWaiting(note.kind) {
                        Button("Open") { open(note) }.controlSize(.small)
                    } else {
                        Button { updates.dismiss(note) } label: { Image(systemName: "xmark") }
                            .buttonStyle(.plain).foregroundStyle(.secondary).help("Close")
                    }
                }
            }
        }
    }

    static func isWaiting(_ kind: SetUpdateNote.Kind) -> Bool {
        if case .updated = kind { return false }
        return true
    }

    static func symbol(_ kind: SetUpdateNote.Kind) -> String {
        switch kind {
        case .updated: "checkmark.circle"
        case .waitingForEdits: "pencil.circle"
        case .waitingForScan: "exclamationmark.shield"
        }
    }

    static func text(_ note: SetUpdateNote) -> String {
        let place = note.target.title
        switch note.kind {
        case .updated(let count):
            return "\(note.setName) updated \(count) \(count == 1 ? "skill" : "skills") in \(place)."
        case .waitingForEdits(let names):
            return "\(note.setName) has an update. You changed \(SetInstallList.text(names)) in \(place), so it waits for you."
        case .waitingForScan(let names):
            return "\(note.setName) has an update. The new \(SetInstallList.text(names)) is worth a look first."
        }
    }
}
#endif

/// "a", "a and b", "a, b and c", "a, b and 2 more".
enum SetInstallList {
    static func text(_ names: [String]) -> String {
        switch names.count {
        case 0: return ""
        case 1: return names[0]
        case 2: return "\(names[0]) and \(names[1])"
        case 3: return "\(names[0]), \(names[1]) and \(names[2])"
        default: return "\(names[0]), \(names[1]) and \(names.count - 2) more"
        }
    }
}
