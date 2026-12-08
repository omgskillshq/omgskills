import CryptoKit
import Foundation

enum GroupSubscriptionError: LocalizedError, Equatable, Sendable {
    case invalidRecord
    case recordTooLarge
    case filesystem(String)

    var errorDescription: String? {
        switch self {
        case .invalidRecord:
            "The saved set subscription is invalid."
        case .recordTooLarge:
            "The saved set subscription is too large."
        case .filesystem(let message):
            message.isEmpty ? "The set subscription could not be saved." : message
        }
    }
}

struct GroupSubscriptionRecord: Codable, Equatable, Sendable {
    static let supportedVersion = 1
    static let maximumBytes = 1 * 1024 * 1024

    let version: Int
    let groupId: String
    let groupRoute: String
    let groupName: String
    let groupRevision: Int
    let targetAgent: String
    let targetScope: String
    let targetRootIdentifier: String
    let items: [Item]

    struct Item: Codable, Equatable, Sendable {
        enum State: Codable, Equatable, Sendable {
            case installable(
                sourceId: String,
                releaseId: String,
                commitSha: String,
                treeSha: String,
                skillMdSha: String
            )
            case metadataOnly(reason: String)
            // This Set must never update or remove a skill it did not install.
            case alreadyInstalled
        }

        let id: String
        let name: String
        let position: Int
        let presentationDigest: String
        let state: State
    }

    static func make(
        manifest: GroupManifest,
        route: DeviceGroupManifestRoute,
        destination: ManagedGroupSnapshotDestination,
        skipping itemIDs: Set<String> = [],
        keeping kept: [Item] = []
    ) throws -> GroupSubscriptionRecord {
        // A kept skill (one the person changed or removed here) stays at the version this Mac has: its name, wording
        // and release stay as recorded, so the Set's newer version isn't put in. One the Set no longer has stays at
        // the end, still this Set's, so it isn't taken away either.
        let keptByID = Dictionary(uniqueKeysWithValues: kept.map { ($0.id, $0) })
        var items = manifest.items.map { item in
            if let previous = keptByID[item.id] {
                return Item(id: item.id, name: previous.name, position: item.position,
                            presentationDigest: previous.presentationDigest, state: previous.state)
            }
            return Item(
                id: item.id,
                name: item.name,
                position: item.position,
                presentationDigest: presentationDigest(for: item),
                state: itemIDs.contains(item.id) ? .alreadyInstalled : state(for: item.installability)
            )
        }
        let inManifest = Set(manifest.items.map(\.id))
        for previous in kept where !inManifest.contains(previous.id) {
            items.append(Item(id: previous.id, name: previous.name, position: items.count,
                              presentationDigest: previous.presentationDigest, state: previous.state))
        }
        // A kept skill's folder is the person's: no other entry may name it.
        if !kept.isEmpty {
            var folders = Set<String>()
            for item in items where !item.isMetadataOnly {
                guard folders.insert(GroupSubscriptionDiff.folderKey(item.name)).inserted else {
                    throw GroupSubscriptionError.invalidRecord
                }
            }
        }
        let record = GroupSubscriptionRecord(
            version: supportedVersion,
            groupId: manifest.group.id,
            groupRoute: "/u/\(route.handle)/sets/\(route.groupSlug)",
            groupName: manifest.group.name,
            groupRevision: manifest.group.revision,
            targetAgent: destination.agent.rawValue,
            targetScope: destination.scope.rawValue,
            targetRootIdentifier: destination.rootIdentifier,
            items: items
        )
        try record.validate()
        return record
    }

