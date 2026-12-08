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
            // Only a regular file of a sane size is read: never a link, a pipe or something huge.
            guard let values = try? groupFile.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
                  values.isRegularFile == true, values.isSymbolicLink != true,
                  (values.fileSize ?? Int.max) <= GroupSubscriptionRecord.maximumBytes,
                  let data = try? Data(contentsOf: groupFile), data.count <= GroupSubscriptionRecord.maximumBytes,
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
        /// Applied on its own: how many skills were added, changed or removed, and the ones kept as the person has
        /// them (changed or removed here), which the Set's new version didn't replace.
        case updated(count: Int, kept: KeptSkills)
        /// Waiting for the person: their edits here can't be kept by this update (a renamed skill, or the Set gives
        /// its folder to another skill), so it waits in the Set's window.
        case waitingForEdits(names: [String])
        /// Waiting for the person: the new version of these skills has something worth a look in its scan.
        case waitingForScan(names: [String])
        /// Waiting for the person: these skills here couldn't be read, so nothing updates until they're looked at in
        /// the Set's window.
        case waitingForUnreadable(names: [String])
    }

    let setName: String
    let target: GroupSnapshotInstallTarget
    let route: DeviceGroupManifestRoute
    let groupId: String
    /// The Set's version this note is about: a newer one is news again, even after this note was closed.
    let revision: Int
    let kind: Kind

    var id: String { "\(target.rawValue):\(groupId)" }
}

/// Skills a background update left as the person has them: changed here (their version stays) or removed here
/// (they stay removed), or now owned by another install (left as is). The Set's window still offers the Set's version.
struct KeptSkills: Equatable, Sendable {
    var changed: [String] = []
    var removed: [String] = []
    var managedElsewhere: [String] = []
    var isEmpty: Bool { changed.isEmpty && removed.isEmpty && managedElsewhere.isEmpty }
    var names: [String] { changed + removed + managedElsewhere }
}

/// What to do with one followed Set's new version, decided before anything changes.
enum SetUpdateDecision: Equatable, Sendable {
    case upToDate
    /// Update on its own, leaving the kept skills as the person has them.
    case apply(kept: KeptSkills)
    /// The only news is for skills the person changed or removed here: nothing to update, only to say so.
    case keepOnly(KeptSkills)
    /// Edits this update can't keep: it waits for the person, as before.
    case waitForEdits([String])
    case waitForScan([String])
    /// A new private version our scan hasn't finished with yet: try again next time, say nothing now.
    case notYet
    /// Skills here that can't be read: the Set's window explains; nothing to do in the background.
    case blocked([String])

    static func decide(_ diff: GroupSubscriptionDiff, manifest: GroupManifest) -> SetUpdateDecision {
        guard diff.hasUpstreamChanges else { return .upToDate }
        let conflicts = diff.changes.filter(\.hasBlockingLocalConflict)
        let unreadable = conflicts.filter { $0.localState == .unreadable }
        if !unreadable.isEmpty { return .blocked(unreadable.map(\.name)) }
        // Changed skills (edited, or replaced with the person's own folder) and ones another install now owns aren't
        // replaced, and a skill the person deleted here isn't put back: they stay as they are (no question), and the
        // rest of the Set updates.
        let removedHere = diff.changes.filter(\.restoresRemovedSkill)
        guard diff.canKeepEdits else { return .waitForEdits((conflicts + removedHere).map(\.name)) }
        let keptChanges = diff.keptChanges
        let kept = KeptSkills(changed: keptChanges.filter(\.isChangedHere).map(\.name),
                              removed: keptChanges.filter { $0.localState == .missing }.map(\.name),
                              managedElsewhere: keptChanges.filter { $0.localState == .managedElsewhere }.map(\.name))
        let keptIDs = Set(keptChanges.map(\.id))
        let rest = diff.changes.filter { $0.kind != .unchanged && !keptIDs.contains($0.id) }
        if rest.isEmpty { return .keepOnly(kept) }
        let incoming = Set(rest.filter { [.install, .update, .rename].contains($0.packageAction) }.map(\.id))
        let verdicts = manifest.items.filter { incoming.contains($0.id) }
            .compactMap { item in item.scan.map { (item.name, GroupItemScanVerdict($0)) } }
        // A skill whose new files the scan flagged waits for the person to look, as on first install.
        let flagged = verdicts.filter { $0.1.isWorthALook }.map(\.0)
        if !flagged.isEmpty { return .waitForScan(flagged) }
        // Never installed unseen by the scan: a private version not scanned yet, or partly, waits for the next run.
        // (Public library items carry no scan here; they were installable from the library already.)
        if verdicts.contains(where: { $0.1 == .notScanned || $0.1 == .unfinished }) { return .notYet }
        // Only a new order or wording: the record catches up, nothing on disk changes.
        return .apply(kept: kept)
    }
}

