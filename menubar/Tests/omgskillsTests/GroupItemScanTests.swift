import Foundation
import Testing
@testable import omgskills

struct GroupItemScanTests {
    @Test func readsEachItemsScanWithoutFailingTheSet() throws {
        var object = try fixtureObject()
        var items = try #require(object["items"] as? [[String: Any]])
        items[0]["scan"] = [
            "status": "flagged", "scannedAt": "2026-11-20T10:00:00.000Z", "findingCount": 3,
            "findings": [
                ["rule": "download_and_run", "label": "download_and_run", "severity": "high", "path": "SKILL.md", "line": 4],
                ["rule": "email", "label": "personal_email", "severity": "medium", "path": "LICENSE", "line": NSNull()],
                ["label": 7, "path": "bad.md"],
            ],
        ] as [String: Any]
        items[1]["scan"] = NSNull()
        items[2]["scan"] = ["status": "something-new"]
        items[3]["scan"] = "not an object"
        items[4]["scan"] = ["status": "clean", "findingCount": 0, "findings": []] as [String: Any]
        object["items"] = items

        let manifest = try JSONDecoder().decode(GroupManifest.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(manifest.items[0].scan == .scanned(GroupItemScan(status: .flagged, findings: [
            .init(label: "download_and_run", path: "SKILL.md", line: 4),
            .init(label: "personal_email", path: "LICENSE", line: nil),
        ], findingCount: 3)))
        #expect(manifest.items[1].scan == .notScanned)
        #expect(manifest.items[2].scan == nil, "an unknown status is never shown as passed")
        #expect(manifest.items[3].scan == nil)
        #expect(manifest.items[4].scan == nil, "a scan without a date is never shown as passed")
        #expect(manifest.items[5].scan == nil, "items without a scan show nothing")
    }

    @Test func installersSeeWhatMattersToThem() {
        let download = GroupItemScan.Finding(label: "download_and_run", path: "SKILL.md", line: 4)
        let email = GroupItemScan.Finding(label: "personal_email", path: "LICENSE", line: nil)
        func verdict(_ status: GroupItemScan.Status, _ findings: [GroupItemScan.Finding], count: Int? = nil) -> GroupItemScanVerdict {
            GroupItemScanVerdict(.scanned(GroupItemScan(status: status, findings: findings, findingCount: count ?? findings.count)))
        }

        #expect(GroupItemScanVerdict(.notScanned) == .notScanned)
        #expect(verdict(.clean, []) == .teamSafe)
        #expect(verdict(.flagged, [email]) == .noIssues, "sharing advice alone isn't a reason to hold off")
        #expect(verdict(.flagged, [email], count: 2) == .worthALook(findings: [], more: 1, incomplete: false),
                "an unlisted finding could be anything")
        #expect(verdict(.flagged, [download, email]) == .worthALook(findings: [download], more: 0, incomplete: false))
        #expect(verdict(.incomplete, []) == .unfinished)
        #expect(verdict(.incomplete, [download]) == .worthALook(findings: [download], more: 0, incomplete: true))
        #expect(GroupItemScanVerdict.findingPlace(download) == "SKILL.md, line 4")
        #expect(GroupItemScanVerdict.findingPlace(email) == "LICENSE")
        #expect(GroupScanSummary.message(["A"]) == "1 skill is worth a look before you install: A.")
        #expect(GroupScanSummary.message(["A", "B", "C", "D", "E"])
                == "5 skills are worth a look before you install: A, B, C and 2 more.")
        #expect(GroupItemScanVerdict.findingTitle(.init(label: "new_rule", path: "a", line: nil)) == "Matched one of our checks")
    }

    private func fixtureObject() throws -> [String: Any] {
        let url = try #require(Bundle.module.url(forResource: "group-manifest-v2", withExtension: "json", subdirectory: "Fixtures"))
        return try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }
}
