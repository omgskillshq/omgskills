#if DEBUG || OMGSKILLS_CATALOG_CANDIDATE
import SwiftUI

/// Resolves catalog Set items one record at a time, so the companion never downloads the full catalog.
struct CatalogRecordRepositoryResolver: CatalogSkillRepositoryResolving {
    let records: CatalogInstallRecordClient

    func repositorySlug(for catalogSkillID: String) async throws -> String {
        let record: CatalogInstallRecord?
        do {
            record = try await records.fetch(id: catalogSkillID)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw GroupSkillPackageLoaderError.temporarilyUnavailable(retryAfter: nil)
        }
        guard let record else { throw GroupSkillPackageLoaderError.catalogSkillUnavailable(catalogSkillID) }
        guard let repository = CatalogSkillPackageIndex.githubRepository(from: record.githubURL),
              CatalogSkillID.repositorySlug(from: catalogSkillID)?.caseInsensitiveCompare(repository) == .orderedSame
        else { throw GroupSkillPackageLoaderError.invalidCatalogRepository(catalogSkillID) }
        return repository
    }
}

/// Opens `omgskills://group` links in the companion panel, behind the build and remote Skill Groups gates.
@MainActor
@Observable
final class CompanionSetInstallController {
    let flow: GroupInstallFlowModel
    private(set) var install: GroupSnapshotInstallModel?
    var onInstalled: () -> Void = {}

    @ObservationIgnored private let availability: SkillGroupsFeatureAvailability
    @ObservationIgnored private let installer: any GroupSnapshotInstalling
    @ObservationIgnored private let packageLoader: any GroupSkillPackageLoading
    @ObservationIgnored private let coordinator: UpdateInstallCoordinator
    @ObservationIgnored private let home: URL
    @ObservationIgnored private let requestIsBlocked: @MainActor () -> Bool
    @ObservationIgnored private var pendingRoute: DeviceGroupManifestRoute?

    init(flow: GroupInstallFlowModel, availability: SkillGroupsFeatureAvailability,
         installer: any GroupSnapshotInstalling, packageLoader: any GroupSkillPackageLoading,
         coordinator: UpdateInstallCoordinator, home: URL,
         requestIsBlocked: @escaping @MainActor () -> Bool) {
        self.flow = flow
        self.availability = availability
        self.installer = installer
        self.packageLoader = packageLoader
        self.coordinator = coordinator
        self.home = home
        self.requestIsBlocked = requestIsBlocked
    }

    var isActive: Bool { flow.isPresented }
    /// Sets are turned on for this account (the server's switch), so background Set updates may run.
    var groupsEnabled: Bool { availability.isEnabled }
    var canClose: Bool { install?.canDismiss ?? true }
    var requestsBlocked: Bool { requestIsBlocked() }

    /// Returns true for any Set link, so it never reaches the single-skill installer.
    func receive(_ url: URL) -> Bool {
        guard let route = GroupInstallDeepLink.route(from: url) else { return false }
        guard !requestsBlocked else { return true }
        switch availability.deepLinkDisposition {
        case .handle: open(route)
        case .queueUntilResolved: pendingRoute = route
        case .discard: break
        }
        return true
    }

    func refreshAvailability() async {
        let enabled = await availability.refresh()
        if enabled, let route = pendingRoute {
            pendingRoute = nil
            open(route)
        } else if !enabled {
            pendingRoute = nil
            close()
        }
    }

    func open(_ route: DeviceGroupManifestRoute, target: GroupSnapshotInstallTarget? = nil) {
        guard canClose, !requestsBlocked else { return }
        install = nil
        prepareInstall(after: flow.open(route), target: target)
    }

    func retryLoad() {
        guard !requestsBlocked else { return }
        install = nil
        guard let task = flow.retry() else { return }
        prepareInstall(after: task)
    }

    func startInstall() {
        guard !requestsBlocked else { return }
        reportSuccess(of: install?.startInstall())
    }
    func startUpdate(replacingEdits: Bool = false) {
        guard !requestsBlocked else { return }
        reportSuccess(of: install?.startSubscriptionUpdate(replacingEdits: replacingEdits))
    }
    func retryInstall() {
        guard !requestsBlocked else { return }
        reportSuccess(of: install?.retryInstall())
    }

    func close() {
        guard canClose else { return }
        flow.dismiss()
        install = nil
    }