/// Keeps followed Sets up to date in the background: an update applies on its own with a note, leaving skills the
/// person changed or removed here as they have them; one that brings something the scan flagged waits for them in
/// the Set's window.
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
    /// A check asked for while blocked: runs as soon as the block lifts (the Set window closes, say).
    @ObservationIgnored private var waitingForUnblock: Task<Void, Never>?
    @ObservationIgnored private let pause: @Sendable () async throws -> Void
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
         now: @escaping () -> Date = Date.init, interval: TimeInterval = SetBackgroundUpdates.defaultInterval,
         pause: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(15)) }) {
        self.pause = pause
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

    private func runWhenUnblocked() {
        guard waitingForUnblock == nil else { return }
        waitingForUnblock = Task { @MainActor [weak self] in
            // Up to an hour; after that the regular schedule takes over.
            for _ in 0..<240 {
                guard let self else { return }
                do { try await pause() } catch { break }
                if !isBlocked() {
                    waitingForUnblock = nil
                    requestRun(force: true)
                    return
                }
            }
            self?.waitingForUnblock = nil
        }
    }

    func dismiss(_ note: SetUpdateNote) {
        dismissed.insert(Self.key(note))
        // Closing "updated, and kept your version" also closes what later checks of that version say about the kept
        // skills alone; a later real update of that version is still news.
        if case .updated(let count, let kept) = note.kind, count > 0, !kept.isEmpty {
            dismissed.insert(Self.key(SetUpdateNote(setName: note.setName, target: note.target, route: note.route,
                                                    groupId: note.groupId, revision: note.revision,
                                                    kind: .updated(count: 0, kept: kept))))
        }
        notes.removeAll { $0.id == note.id }
    }

    /// What a closed note was about: the Set's version, and whether it updated skills or only kept the person's.
    private static func key(_ note: SetUpdateNote) -> String {
        if case .updated(let count, _) = note.kind { return "\(note.id):\(note.revision):\(count > 0 ? "updated" : "kept")" }
        return "\(note.id):\(note.revision):\(note.kind)"
    }

    private func run() async {
        // Blocked (the Set window is open, an app update is installing): leave everything as it is, and check
        // once the block lifts, so a note about an update applied in the window doesn't linger.
        guard !isBlocked() else {
            runWhenUnblocked()
            return
        }
        let followed = GroupSubscriptionStore.followedSets(destination: destination)
        guard !followed.isEmpty, let credential = credential() else {
            lastRun = now()
            notes = []
            return
        }
        var next: [SetUpdateNote] = []
        /// Sets found up to date this run: what an earlier note said about kept skills no longer holds there.
        var settled = Set<String>()
        var changed = false
        /// Updates applied so far this run.
        var applied = 0
        var pending = followed
        var lookedAgain = false
        /// What a Set's first look installed, when it gets a second one: still news after it.
        var installedBefore: [String: Int] = [:]
        while !pending.isEmpty {
            /// Sets that kept copies of the person's, with how many updates had been applied by then.
            var keptSome: [(set: FollowedSet, applied: Int)] = []
            for set in pending {
                if Task.isCancelled || isBlocked() {
                    // Stopped partway: what changed still gets reported; the notes wait for a whole pass.
                    if changed { onChanged() }
                    return
                }
                do {
                    let manifest = try await manifests.fetchManifest(route: set.route, credential: credential)
                    guard manifest.group.id == set.record.groupId else { continue }
                    let id = "\(set.target.rawValue):\(set.record.groupId)"
                    let destination = destination(set.target)
                    guard let diff = try await installer.detectGroupSubscription(
                        manifest: manifest, route: set.route, destination: destination) else { continue }
                    var note: SetUpdateNote.Kind?
                    switch SetUpdateDecision.decide(diff, manifest: manifest) {
                    case .upToDate:
                        settled.insert(id)
                        note = nil
                    case .notYet:
                        note = nil
                    case .blocked(let names):
                        note = .waitingForUnreadable(names: names)
                    case .keepOnly(let kept):
                        note = .updated(count: 0, kept: kept)
                        keptSome.append((set, applied))
                    case .waitForEdits(let names):
                        note = .waitingForEdits(names: names)
                    case .waitForScan(let names):
                        note = .waitingForScan(names: names)
                    case .apply(let kept):
                        let activity = coordinator.beginActivity(.skillInstall)
                        defer { activity.finish() }
                        let result = try await installer.applyGroupSubscriptionUpdate(
                            ManagedGroupSnapshotInstallRequest(manifest: manifest, route: set.route,
                                                               destination: destination, mode: .subscribed,
                                                               keepingEdits: true),
                            credential: credential, packageLoader: packageLoader)
                        let count = result.installedCount + result.updatedCount + result.removedCount
                        if count > 0 { changed = true; applied += 1 }
                        note = count > 0 || !kept.isEmpty ? .updated(count: count, kept: kept) : nil
                        // Only the record caught up and nothing is kept back: an earlier "kept your version" is over.
                        if note == nil { settled.insert(id) }
                        if !kept.isEmpty, !lookedAgain {
                            keptSome.append((set, applied))
                            installedBefore[id] = count
                        }
                    }
                    // A second look replaces what the first one said, except what the first one installed.
                    if lookedAgain, let before = installedBefore[id], before > 0 {
                        switch note {
                        case nil: note = .updated(count: before, kept: KeptSkills())
                        case .updated(let count, let kept): note = .updated(count: before + count, kept: kept)
                        default: break
                        }
                    }
                    let said = note.map {
                        SetUpdateNote(setName: manifest.group.name, target: set.target, route: set.route,
                                      groupId: set.record.groupId, revision: manifest.group.revision, kind: $0)
                    }
                    if let index = next.firstIndex(where: { $0.id == id }) {
                        if let said { next[index] = said } else { next.remove(at: index) }
                    } else if let said {
                        next.append(said)
                    }
                } catch {
                    // Offline, signed out, or a Set that's gone or renamed: try again next time, say nothing now.
                    continue
                }
            }
            // A kept copy can be a link to another agent's install of the same skill, which an update later in this
            // run brought to the Set's version: look at those once more, so the note isn't shown for nothing.
            let again = lookedAgain ? [] : keptSome.filter { $0.applied < applied }.map(\.set)
            lookedAgain = true
            pending = again
        }
        // An earlier "updated" note stays until closed; anything waiting reflects this run only. A later check of the
        // same Set version that only finds the kept skills again leaves the earlier note as it is.
        let earlier = notes.filter { note in
            guard case .updated(_, let kept) = note.kind else { return false }
            // The person took the Set's version since: "we kept your version" isn't true any more.
            if !kept.isEmpty, settled.contains(note.id) { return false }
            guard let fresh = next.first(where: { $0.id == note.id }) else { return true }
            if fresh.revision == note.revision, case .updated(0, _) = fresh.kind { return true }
            return false
        }
        let fresh = next.filter { note in !earlier.contains { $0.id == note.id } }
        notes = (earlier + fresh).filter { !dismissed.contains(Self.key($0)) }
        lastRun = now()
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
        case .updated(let count, _): count > 0 ? "checkmark.circle" : "pencil.circle"
        case .waitingForEdits: "pencil.circle"
        case .waitingForScan: "exclamationmark.shield"
        case .waitingForUnreadable: "exclamationmark.triangle"
        }
    }

    static func text(_ note: SetUpdateNote) -> String {
        let place = note.target.title
        switch note.kind {
        case .updated(let count, let kept):
            let updated = count > 0
                ? "\(note.setName) updated \(count) \(count == 1 ? "skill" : "skills") in \(place)."
                : "\(note.setName) has a new version of \(SetInstallList.text(kept.names))."
            return ([updated] + keptText(kept)).joined(separator: " ")
        case .waitingForEdits(let names):
            return "\(note.setName) has an update. You changed or removed \(SetInstallList.text(names)) in \(place), so it waits for you."
        case .waitingForScan(let names):
            return "\(note.setName) has an update. The new \(SetInstallList.text(names)) is worth a look first."
        case .waitingForUnreadable(let names):
            return "\(note.setName) has an update. \(SetInstallList.text(names)) in \(place) couldn't be read, so it waits for you."
        }
    }

    /// "You changed a here, so we kept your version." / "You removed b here, so it stays removed."
    static func keptText(_ kept: KeptSkills) -> [String] {
        var lines: [String] = []
        if !kept.changed.isEmpty {
            lines.append("You changed \(SetInstallList.text(kept.changed)) here, so we kept your version.")
        }
        if !kept.removed.isEmpty {
            lines.append("You removed \(SetInstallList.text(kept.removed)) here, so \(kept.removed.count == 1 ? "it stays" : "they stay") removed.")
        }
        if !kept.managedElsewhere.isEmpty {
            let one = kept.managedElsewhere.count == 1
            lines.append("\(SetInstallList.text(kept.managedElsewhere)) here \(one ? "is" : "are") managed by something else, "
                         + "so \(one ? "it was" : "they were") left as \(one ? "is" : "they are").")
        }
        return lines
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
