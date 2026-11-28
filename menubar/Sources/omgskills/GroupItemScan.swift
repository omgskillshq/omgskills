import SwiftUI

/// What the background scan found in a private skill shared in a Set, shown before people install it.
/// The scan matches patterns, so a finding is something worth a look, never proof a skill is harmful.
/// Same wording and rules as the web's Set page.
struct GroupItemScan: Equatable, Sendable {
    enum Status: String, Sendable {
        case clean
        case flagged
        case incomplete
    }

    struct Finding: Equatable, Sendable {
        let label: String
        let path: String
        let line: Int?
    }

    let status: Status
    let findings: [Finding]
    let findingCount: Int

    /// Advice for the person sharing (their email, a home-folder path), not a reason for others to hold off.
    static let sharingOnlyLabels: Set<String> = ["personal_email", "home_folder", "internal_address"]
}

/// A Set item's scan as the Mac received it.
enum GroupItemScanState: Equatable, Sendable {
    case notScanned
    case scanned(GroupItemScan)
}

/// What the person installing sees for one item.
enum GroupItemScanVerdict: Equatable, Sendable {
    case notScanned
    /// Every check finished and found nothing above low.
    case teamSafe
    /// Only sharing advice was found, all of it listed: nothing for the person installing to look at.
    case noIssues
    case unfinished
    /// Something to look at: the first findings, how many more, and whether part couldn't be checked.
    case worthALook(findings: [GroupItemScan.Finding], more: Int, incomplete: Bool)

    init(_ state: GroupItemScanState) {
        guard case .scanned(let scan) = state else {
            self = .notScanned
            return
        }
        if scan.status == .clean {
            self = .teamSafe
            return
        }
        let findings = scan.findings.filter { !GroupItemScan.sharingOnlyLabels.contains($0.label) }
        let advice = scan.findings.count - findings.count
        let total = max(0, scan.findingCount - advice)
        if scan.status == .flagged, advice > 0, total == 0 {
            self = .noIssues
        } else if scan.status == .incomplete, findings.isEmpty, total == 0 {
            self = .unfinished
        } else {
            self = .worthALook(findings: findings, more: max(0, total - findings.count),
                               incomplete: scan.status == .incomplete)
        }
    }

    var isWorthALook: Bool {
        if case .worthALook = self { return true }
        return false
    }

    var title: String {
        switch self {
        case .notScanned: "Not scanned yet"
        case .teamSafe: "Team-safe"
        case .noIssues: "No issues found"
        case .unfinished: "Scan didn't finish"
        case .worthALook: "Worth a look before you install"
        }
    }

    var symbolName: String {
        switch self {
        case .notScanned, .unfinished: "questionmark.diamond"
        case .teamSafe, .noIssues: "checkmark.shield"
        case .worthALook: "exclamationmark.shield"
        }
    }

    static func findingTitle(_ finding: GroupItemScan.Finding) -> String {
        switch finding.label {
        case "secret": "Looks like a key or password"
        case "download_and_run": "Downloads and runs code"
        case "hidden_instructions": "Instructions aimed at the agent"
        case "invisible_characters": "Invisible characters"
        case "personal_email": "An email address"
        case "home_folder": "A path into someone's home folder"
        case "internal_address": "An address only your network can reach"
        default: "Matched one of our checks"
        }
    }

    static func findingPlace(_ finding: GroupItemScan.Finding) -> String {
        finding.line.map { "\(finding.path), line \($0)" } ?? finding.path
    }
}