    /// `target`: the skills folder to open on (a background update's note knows it); the person picks otherwise.
    private func prepareInstall(after load: Task<Void, Never>, target: GroupSnapshotInstallTarget? = nil) {
        Task { [weak self] in
            await load.value
            guard let self, flow.phase == .ready, let context = flow.presentationContext else { return }
            let model = GroupSnapshotInstallModel(manifest: context.manifest, route: context.route,
                credential: context.credential, installer: installer, packageLoader: packageLoader,
                updateCoordinator: coordinator, homeDirectory: home)
            install = model
            if let target {
                model.selectTarget(target)
                await model.refreshSubscription()
            }
        }
    }

    private func reportSuccess(of operation: Task<Void, Never>?) {
        guard let operation else { return }
        Task { [weak self] in
            await operation.value
            // A place that finished counts even when a later place failed or was cancelled.
            guard let self, let install, !install.completedTargets.isEmpty else { return }
            onInstalled()
        }
    }
}

struct CompanionSetInstallView: View {
    let controller: CompanionSetInstallController
    let reconnect: () -> Void
    static let listLimit = 8

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if controller.requestsBlocked {
                Text("Finish the app update, then retry from the website.").font(.callout)
            }
            switch controller.flow.phase {
            case .idle, .loading:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading Set...")
                }
                closeButton("Cancel")
            case .failure(let failure):
                loadFailure(failure)
            case .ready:
                if let install = controller.install {
                    SetInstallContent(model: install, controller: controller, reconnect: reconnect)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func loadFailure(_ failure: GroupInstallFlowFailure) -> some View {
        switch failure.kind {
        case .reconnectRequired:
            Text("Connect this Mac to install Sets.").font(.callout)
            Button(action: reconnect) { Text("Connect account").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
        case .contentReadRequired:
            Text("Reconnect to allow Set downloads.").font(.callout)
            Button(action: reconnect) { Text("Reconnect").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
        case .unavailable:
            Text("This Set isn't available to you.").font(.callout)
        case .temporarilyUnavailable:
            Text(failure.message).font(.callout).foregroundStyle(.secondary)
            Button { controller.retryLoad() } label: { Text("Try again").frame(maxWidth: .infinity) }
        }
        closeButton("Close")
    }

    private func closeButton(_ title: String) -> some View {
        Button { controller.close() } label: { Text(title).frame(maxWidth: .infinity) }
            .keyboardShortcut(.cancelAction)
    }
}

private struct SetInstallContent: View {
    @Bindable var model: GroupSnapshotInstallModel
    let controller: CompanionSetInstallController
    let reconnect: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(model.groupName).font(.headline).textSelection(.enabled)
            Text("Set version \(model.groupRevision)").font(.caption).foregroundStyle(.secondary)
        }
        skillList
        if model.installableCount == 0 {
            Text("This Set has no skills you can install.").font(.callout)
        } else if model.phase == .ready {
            // The label sits above the menu so the longest choice fits the panel's width.
            VStack(alignment: .leading, spacing: 4) {
                Text("Install in").font(.caption).foregroundStyle(.secondary)
                Picker("Install in", selection: Binding(get: { model.selectedPlace }, set: { model.selectPlace($0) })) {
                    Text("Choose...").tag(GroupSnapshotInstallPlace?.none)
                    ForEach(GroupSnapshotInstallPlace.choices) { Text($0.title).tag(Optional($0)) }
                }.labelsHidden().frame(maxWidth: .infinity, alignment: .leading)
            }.task(id: model.selectedPlace) { await model.refreshSubscription() }
            readyStatus
        }
        phaseStatus
        actions
    }

    private var skillList: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(model.items.count) \(model.items.count == 1 ? "skill" : "skills")").font(.caption)
                .foregroundStyle(.secondary)
            GroupScanSummary(names: model.worthALookNames)
            ForEach(model.items.prefix(CompanionSetInstallView.listLimit)) { item in
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(item.name).lineLimit(1).truncationMode(.middle)
                        if case .metadataOnly = item.availability {
                            Text("view only").font(.caption2).foregroundStyle(.secondary)
                        }
                    }.font(.callout)
                    if let scan = item.scan {
                        GroupItemScanLine(verdict: scan, compact: true)
                    }
                }.accessibilityElement(children: .combine)
            }
            if model.items.count > CompanionSetInstallView.listLimit {
                Text("+\(model.items.count - CompanionSetInstallView.listLimit) more").font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private var readyStatus: some View {
        switch model.subscriptionPhase {
        case .none where model.selectedPlace != nil:
            if !model.followedTargets.isEmpty {
                Text(model.installTargets.isEmpty
                     ? "Already kept updated in \(GroupSnapshotInstallPlace.title(model.followedTargets))."
                     : "Already kept updated in \(GroupSnapshotInstallPlace.title(model.followedTargets)); "
                       + "installs in \(GroupSnapshotInstallPlace.title(model.installTargets)).")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !model.installTargets.isEmpty {
                Toggle("Keep updated", isOn: Binding(get: { model.installMode == .subscribed },
                                                     set: { model.installMode = $0 ? .subscribed : .snapshot }))
                    .font(.callout)
                    .help("Keep updated installs the Set's new versions in the background. A skill you edit here keeps your version.")
                if model.metadataOnlyCount > 0 {
                    Text("\(model.metadataOnlyCount) view-only \(model.metadataOnlyCount == 1 ? "skill is" : "skills are") skipped.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        case .none:
            EmptyView()
        case .checking:
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Checking...").font(.callout) }
        case .existing(let diff):
            if diff.hasUpstreamChanges, !model.editedNames.isEmpty, diff.canKeepEdits {
                // Updating keeps their version; the Set's version is theirs to choose, not a question.
                Text("You changed \(SetInstallList.text(model.editedNames)) here, so \(model.editedNames.count == 1 ? "it keeps" : "they keep") "
                     + "your version. \u{201C}Use the Set's version\u{201D} replaces \(model.editedNames.count == 1 ? "it" : "them"); your edited "
                     + "\(model.editedNames.count == 1 ? "copy goes" : "copies go") to the Trash.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else if diff.hasUpstreamChanges, !model.editedNames.isEmpty {
                // This update can't keep them (the Set gives a kept skill's folder to another skill).
                Text("You changed \(SetInstallList.text(model.editedNames)) here. The Set's version replaces "
                     + "\(model.editedNames.count == 1 ? "it" : "them"); your edited "
                     + "\(model.editedNames.count == 1 ? "copy goes" : "copies go") to the Trash.")
                    .font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            } else if diff.hasBlockingLocalConflicts, !model.blockingNames.isEmpty {
                Text(GroupSnapshotInstallModel.blockedText(model.blockingNames))
                    .font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            } else if model.onlyKeptChanges {
                Label("Up to date (version \(diff.installedRevision)), keeping your changes.", systemImage: "checkmark")
                    .font(.callout).foregroundStyle(.green)
            } else if diff.hasUpstreamChanges {
                // A skill replaced with the person's own folder stays theirs while the rest of the Set updates.
                Text((["Update available: \(Self.changeSummary(diff))."]
                      + SetUpdateNotesView.keptText(KeptSkills(changed: model.keptChangedNames,
                                                               managedElsewhere: model.keptElsewhereNames))).joined(separator: " "))
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            } else {
                Label("Up to date (version \(diff.installedRevision)).", systemImage: "checkmark")
                    .font(.callout).foregroundStyle(.green)
            }
        case .failure(let message):
            Text(message).font(.callout).foregroundStyle(.red)
        }
        // Said before the buttons: updating leaves a skill the person removed here removed.
        if case .existing(let diff) = model.subscriptionPhase, diff.hasUpstreamChanges, !model.restoredNames.isEmpty,
           model.canReplaceEdits {
            Text("You removed \(SetInstallList.text(model.restoredNames)) here, so \(model.restoredNames.count == 1 ? "it stays" : "they stay") removed. "
                 + "\u{201C}Use the Set's version\u{201D} puts \(model.restoredNames.count == 1 ? "it" : "them") back.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var phaseStatus: some View {
        switch model.phase {
        case .ready:
            EmptyView()
        case .installing:
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Installing...").font(.callout) }
        case .cancelling:
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Cancelling...").font(.callout) }
        case .success(let summary):
            if model.completedTargets.count > 1 {
                ForEach(model.completedTargets) { target in
                    if let summary = model.completedSummaries[target] {
                        Label(Self.successMessage(summary, place: target.title), systemImage: "checkmark")
                            .font(.callout).foregroundStyle(.green).fixedSize(horizontal: false, vertical: true)
                    }
                }
            } else {
                Label(Self.successMessage(summary, place: model.completedTargets.first?.title), systemImage: "checkmark")
                    .font(.callout).foregroundStyle(.green).fixedSize(horizontal: false, vertical: true)
            }
        case .failure(let failure):
            partialInstallNote
            Text(failure.message).font(.callout).foregroundStyle(.red).textSelection(.enabled)
        case .cancelled:
            if model.completedTargets.isEmpty {
                Text("Cancelled. Your skills are unchanged.").font(.callout).foregroundStyle(.secondary)
            } else {
                Text("Cancelled.").font(.callout).foregroundStyle(.secondary)
                partialInstallNote
            }
        }
    }

    /// Installing in several places stops at the first failure; the places already done stay installed.
    @ViewBuilder private var partialInstallNote: some View {
        if !model.completedTargets.isEmpty {
            Text("Installed in \(GroupSnapshotInstallPlace.title(model.completedTargets)) only.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var actions: some View {
        VStack(spacing: 8) {
            switch model.phase {
            case .ready:
                if let diff = model.existingSubscription {
                    // Updating keeps the person's changes; taking the Set's version instead is a choice, second.
                    if diff.hasUpstreamChanges, !model.onlyKeptChanges {
                        Button { controller.startUpdate() } label: { Text("Apply update").frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent).disabled(!model.canApplySubscriptionUpdate || controller.requestsBlocked)
                    }
                    if diff.hasUpstreamChanges, model.canReplaceEdits {
                        Button { controller.startUpdate(replacingEdits: true) } label: { Text("Use the Set's version").frame(maxWidth: .infinity) }
                            .disabled(controller.requestsBlocked)
                    }
                } else if model.installableCount > 0, model.selectedPlace == nil || !model.installTargets.isEmpty {
                    Button { controller.startInstall() } label: { Text("Install").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(!model.canInstall || controller.requestsBlocked)
                }
                closeButton(model.existingSubscription?.hasUpstreamChanges == true ? "Not now" : "Close")
            case .installing:
                Button { model.cancelInstall() } label: { Text("Cancel").frame(maxWidth: .infinity) }
            case .cancelling:
                Button {} label: { Text("Cancelling...").frame(maxWidth: .infinity) }.disabled(true)
            case .success:
                Button { controller.close() } label: { Text("Done").frame(maxWidth: .infinity) }
                    .keyboardShortcut(.defaultAction)
            case .failure(let failure):
                if failure.kind == .reconnectRequired || failure.kind == .contentReadRequired {
                    Button(action: reconnect) { Text("Reconnect").frame(maxWidth: .infinity) }
                } else if failure.canRetry {
                    Button { controller.retryInstall() } label: { Text("Try again").frame(maxWidth: .infinity) }
                        .disabled(controller.requestsBlocked)
                }
                closeButton("Close")
            case .cancelled:
                Button { controller.retryInstall() } label: { Text("Try again").frame(maxWidth: .infinity) }
                    .disabled(controller.requestsBlocked)
                closeButton("Close")
            }
        }
    }

    private func closeButton(_ title: String) -> some View {
        Button { controller.close() } label: { Text(title).frame(maxWidth: .infinity) }
            .keyboardShortcut(.cancelAction)
    }

    static func changeSummary(_ diff: GroupSubscriptionDiff) -> String {
        let added = diff.changes.count { $0.packageAction == .install }
        let changed = diff.changes.count { $0.packageAction == .update || $0.packageAction == .rename }
        let removed = diff.changes.count { $0.packageAction == .remove }
        var parts: [String] = []
        if added > 0 { parts.append("\(added) added") }
        if changed > 0 { parts.append("\(changed) changed") }
        if removed > 0 { parts.append("\(removed) removed") }
        return parts.isEmpty ? "new Set version" : parts.joined(separator: ", ")
    }

    static func successMessage(_ summary: GroupSnapshotInstallSummary, place: String?) -> String {
        var parts: [String] = []
        if summary.installedCount > 0 { parts.append("\(summary.installedCount) installed") }
        if summary.updatedCount > 0 { parts.append("\(summary.updatedCount) updated") }
        if summary.removedCount > 0 { parts.append("\(summary.removedCount) removed") }
        if summary.alreadyInstalledCount > 0 { parts.append("\(summary.alreadyInstalledCount) already installed") }
        if summary.skippedCount > 0 { parts.append("\(summary.skippedCount) view only") }
        let suffix = place.map { " in \($0)" } ?? ""
        return parts.isEmpty ? "Up to date\(suffix)." : parts.joined(separator: ", ").capitalized + suffix + "."
    }
}
#endif