    func validate() throws {
        guard version == Self.supportedVersion,
              UUID(uuidString: groupId) != nil,
              groupRevision > 0,
              !groupName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              isValidGroupRoute(groupRoute),
              ManagedSkillTargetAgent(rawValue: targetAgent) != nil,
              targetScope == ManagedSkillTargetScope.userGlobal.rawValue,
              targetRootIdentifier.range(
                of: "^[a-z0-9][a-z0-9._-]{0,127}$",
                options: .regularExpression
              ) != nil,
              items.count <= GroupManifest.maximumItemCount
        else {
            throw GroupSubscriptionError.invalidRecord
        }

        var ids = Set<String>()
        for (expectedPosition, item) in items.enumerated() {
            guard !item.id.isEmpty,
                  ids.insert(item.id).inserted,
                  item.position == expectedPosition,
                  !item.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  isGitSha(item.presentationDigest)
            else {
                throw GroupSubscriptionError.invalidRecord
            }
            switch item.state {
            case .installable(
                let sourceId,
                let releaseId,
                let commitSha,
                let treeSha,
                let skillMdSha
            ):
                guard !sourceId.isEmpty,
                      !releaseId.isEmpty,
                      isGitSha(commitSha),
                      isGitSha(treeSha),
                      isGitSha(skillMdSha)
                else {
                    throw GroupSubscriptionError.invalidRecord
                }
            case .metadataOnly(let reason):
                guard GroupManifestMetadataOnlyReason(rawValue: reason) != nil else {
                    throw GroupSubscriptionError.invalidRecord
                }
            case .alreadyInstalled:
                break
            }
        }
    }

    private static func state(for installability: GroupManifestInstallability) -> Item.State {
        switch installability {
        case .installable(let source, let release):
            return .installable(
                sourceId: source.id,
                releaseId: release.id,
                commitSha: release.commitSha.lowercased(),
                treeSha: release.treeSha.lowercased(),
                skillMdSha: release.skillMdSha.lowercased()
            )
        case .metadataOnly(let reason):
            return .metadataOnly(reason: reason.rawValue)
        }
    }

    private static func presentationDigest(for item: GroupManifestItem) -> String {
        let values = [
            item.kind.rawValue,
            item.name,
            item.description ?? "",
            item.note ?? ""
        ]
        var data = Data()
        for value in values {
            var length = UInt64(value.utf8.count).bigEndian
            withUnsafeBytes(of: &length) { data.append(contentsOf: $0) }
            data.append(contentsOf: value.utf8)
        }
        return Insecure.SHA1.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func isGitSha(_ value: String) -> Bool {
        value.utf8.count == 40 && value.utf8.allSatisfy { byte in
            (48...57).contains(byte) || (97...102).contains(byte)
        }
    }

    private func isValidGroupRoute(_ value: String) -> Bool {
        let parts = value.split(separator: "/", omittingEmptySubsequences: true)
        guard parts.count == 4,
              parts[0] == "u",
              parts[2] == "sets",
              let route = try? DeviceGroupManifestRoute(
                  handle: String(parts[1]),
                  groupSlug: String(parts[3])
              )
        else {
            return false
        }
        return value == "/u/\(route.handle)/sets/\(route.groupSlug)"
    }
}

private extension GroupManifestSource {
    var id: String {
        switch self {
        case .catalog(let id, _, _),
             .publicGitHub(let id, _, _, _),
             .privateGitHub(let id):
            id
        }
    }
}

enum GroupSubscriptionStore {
    static func recordURL(groupId: String, targetRoot: URL) -> URL {
        targetRoot
            .appendingPathComponent(".omgskills/groups", isDirectory: true)
            .appendingPathComponent("\(stableKey(groupId)).json")
    }

    static func read(groupId: String, targetRoot: URL) throws -> GroupSubscriptionRecord? {
        let url = recordURL(groupId: groupId, targetRoot: targetRoot)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true,
              values.isSymbolicLink != true,
              (values.fileSize ?? Int.max) <= GroupSubscriptionRecord.maximumBytes
        else {
            throw GroupSubscriptionError.invalidRecord
        }
        let data = try Data(contentsOf: url)
        guard data.count <= GroupSubscriptionRecord.maximumBytes else {
            throw GroupSubscriptionError.recordTooLarge
        }
        do {
            let record = try JSONDecoder().decode(GroupSubscriptionRecord.self, from: data)
            try record.validate()
            return record
        } catch let error as GroupSubscriptionError {
            throw error
        } catch {
            throw GroupSubscriptionError.invalidRecord
        }
    }

    static func encode(_ record: GroupSubscriptionRecord) throws -> Data {
        try record.validate()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(record)
        guard data.count <= GroupSubscriptionRecord.maximumBytes else {
            throw GroupSubscriptionError.recordTooLarge
        }
        return data
    }

    static func write(_ data: Data, to url: URL) throws {
        guard data.count <= GroupSubscriptionRecord.maximumBytes else {
            throw GroupSubscriptionError.recordTooLarge
        }
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try data.write(to: url, options: .atomic)
        } catch {
            throw GroupSubscriptionError.filesystem(error.localizedDescription)
        }
    }