extension GroupItemScanState {
    /// Reads `scan` from a manifest item: nil when there's none to show (not a private item, an older server,
    /// or something unreadable, which is never shown as passed); `.notScanned` for null.
    static func decode<Key: CodingKey>(from container: KeyedDecodingContainer<Key>, forKey key: Key) -> GroupItemScanState? {
        guard container.contains(key) else { return nil }
        if (try? container.decodeNil(forKey: key)) == true { return .notScanned }
        guard let wire = try? container.decode(WireScan.self, forKey: key),
              let status = GroupItemScan.Status(rawValue: wire.status), wire.scannedAt != nil else { return nil }
        let findings = (wire.findings ?? []).compactMap { finding -> GroupItemScan.Finding? in
            guard finding.rule != nil, finding.severity != nil,
                  let label = finding.label, let path = finding.path else { return nil }
            return GroupItemScan.Finding(label: label, path: path, line: finding.line)
        }
        let count = wire.findingCount.flatMap { $0 >= findings.count ? $0 : nil } ?? findings.count
        return .scanned(GroupItemScan(status: status, findings: findings, findingCount: count))
    }

    private struct WireScan: Decodable {
        let status: String
        let scannedAt: String?
        let findings: [WireFinding]?
        let findingCount: Int?

        private enum CodingKeys: String, CodingKey { case status, scannedAt, findings, findingCount }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            status = try container.decode(String.self, forKey: .status)
            scannedAt = try? container.decodeIfPresent(String.self, forKey: .scannedAt)
            findings = try? container.decodeIfPresent([WireFinding].self, forKey: .findings)
            findingCount = try? container.decodeIfPresent(Int.self, forKey: .findingCount)
        }
    }

    private struct WireFinding: Decodable {
        let rule: String?
        let label: String?
        let severity: String?
        let path: String?
        let line: Int?

        private enum CodingKeys: String, CodingKey { case rule, label, severity, path, line }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            rule = try? container.decodeIfPresent(String.self, forKey: .rule)
            severity = try? container.decodeIfPresent(String.self, forKey: .severity)
            label = try? container.decodeIfPresent(String.self, forKey: .label)
            path = try? container.decodeIfPresent(String.self, forKey: .path)
            line = (try? container.decodeIfPresent(Int.self, forKey: .line)).flatMap { $0 }
        }
    }
}

/// The scan line under a Set item. `compact` lists one finding, for the menu bar panel.
struct GroupItemScanLine: View {
    let verdict: GroupItemScanVerdict
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(verdict.title, systemImage: verdict.symbolName)
                .foregroundStyle(verdict.isWorthALook ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary))
            if case .worthALook(let findings, let more, let incomplete) = verdict {
                let shown = compact ? Array(findings.prefix(1)) : Array(findings.prefix(3))
                ForEach(Array(shown.enumerated()), id: \.offset) { _, finding in
                    Text("\(GroupItemScanVerdict.findingTitle(finding)) · \(GroupItemScanVerdict.findingPlace(finding))")
                        .foregroundStyle(.secondary).lineLimit(compact ? 1 : 2).truncationMode(.tail)
                }
                let hidden = more + findings.count - shown.count
                if hidden > 0 {
                    Text("And \(hidden) more").foregroundStyle(.secondary)
                }
                if incomplete {
                    Text("Part of it couldn't be checked.").foregroundStyle(.secondary)
                }
            }
        }
        .font(.caption)
        .accessibilityElement(children: .combine)
    }
}

/// The note above a Set's skills when some are worth a look, so nothing hides past the list's end.
struct GroupScanSummary: View {
    let names: [String]

    var body: some View {
        if !names.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Label(Self.message(names), systemImage: "exclamationmark.shield")
                    .foregroundStyle(.orange)
                Text("Our checks matched a pattern. Most turn out fine, like an example key or an install command.")
                    .foregroundStyle(.secondary)
            }
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
        }
    }

    /// Names the first three, so a long Set doesn't push the buttons out of view.
    static func message(_ names: [String]) -> String {
        let listed = names.prefix(3).joined(separator: ", ")
        let rest = names.count > 3 ? " and \(names.count - 3) more" : ""
        return names.count == 1 ? "1 skill is worth a look before you install: \(listed)."
            : "\(names.count) skills are worth a look before you install: \(listed)\(rest)."
    }
}
