import AppKit
import Foundation
import Security

/// The app can run in several macOS accounts at once, all from the same /Applications copy. When one account
/// installs an update, the copies still running elsewhere would keep running old code against the new files.
/// This notices the new version on disk; the caller then restarts into it once nothing is in progress.
@MainActor
final class AppBundleReplacementWatcher {
    static let interval: TimeInterval = 5 * 60

    private let runningBuild: String?
    private let diskBuild: () -> String?
    private let onReplaced: () -> Void
    private(set) var isReplaced = false

    init(
        runningBuild: String? = Bundle.main.infoDictionary?["CFBundleVersion"] as? String,
        diskBuild: @escaping () -> String? = {
            AppBundleReplacementWatcher.build(at: Bundle.main.bundleURL, bundleID: Bundle.main.bundleIdentifier)
        },
        onReplaced: @escaping () -> Void
    ) {
        self.runningBuild = runningBuild
        self.diskBuild = diskBuild
        self.onReplaced = onReplaced
    }

    func check() {
        guard !isReplaced, let runningBuild, let disk = diskBuild(), disk != runningBuild else { return }
        isReplaced = true
        onReplaced()
    }

    /// The restart didn't happen (the app was kept open); look again on the next check.
    func reset() {
        isReplaced = false
    }

    /// The build of the app now at `bundleURL`, or nil when it's missing, unreadable or a different app.
    nonisolated static func build(at bundleURL: URL, bundleID: String?) -> String? {
        let url = bundleURL.appendingPathComponent("Contents/Info.plist")
        guard let bundleID, let data = try? Data(contentsOf: url),
              let info = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              info["CFBundleIdentifier"] as? String == bundleID,
              let build = info["CFBundleVersion"] as? String, !build.isEmpty else { return nil }
        return build
    }

    /// The whole app at `bundleURL` is in place and correctly signed (not half-copied or removed).
    nonisolated static func isComplete(bundleURL: URL) -> Bool {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(bundleURL as CFURL, [], &code) == errSecSuccess, let code else { return false }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), nil) == errSecSuccess
    }
}

/// Reopens the app after it quits, for a restart into a new version. A helper process starts first and waits;
/// the app sends it "go" only as it terminates. A cancelled quit, a crash or `cancel()` closes the pipe instead,
/// so the helper exits without ever reopening the app.
@MainActor
final class AppRelauncher {
    private var handle: FileHandle?

    var isPending: Bool { handle != nil }

    nonisolated static func helperArguments(pid: Int32, bundlePath: String) -> [String] {
        let script = """
        IFS= read -r signal || exit 0
        [ "$signal" = go ] || exit 0
        while /bin/kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done
        exec /usr/bin/open "$2"
        """
        return ["-c", script, "omgskills-relaunch", String(pid), bundlePath]
    }

    /// Starts the waiting helper. Returns false when it can't start.
    func prepare(bundleURL: URL = Bundle.main.bundleURL,
                 pid: Int32 = ProcessInfo.processInfo.processIdentifier) -> Bool {
        cancel()
        let pipe = Pipe()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = Self.helperArguments(pid: pid, bundlePath: bundleURL.path)
        process.standardInput = pipe
        do { try process.run() } catch { return false }
        try? pipe.fileHandleForReading.close()
        // A helper that died must not kill the app with SIGPIPE when "go" is sent.
        _ = fcntl(pipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        handle = pipe.fileHandleForWriting
        return true
    }

    /// The app is terminating: reopen it once this process has exited.
    func confirm() {
        guard let handle else { return }
        try? handle.write(contentsOf: Data("go\n".utf8))
        try? handle.close()
        self.handle = nil
    }

    func cancel() {
        try? handle?.close()
        handle = nil
    }
}