    private static func stableKey(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }
}

enum GroupSubscriptionLocalState: Equatable, Sendable {
    case clean
    case modified
    case missing
    /// The person put a folder of their own where the Set's skill was.
    case replaced
    /// Another install (another Set, or a library install) now owns this folder, as its install record shows.
    case managedElsewhere
    case unreadable
}

enum GroupSubscriptionChangeKind: String, Equatable, Sendable {
    case added
    case updated
    case removed
    case reordered
    case unchanged
}

enum GroupSubscriptionPackageAction: String, Equatable, Sendable {
    case install
    case update
    case remove
    case rename
    case none
}

struct GroupSubscriptionChange: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let kind: GroupSubscriptionChangeKind
    let wasReordered: Bool
    let isMetadataOnly: Bool
    let localState: GroupSubscriptionLocalState?
    let packageAction: GroupSubscriptionPackageAction
    /// The person's own folder here already holds the Set's new version: nothing is installed, the record catches up.
    let isAlreadyCurrentHere: Bool

    init(
        id: String,
        name: String,
        kind: GroupSubscriptionChangeKind,
        wasReordered: Bool,
        isMetadataOnly: Bool,
        localState: GroupSubscriptionLocalState?,
        packageAction: GroupSubscriptionPackageAction = .none,
        isAlreadyCurrentHere: Bool = false
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.wasReordered = wasReordered
        self.isMetadataOnly = isMetadataOnly
        self.localState = localState
        self.packageAction = packageAction
        self.isAlreadyCurrentHere = isAlreadyCurrentHere
    }

    /// An edit here the person may trade for the Set's version: their copy goes to the Trash, and the Set's files
    /// go in a new release's own folder. A rename keeps the same release folder (the edited one), so it can't.
    var isReplaceableEdit: Bool {
        localState == .modified && (packageAction == .update || packageAction == .remove)
    }

    /// Applying this change puts back a skill the person deleted here.
    var restoresRemovedSkill: Bool {
        localState == .missing && (packageAction == .update || packageAction == .rename)
    }

    /// Left as the person has it by an update that keeps edits: a skill they changed here (edited in place, or
    /// replaced with a folder of their own) or that another install now owns, that the Set updates or takes out, or
    /// one they removed here that the Set updates. Never a rename: the folder name moves, so the Set's version and
    /// the copy here can't both keep it.
    var isKeptByUpdate: Bool {
        ((isChangedHere || localState == .managedElsewhere) && (packageAction == .update || packageAction == .remove))
            || (localState == .missing && packageAction == .update)
    }

    /// The person changed this skill here: edited the Set's files, or put their own folder in its place.
    var isChangedHere: Bool {
        localState == .modified || localState == .replaced
    }

    var hasBlockingLocalConflict: Bool {
        guard packageAction == .update || packageAction == .remove || packageAction == .rename
        else { return false }
        switch localState {
        case .modified, .replaced, .managedElsewhere, .unreadable:
            return true
        case .clean, .missing, .none:
            return false
        }
    }
}

struct GroupSubscriptionDiff: Equatable, Sendable {
    let groupId: String
    let installedRevision: Int
    let currentRevision: Int
    let changes: [GroupSubscriptionChange]

    var hasUpstreamChanges: Bool {
        changes.contains { $0.kind != .unchanged }
    }

    var hasLocalChanges: Bool {
        changes.contains { change in
            guard let state = change.localState else { return false }
            return state != .clean
        }
    }

    var hasBlockingLocalConflicts: Bool {
        changes.contains(where: \.hasBlockingLocalConflict)
    }

    /// What an update that keeps edits leaves as the person has it.
    var keptChanges: [GroupSubscriptionChange] {
        changes.filter(\.isKeptByUpdate)
    }

