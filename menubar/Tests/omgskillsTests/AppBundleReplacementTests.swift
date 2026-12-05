import Foundation
import Testing
@testable import omgskills

@MainActor
struct AppBundleReplacementTests {
    @Test func noticesANewBuildOnDiskOnceUntilReset() {
        var disk: String? = "55"
        var replaced = 0
        let watcher = AppBundleReplacementWatcher(runningBuild: "55", diskBuild: { disk }) { replaced += 1 }
        watcher.check()
        #expect(replaced == 0 && !watcher.isReplaced)
        disk = nil // Mid-replacement or removed: nothing to restart into yet.
        watcher.check()
        #expect(replaced == 0)
        disk = "56"
        watcher.check(); watcher.check()
        #expect(replaced == 1 && watcher.isReplaced)
        watcher.reset()
        watcher.check()
        #expect(replaced == 2)
    }

    @Test func unknownRunningBuildNeverRestarts() {
        var replaced = false
        let watcher = AppBundleReplacementWatcher(runningBuild: nil, diskBuild: { "56" }) { replaced = true }
        watcher.check()
        #expect(!replaced)
    }

    @Test func readsTheBuildOnlyFromTheSameApp() throws {
        let app = FileManager.default.temporaryDirectory.appendingPathComponent("replacement-\(UUID().uuidString).app")
        defer { try? FileManager.default.removeItem(at: app) }
        #expect(AppBundleReplacementWatcher.build(at: app, bundleID: "com.jonslimak.omgskills") == nil)
        let contents = app.appendingPathComponent("Contents", isDirectory: true)
        try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
        let info: [String: Any] = ["CFBundleIdentifier": "com.jonslimak.omgskills", "CFBundleVersion": "56"]
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            .write(to: contents.appendingPathComponent("Info.plist"))
        #expect(AppBundleReplacementWatcher.build(at: app, bundleID: "com.jonslimak.omgskills") == "56")
        #expect(AppBundleReplacementWatcher.build(at: app, bundleID: "com.other.app") == nil)
        #expect(AppBundleReplacementWatcher.build(at: app, bundleID: nil) == nil)
        // Unsigned or partly copied apps aren't restarted into; a signed system app is complete.
        #expect(!AppBundleReplacementWatcher.isComplete(bundleURL: app))
        #expect(AppBundleReplacementWatcher.isComplete(bundleURL: URL(fileURLWithPath: "/System/Applications/Calculator.app")))
    }

    private func helper(pid: Int32) throws -> (Process, FileHandle) {
        let pipe = Pipe()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = AppRelauncher.helperArguments(pid: pid, bundlePath: "/nonexistent/omgskills-test.app")
        process.standardInput = pipe
        process.standardError = FileHandle.nullDevice
        try process.run()
        try pipe.fileHandleForReading.close()
        return (process, pipe.fileHandleForWriting)
    }

    private func waitForExit(_ process: Process, seconds: TimeInterval = 5) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while process.isRunning && Date() < deadline { usleep(20_000) }
        if process.isRunning { process.terminate(); return false }
        return true
    }

    /// A cancelled quit (pipe closed, or anything but "go") never reopens the app, even while it still runs.
    @Test func relaunchHelperExitsWithoutGo() throws {
        let alive = ProcessInfo.processInfo.processIdentifier
        let (closed, closedPipe) = try helper(pid: alive)
        try closedPipe.close()
        #expect(waitForExit(closed) && closed.terminationStatus == 0)

        let (wrong, wrongPipe) = try helper(pid: alive)
        try wrongPipe.write(contentsOf: Data("no\n".utf8)); try wrongPipe.close()
        #expect(waitForExit(wrong) && wrong.terminationStatus == 0)
    }

    /// After "go" it waits for the app to exit, then opens it (here a missing path, so open fails).
    @Test func relaunchHelperOpensOnlyAfterTheAppExits() throws {
        let app = Process()
        app.executableURL = URL(fileURLWithPath: "/bin/sleep")
        app.arguments = ["0.5"]
        try app.run()
        let started = Date()
        let (process, pipe) = try helper(pid: app.processIdentifier)
        try pipe.write(contentsOf: Data("go\n".utf8)); try pipe.close()
        #expect(waitForExit(process))
        #expect(Date().timeIntervalSince(started) >= 0.4)
        #expect(process.terminationStatus != 0)
    }
}