    /// An update can keep the person's edits: every conflict is one it keeps, nothing else in the update takes a kept
    /// skill's folder name (that would replace the person's copy), and the record still fits.
    var canKeepEdits: Bool {
        guard changes.filter({ $0.hasBlockingLocalConflict || $0.restoresRemovedSkill }).allSatisfy(\.isKeptByUpdate)
        else { return false }
        let kept = keptChanges
        let keptFolders = Set(kept.map { Self.folderKey($0.name) })
        let takesKeptFolder = changes.contains { change in
            !change.isKeptByUpdate && (change.packageAction == .install || change.packageAction == .rename)
                && keptFolders.contains(Self.folderKey(change.name))
        }
        let recordCount = changes.filter { $0.kind != .removed }.count + kept.filter { $0.kind == .removed }.count
        return !takesKeptFolder && recordCount <= GroupManifest.maximumItemCount
    }

    /// Folder names as the installer compares them (case and Unicode form don't make a different folder).
    static func folderKey(_ name: String) -> String {
        name.precomposedStringWithCanonicalMapping.lowercased(with: Locale(identifier: "en_US_POSIX"))
    }
}

enum GroupSubscriptionDiffer {
    /// `alreadyCurrent`: skills whose folder here is the person's own and already holds exactly the files of the
    /// Set's new version. Nothing is installed for them and nothing is kept back: only the record catches up.
    static func compare(
        baseline: GroupSubscriptionRecord,
        current: GroupSubscriptionRecord,
        localStates: [String: GroupSubscriptionLocalState],
        alreadyCurrent: Set<String> = []
    ) throws -> GroupSubscriptionDiff {
        try baseline.validate()
        try current.validate()
        guard baseline.groupId == current.groupId,
              baseline.targetAgent == current.targetAgent,
              baseline.targetScope == current.targetScope,
              baseline.targetRootIdentifier == current.targetRootIdentifier
        else {
            throw GroupSubscriptionError.invalidRecord
        }

        let baselineByID = Dictionary(uniqueKeysWithValues: baseline.items.map { ($0.id, $0) })
        let currentByID = Dictionary(uniqueKeysWithValues: current.items.map { ($0.id, $0) })
        var changes = current.items.map { item -> GroupSubscriptionChange in
            guard let previous = baselineByID[item.id] else {
                return GroupSubscriptionChange(
                    id: item.id,
                    name: item.name,
                    kind: .added,
                    wasReordered: false,
                    isMetadataOnly: item.isMetadataOnly,
                    localState: nil,
                    packageAction: item.isMetadataOnly || item.isAlreadyInstalled ? .none : .install
                )
            }
            let reordered = previous.position != item.position
            let updated = previous.presentationDigest != item.presentationDigest
                || previous.state != item.state
            return GroupSubscriptionChange(
                id: item.id,
                name: item.name,
                kind: updated ? .updated : (reordered ? .reordered : .unchanged),
                wasReordered: reordered,
                isMetadataOnly: item.isMetadataOnly,
                localState: localStates[item.id],
                packageAction: alreadyCurrent.contains(item.id) ? .none : packageAction(previous: previous, current: item),
                isAlreadyCurrentHere: alreadyCurrent.contains(item.id)
            )
        }
        changes.append(contentsOf: baseline.items.compactMap { item in
            guard currentByID[item.id] == nil else { return nil }
            return GroupSubscriptionChange(
                id: item.id,
                name: item.name,
                kind: .removed,
                wasReordered: false,
                isMetadataOnly: item.isMetadataOnly,
                localState: localStates[item.id],
                packageAction: item.isMetadataOnly || item.isAlreadyInstalled ? .none : .remove
            )
        })
        return GroupSubscriptionDiff(
            groupId: baseline.groupId,
            installedRevision: baseline.groupRevision,
            currentRevision: current.groupRevision,
            changes: changes
        )
    }

    private static func packageAction(
        previous: GroupSubscriptionRecord.Item,
        current: GroupSubscriptionRecord.Item
    ) -> GroupSubscriptionPackageAction {
        switch (previous.state, current.state) {
        case (.alreadyInstalled, _), (_, .alreadyInstalled):
            return .none
        case (.metadataOnly, .metadataOnly):
            return .none
        case (.metadataOnly, .installable):
            return .install
        case (.installable, .metadataOnly):
            return .remove
        case (.installable, .installable):
            if previous.name != current.name { return .rename }
            return previous.state == current.state ? .none : .update
        }
    }
}

extension GroupSubscriptionRecord.Item {
    var isAlreadyInstalled: Bool {
        if case .alreadyInstalled = state { return true }
        return false
    }

    var isMetadataOnly: Bool {
        if case .metadataOnly = state { return true }
        return false
    }
}
