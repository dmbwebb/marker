import Cocoa
import CryptoKit
import UniformTypeIdentifiers
@preconcurrency import WebKit

// MARK: - TabBarMetrics

/// Geometry of AppKit's native document tab bar (`NSWindowTabGroup`).
///
/// Measured on macOS 26 in a 900pt-wide Marker window: 5 tabs render 176pt
/// wide, 6 render 146pt, 7 render 125pt — every tab equal width and every tab
/// clickable. At 8 tabs AppKit stops sharing the bar evenly and starts
/// stacking the oldest tabs into a compressed ramp along the left edge
/// (64pt, 96pt, then 120pt for the rest). By 12 tabs the ramp is
/// 0/12/15/22/37pt, and by 18 tabs the first tab is 0pt wide. Those slivers
/// overlap one another and swallow clicks outright: a real mouse click on
/// them selects nothing, and they are far too small to grab for a
/// drag-out-to-new-window.
///
/// The change happens exactly when the bar can no longer give every tab
/// AppKit's preferred full width, so Marker caps how many documents it will
/// auto-tab into one window at that count.
enum TabBarMetrics {
    /// AppKit's preferred full width for one native document tab. Below this
    /// the bar switches from "share the width evenly" to "stack the overflow".
    static let preferredTabWidth: CGFloat = 120

    /// Horizontal chrome the tab bar reserves outside the tab strip.
    static let tabBarInset: CGFloat = 25

    /// Largest number of tabs a window `windowWidth` points wide can show
    /// before AppKit compresses the oldest tabs into unclickable slivers.
    ///
    /// Never returns less than 2: a window too narrow to hold two full-width
    /// tabs should still be allowed to tab at all, just with narrower tabs.
    static func maxTabs(forWindowWidth windowWidth: CGFloat) -> Int {
        let usableWidth = windowWidth - tabBarInset
        guard usableWidth.isFinite, usableWidth > 0 else { return 2 }
        return max(2, Int(usableWidth / preferredTabWidth))
    }
}

// MARK: - MarkerGit

/// Git work behind the history rail: the file's commits, its text at a
/// commit, and stamps (Marker committing this one file). Git runs as a child
/// process with an argument array, never through a shell, so every call
/// blocks: make them off the main thread. Functions take explicit paths so
/// the unit suite can compile this enum alone and run it on temporary repos.
enum MarkerGit {
    /// Stamp commits are titled "Marker stamp: <filename>"; history lists them as kind "stamp".
    static let stampPrefix = "Marker stamp: "
    static let maxCommits = 100

    struct Output {
        let status: Int32
        let stdout: Data
        let stderr: String
        let timedOut: Bool
        var ok: Bool { status == 0 && !timedOut }
        var text: String { String(decoding: stdout, as: UTF8.self) }
    }

    /// /usr/bin/git is Apple's shim. Without a selected developer directory it
    /// fails and offers to install the Command Line Tools, so use it only when
    /// one is there, and otherwise fall back to a Homebrew git.
    static let executable: String? = {
        let fm = FileManager.default
        var developer = ProcessInfo.processInfo.environment["DEVELOPER_DIR"] ?? ""
        if developer.isEmpty {
            let select = Process()
            select.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
            select.arguments = ["-p"]
            let pipe = Pipe()
            select.standardOutput = pipe
            select.standardError = FileHandle.nullDevice
            if (try? select.run()) != nil {
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                select.waitUntilExit()
                developer = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        if !developer.isEmpty, fm.isExecutableFile(atPath: developer + "/usr/bin/git") {
            return "/usr/bin/git"
        }
        return ["/opt/homebrew/bin/git", "/usr/local/bin/git"].first { fm.isExecutableFile(atPath: $0) }
    }()

    static let environment: [String: String] = {
        var env = ProcessInfo.processInfo.environment
        env["GIT_TERMINAL_PROMPT"] = "0"
        env["GIT_PAGER"] = "cat"
        env["PAGER"] = "cat"
        env["GIT_EDITOR"] = "true"
        // Not GIT_LITERAL_PATHSPECS: commit hooks inherit the environment, and
        // a hook's own `git diff --cached -- "*.md"` would then match nothing.
        // Marker's own file arguments use `Repo.pathspec` instead.
        // Reads must not take index.lock and get in the way of other git commands.
        env["GIT_OPTIONAL_LOCKS"] = "0"
        // An app opened from Finder gets a minimal PATH; commit hooks expect a terminal's tools.
        var path = (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
        for dir in [NSHomeDirectory() + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"] where !path.contains(dir) {
            path.append(dir)
        }
        env["PATH"] = path.joined(separator: ":")
        return env
    }()

    /// Runs git in `directory`, stopping it after `timeout` seconds.
    static func run(_ arguments: [String], in directory: String, timeout: TimeInterval = 20) -> Output {
        guard let executable = executable else {
            return Output(status: -1, stdout: Data(), stderr: "Git is not installed on this Mac.", timedOut: false)
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = ["-c", "core.quotepath=off", "--no-pager"] + arguments
        process.currentDirectoryURL = URL(fileURLWithPath: directory, isDirectory: true)
        process.environment = environment
        let stdout = Pipe(), stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr
        process.standardInput = FileHandle.nullDevice
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        do {
            try process.run()
        } catch {
            return Output(status: -1, stdout: Data(), stderr: error.localizedDescription, timedOut: false)
        }
        // Drain both pipes while git runs (a version larger than the pipe
        // buffer would otherwise stall it) into lock-guarded buffers.
        final class Sink {
            private let lock = NSLock()
            private var buffer = Data()
            let closed = DispatchSemaphore(value: 0)
            func append(_ chunk: Data) { lock.lock(); buffer.append(chunk); lock.unlock() }
            var data: Data { lock.lock(); defer { lock.unlock() }; return buffer }
        }
        let out = Sink(), err = Sink()
        for (pipe, sink) in [(stdout, out), (stderr, err)] {
            pipe.fileHandleForReading.readabilityHandler = { handle in
                let chunk = handle.availableData
                if chunk.isEmpty {
                    handle.readabilityHandler = nil
                    sink.closed.signal()
                } else {
                    sink.append(chunk)
                }
            }
        }
        var timedOut = false
        if exited.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            process.terminate()
            if exited.wait(timeout: .now() + 2) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
                exited.wait()
            }
        }
        // A hook's own child can hold the pipes open after git exits: give the
        // output a moment to arrive, then stop reading and keep what came.
        let deadline = DispatchTime.now() + 2
        for sink in [out, err] { _ = sink.closed.wait(timeout: deadline) }
        for pipe in [stdout, stderr] { pipe.fileHandleForReading.readabilityHandler = nil }
        return Output(
            status: process.terminationStatus,
            stdout: out.data,
            stderr: String(decoding: err.data, as: UTF8.self),
            timedOut: timedOut
        )
    }

    struct Repo {
        /// The work tree's top level; git runs here.
        let root: String
        /// This work tree's git directory (MERGE_HEAD, rebase state and index.lock live here).
        let gitDir: String
        /// The file, relative to `root`, as git log and git show name it.
        let path: String
        /// `path` as a pathspec that is never a glob, so "[x].md" can't mean "x.md".
        var pathspec: String { ":(literal)" + path }
    }

    static func repo(forFile file: String) -> Repo? {
        let url = URL(fileURLWithPath: file)
        let out = run(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--show-prefix"],
                      in: url.deletingLastPathComponent().path)
        let lines = out.text.components(separatedBy: "\n")
        guard out.ok, lines.count >= 3, !lines[0].isEmpty else { return nil }
        return Repo(root: lines[0], gitDir: lines[1], path: lines[2] + url.lastPathComponent)
    }

    enum Tracking: String { case tracked, untracked, ignored }

    static func tracking(_ repo: Repo) -> Tracking {
        let listed = run(["ls-files", "-z", "--", repo.pathspec], in: repo.root)
        if listed.ok, !listed.stdout.isEmpty { return .tracked }
        // (check-ignore would be the obvious call, but it rejects literal pathspecs.)
        let ignored = run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", repo.pathspec], in: repo.root)
        return ignored.ok && !ignored.stdout.isEmpty ? .ignored : .untracked
    }

    static func isTracked(file: String) -> Bool {
        guard let repo = repo(forFile: file) else { return false }
        return tracking(repo) == .tracked
    }

    /// The checked-out branch, or nil on a detached HEAD.
    static func branch(_ repo: Repo) -> String? {
        let out = run(["symbolic-ref", "--quiet", "--short", "HEAD"], in: repo.root)
        let name = out.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return out.ok && !name.isEmpty ? name : nil
    }

    /// Why this file can't be stamped while things stay as they are, in plain words.
    static func stampBlocker(_ repo: Repo, tracking: Tracking, branch: String?) -> String? {
        if tracking == .ignored {
            return "Git ignores this file (it matches .gitignore), so it can't be stamped."
        }
        let operations = [
            ("MERGE_HEAD", "a merge"), ("rebase-merge", "a rebase"), ("rebase-apply", "a rebase"),
            ("CHERRY_PICK_HEAD", "a cherry-pick"), ("REVERT_HEAD", "a revert"),
        ]
        for (name, operation) in operations where FileManager.default.fileExists(atPath: repo.gitDir + "/" + name) {
            return "The repository is in the middle of \(operation). Finish or abort it, then stamp."
        }
        if branch == nil {
            return "The repository is not on a branch (detached HEAD). Check out a branch to stamp."
        }
        return nil
    }

    static let notInRepo = "This file is not in a git repository."
    static let busy = "Another git command is using this repository (index.lock exists). Try again when it has finished, or delete the lock if no git command is running."

    /// The `status` reply: {git, branch?, reason?}.
    static func status(forFile file: String) -> [String: Any] {
        guard executable != nil else { return ["git": "none", "reason": "Git is not installed on this Mac."] }
        guard let repo = repo(forFile: file) else { return ["git": "none", "reason": notInRepo] }
        let tracking = tracking(repo)
        let branch = branch(repo)
        var status: [String: Any] = ["git": tracking.rawValue]
        if let branch = branch { status["branch"] = branch }
        if let reason = stampBlocker(repo, tracking: tracking, branch: branch) { status["reason"] = reason }
        return status
    }

    struct Commit {
        let sha: String
        /// The file's path (relative to the repo root) in this commit.
        let path: String
        let title: String
        /// 'claude' | 'codex' | 'you' | 'other'
        let author: String
        let authorName: String
        /// Milliseconds since the epoch (commit time, the order git log lists).
        let time: Double

        var payload: [String: Any] {
            var version: [String: Any] = [
                "id": "git:" + sha,
                "kind": title.hasPrefix(MarkerGit.stampPrefix) ? "stamp" : "commit",
                "title": title,
                "author": author,
                "time": time,
                "sha": String(sha.prefix(7)),
            ]
            if author == "other" { version["authorName"] = authorName }
            return version
        }
    }

    /// Who made a commit. An agent trailer wins (Duncan's agents commit under
    /// his name and add "Co-Authored-By: Claude …" or "Co-Authored-By: Codex
    /// <noreply@openai.com>"); otherwise the repo's own identity is you.
    static func classify(name: String, email: String, trailers: [String],
                         userName: String?, userEmail: String?) -> String {
        var coauthors = [name + " <" + email + ">"]
        for trailer in trailers {
            guard let colon = trailer.firstIndex(of: ":") else { continue }
            let key = trailer[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = String(trailer[trailer.index(after: colon)...])
            if key == "claude-session" { return "claude" }
            if key == "co-authored-by" { coauthors.append(value) }
        }
        let lowered = coauthors.map { $0.lowercased() }
        if lowered.contains(where: { $0.contains("claude") || $0.contains("@anthropic.com") }) { return "claude" }
        if lowered.contains(where: { $0.contains("codex") || $0.contains("@openai.com") }) { return "codex" }
        func same(_ a: String, _ b: String?) -> Bool {
            guard let b = b, !b.isEmpty else { return false }
            return a.caseInsensitiveCompare(b) == .orderedSame
        }
        return same(name, userName) || same(email, userEmail) ? "you" : "other"
    }

    /// The commits that touched the file, newest first, following renames.
    static func history(forFile file: String, limit: Int = maxCommits) -> [Commit] {
        guard let repo = repo(forFile: file) else { return [] }
        let config = { (key: String) -> String? in
            let value = run(["config", "--get", key], in: repo.root).text.trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : value
        }
        let userName = config("user.name"), userEmail = config("user.email")
        let format = "%x1e%H%x1f%an%x1f%ae%x1f%ct%x1f%s%x1f%(trailers:only,unfold,separator=%x1d)%x1f"
        let out = run(["log", "--follow", "-z", "--name-status", "--format=" + format,
                       "-n", String(limit), "--", repo.pathspec], in: repo.root)
        guard out.ok else { return [] }

        var commits: [Commit] = []
        // The file's name in older commits: the "from" side of the newest rename seen so far.
        var olderPath = repo.path
        for record in out.text.split(separator: "\u{1e}") {
            let fields = record.split(separator: "\u{1f}", omittingEmptySubsequences: false).map(String.init)
            guard fields.count >= 7 else { continue }
            // After the header: NUL, newline, then "status NUL path NUL" ("R100 NUL from NUL to NUL" for a rename).
            let changes = fields[6].split(separator: "\0").map {
                String($0).trimmingCharacters(in: .newlines)
            }.filter { !$0.isEmpty }
            var path = olderPath
            var deleted = false
            if let code = changes.first {
                if (code.hasPrefix("R") || code.hasPrefix("C")) && changes.count >= 3 {
                    path = changes[2]
                    olderPath = changes[1]
                } else if changes.count >= 2 {
                    path = changes[1]
                    olderPath = path
                    deleted = code == "D"
                }
            }
            // A commit that deleted the file has no text to show.
            if deleted { continue }
            commits.append(Commit(
                sha: fields[0],
                path: path,
                title: fields[4],
                author: classify(name: fields[1], email: fields[2],
                                 trailers: fields[5].split(separator: "\u{1d}").map(String.init),
                                 userName: userName, userEmail: userEmail),
                authorName: fields[1],
                time: (Double(fields[3]) ?? 0) * 1000
            ))
        }
        return commits
    }

    static func isCommitId(_ sha: String) -> Bool {
        return (4...64).contains(sha.count) && sha.allSatisfy { $0.isHexDigit }
    }

    /// The file's text in commit `sha`, at the path it had there.
    static func text(atCommit sha: String, file: String, knownPath: String? = nil) -> String? {
        guard isCommitId(sha), let repo = repo(forFile: file) else { return nil }
        guard let path = knownPath ?? history(forFile: file).first(where: { $0.sha.hasPrefix(sha) })?.path else {
            return nil
        }
        let out = run(["cat-file", "blob", sha + ":" + path], in: repo.root)
        return out.ok ? String(data: out.stdout, encoding: .utf8) : nil
    }

    /// Commits this one file as "Marker stamp: <filename>". The caller makes
    /// sure the editor's text is on disk first. Other files' staged changes
    /// stay staged and out of the commit (`--only`); nothing is pushed.
    /// Returns the `stamp` reply: {ok: true, sha} or {ok: false, error}.
    static func stamp(file: String) -> [String: Any] {
        func failure(_ error: String) -> [String: Any] { ["ok": false, "error": error] }
        guard executable != nil else { return failure("Git is not installed on this Mac.") }
        guard let repo = repo(forFile: file) else { return failure(notInRepo) }
        let tracking = tracking(repo)
        if let reason = stampBlocker(repo, tracking: tracking, branch: branch(repo)) { return failure(reason) }
        if FileManager.default.fileExists(atPath: repo.gitDir + "/index.lock") { return failure(busy) }
        if tracking == .untracked {
            let added = run(["add", "--", repo.pathspec], in: repo.root)
            guard added.ok else { return failure(explain(added, repo: repo)) }
        }
        let title = stampPrefix + URL(fileURLWithPath: file).lastPathComponent
        let commit = run(["commit", "--only", "--quiet", "-m", title, "--", repo.pathspec], in: repo.root, timeout: 120)
        guard commit.ok else {
            // Leave a file that was never committed untracked again, as we found it.
            if tracking == .untracked {
                _ = run(["rm", "--cached", "--quiet", "--", repo.pathspec], in: repo.root)
            }
            return failure(explain(commit, repo: repo))
        }
        let sha = run(["rev-parse", "HEAD"], in: repo.root).text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isCommitId(sha) else { return failure("The stamp was made, but Marker could not read its commit id.") }
        return ["ok": true, "sha": sha]
    }

    /// A failed git command in plain words.
    static func explain(_ output: Output, repo: Repo) -> String {
        if output.timedOut { return "Git took too long and was stopped, so nothing was stamped." }
        let message = output.stderr + "\n" + output.text
        if message.contains("index.lock") { return busy }
        if message.contains("nothing to commit") || message.contains("nothing added to commit")
            || message.contains("no changes added to commit") {
            return "Nothing to stamp: the file is the same as in its last commit."
        }
        let detail = message.split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty }
            .map { String($0.prefix(200)) }
        let hooks = run(["rev-parse", "--git-path", "hooks"], in: repo.root).text.trimmingCharacters(in: .whitespacesAndNewlines)
        let hooksDir = hooks.hasPrefix("/") ? hooks : repo.root + "/" + hooks
        let hookRan = ["pre-commit", "prepare-commit-msg", "commit-msg"].contains {
            FileManager.default.isExecutableFile(atPath: hooksDir + "/" + $0)
        }
        if hookRan {
            return "A git hook in this repository stopped the stamp" + (detail.map { ": " + $0 } ?? ".")
        }
        return "Git could not stamp the file" + (detail.map { ": " + $0 } ?? ".")
    }
}

// MARK: - MarkerCheckpoints

/// States Marker keeps itself, never in git: the text before and after each
/// outside write ("Outside edit"), the text on opening a file git doesn't
/// track ("Opened"), and the last text Marker wrote or loaded, which turns an
/// edit made while Marker was closed into an Outside edit at the next open.
/// One folder per file, named by the SHA-256 of its standardized path, holds
/// index.json, one text file per state and last.md. All access goes through
/// `queue`; failures are swallowed, so storage can never disturb editing or
/// saving.
enum MarkerCheckpoints {
    static let maxAge: TimeInterval = 30 * 24 * 60 * 60
    static let maxCount = 100
    static let lastKnownName = "last.md"
    static let queue = DispatchQueue(label: "com.marker.checkpoints", qos: .utility)

    /// ~/Library/Application Support/Marker/Checkpoints. A disposable copy
    /// (build_disposable.sh renames the bundle, e.g. MarkerE2E) keeps its own
    /// folder, as it keeps its own defaults; MARKER_CHECKPOINTS_DIR overrides
    /// both (tests, probes).
    static let defaultRoot: URL = {
        if let override = ProcessInfo.processInfo.environment["MARKER_CHECKPOINTS_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support")
        let app = Bundle.main.infoDictionary?["CFBundleName"] as? String ?? "Marker"
        return support.appendingPathComponent(app + "/Checkpoints", isDirectory: true)
    }()

    enum Kind: String, Codable { case outside, opened }

    struct Entry: Codable {
        let id: String
        let kind: Kind
        /// Milliseconds since the epoch.
        let time: Double
        /// An outside edit also keeps the text from before it (<id>.pre.md).
        let pre: Bool
    }

    struct Index: Codable {
        var path: String
        var checkpoints: [Entry]
    }

    static func directory(forFile file: String, root: URL) -> URL {
        let path = URL(fileURLWithPath: file).standardizedFileURL.path
        let digest = SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined()
        return root.appendingPathComponent(digest, isDirectory: true)
    }

    static func index(in dir: URL) -> Index? {
        guard let data = try? Data(contentsOf: dir.appendingPathComponent("index.json")) else { return nil }
        return try? JSONDecoder().decode(Index.self, from: data)
    }

    static func isValidId(_ id: Substring) -> Bool {
        return !id.isEmpty && id.count <= 64
            && id.allSatisfy { ("0"..."9").contains($0) || ("a"..."z").contains($0) || $0 == "-" }
    }

    static func readText(_ url: URL) -> String? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Entries younger than `maxAge` at `now`.
    static func recent(_ entries: [Entry], now: Date) -> [Entry] {
        let cutoff = (now.timeIntervalSince1970 - maxAge) * 1000
        return entries.filter { $0.time >= cutoff }
    }

    /// The newest `maxCount` recent entries, oldest first.
    static func prune(_ entries: [Entry], now: Date) -> [Entry] {
        return Array(recent(entries, now: now).sorted { $0.time < $1.time }.suffix(maxCount))
    }

    /// Writes the index and deletes state files no kept entry refers to
    /// (pruned states, or leftovers of an interrupted write).
    static func save(_ entries: [Entry], file: String, in dir: URL) throws {
        let data = try JSONEncoder().encode(Index(path: file, checkpoints: entries))
        try data.write(to: dir.appendingPathComponent("index.json"), options: .atomic)
        let kept = Set(entries.map(\.id))
        let fm = FileManager.default
        for name in (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
        where name.hasSuffix(".md") && name != lastKnownName {
            let id = name.hasSuffix(".pre.md") ? name.dropLast(7) : name.dropLast(3)
            if !kept.contains(String(id)) { try? fm.removeItem(at: dir.appendingPathComponent(name)) }
        }
    }

    /// Keeps a state of `file`. An Opened state identical to the newest kept
    /// state is skipped. Returns the new entry, or nil if nothing was kept.
    @discardableResult
    static func add(_ kind: Kind, pre: String?, post: String, time: Date = Date(),
                    file: String, root: URL, now: Date = Date()) -> Entry? {
        let dir = directory(forFile: file, root: root)
        var entries = index(in: dir)?.checkpoints ?? []
        if kind == .opened, let newest = entries.max(by: { $0.time < $1.time }),
           readText(dir.appendingPathComponent(newest.id + ".md")) == post {
            return nil
        }
        let ms = (time.timeIntervalSince1970 * 1000).rounded()
        let suffix = UUID().uuidString.prefix(8).lowercased()
        let entry = Entry(id: String(format: "%.0f", ms) + "-" + suffix, kind: kind, time: ms, pre: pre != nil)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(post.utf8).write(to: dir.appendingPathComponent(entry.id + ".md"), options: .atomic)
            if let pre = pre {
                try Data(pre.utf8).write(to: dir.appendingPathComponent(entry.id + ".pre.md"), options: .atomic)
            }
            entries.append(entry)
            let kept = prune(entries, now: now)
            try save(kept, file: file, in: dir)
            return kept.contains { $0.id == entry.id } ? entry : nil
        } catch {
            return nil
        }
    }

    /// Checkpoints of the last `maxAge`, newest first, as `list` reply entries.
    static func versions(forFile file: String, root: URL, now: Date = Date()) -> [[String: Any]] {
        let entries = index(in: directory(forFile: file, root: root))?.checkpoints ?? []
        return recent(entries, now: now).sorted { $0.time > $1.time }.map { entry in
            let opened = entry.kind == .opened
            var version: [String: Any] = [
                "id": "cp:" + entry.id,
                "kind": "checkpoint",
                "title": opened ? "Opened" : "Outside edit",
                "author": opened ? "you" : "outside",
                "time": entry.time,
            ]
            if entry.pre { version["preId"] = "cp:" + entry.id + ":pre" }
            return version
        }
    }

    /// The text of "cp:<id>" (the kept state) or "cp:<id>:pre" (before an outside edit).
    static func text(_ versionId: String, file: String, root: URL) -> String? {
        let parts = versionId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2 || (parts.count == 3 && parts[2] == "pre"),
              parts[0] == "cp", isValidId(parts[1]) else { return nil }
        let name = String(parts[1]) + (parts.count == 3 ? ".pre.md" : ".md")
        return readText(directory(forFile: file, root: root).appendingPathComponent(name))
    }

    /// Merges git commits and checkpoints, each newest first, into one list,
    /// keeping git's own order among commits.
    static func interleave(_ commits: [[String: Any]], _ checkpoints: [[String: Any]]) -> [[String: Any]] {
        var merged: [[String: Any]] = []
        var c = 0, k = 0
        while c < commits.count || k < checkpoints.count {
            let commitTime = c < commits.count ? (commits[c]["time"] as? Double ?? 0) : -Double.infinity
            let checkpointTime = k < checkpoints.count ? (checkpoints[k]["time"] as? Double ?? 0) : -Double.infinity
            if c < commits.count && commitTime >= checkpointTime {
                merged.append(commits[c]); c += 1
            } else {
                merged.append(checkpoints[k]); k += 1
            }
        }
        return merged
    }

    /// Remembers the text Marker last wrote or loaded for `file`.
    static func recordLastKnown(_ text: String, file: String, root: URL) {
        let dir = directory(forFile: file, root: root)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? Data(text.utf8).write(to: dir.appendingPathComponent(lastKnownName), options: .atomic)
    }

    /// The last text Marker wrote or loaded, unless it is older than `maxAge`.
    static func lastKnown(file: String, root: URL, now: Date = Date()) -> String? {
        let url = directory(forFile: file, root: root).appendingPathComponent(lastKnownName)
        return isStale(url, now: now) ? nil : readText(url)
    }

    /// True when `url` is missing or was last written more than `maxAge` ago.
    static func isStale(_ url: URL, now: Date) -> Bool {
        guard let modified = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
        else { return true }
        return now.timeIntervalSince(modified) > maxAge
    }

    /// Runs as Marker opens `file`, before its page asks for history. If the
    /// disk differs from the last text Marker wrote or loaded, someone edited
    /// the file while Marker was closed: keep that as an Outside edit dated by
    /// the file's modification time. Returns whether it was kept.
    @discardableResult
    static func noteOpened(file: String, text: String, modified: Date, root: URL, now: Date = Date()) -> Bool {
        defer { recordLastKnown(text, file: file, root: root) }
        guard let last = lastKnown(file: file, root: root, now: now), last != text else { return false }
        return add(.outside, pre: last, post: text, time: modified, file: file, root: root, now: now) != nil
    }

    /// For a file git doesn't track, run after `noteOpened`: the text it was
    /// opened with, unless the newest kept state already has it.
    @discardableResult
    static func noteOpenedOutsideGit(file: String, text: String, root: URL, now: Date = Date()) -> Bool {
        return add(.opened, pre: nil, post: text, time: now, file: file, root: root, now: now) != nil
    }

    /// Applies the 30-day and 100-state limits to every file's folder, also
    /// those of files Marker hasn't opened since; empty folders go.
    static func pruneAll(root: URL, now: Date = Date()) {
        let fm = FileManager.default
        for name in (try? fm.contentsOfDirectory(atPath: root.path)) ?? [] {
            let dir = root.appendingPathComponent(name, isDirectory: true)
            if let index = index(in: dir) {
                try? save(prune(index.checkpoints, now: now), file: index.path, in: dir)
            }
            let last = dir.appendingPathComponent(lastKnownName)
            if fm.fileExists(atPath: last.path), isStale(last, now: now) {
                try? fm.removeItem(at: last)
            }
            let left = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
            if left.isEmpty || (left == ["index.json"] && (index(in: dir)?.checkpoints.isEmpty ?? true)) {
                try? fm.removeItem(at: dir)
            }
        }
    }
}

// MARK: - MarkerUser

enum MarkerUser {
    /// The name the user's comments are signed with: the first word of the
    /// Mac account's full name ("Ada Lovelace" signs as "Ada").
    /// `split` drops empty pieces, so a blank full name falls back to the login name.
    static let commentAuthor: String =
        NSFullUserName().split(separator: " ").first.map(String.init) ?? NSUserName()
}

// MARK: - MarkerDocumentFonts

/// The font each document is shown in, kept in UserDefaults by standardized
/// path. System is the default and is never stored.
enum MarkerDocumentFonts {
    static let key = "documentFonts"
    static let fonts: Set<String> = ["system", "serif", "anthropic"]
    static let system = "system"

    static func font(forFile file: String?, defaults: UserDefaults = .standard) -> String {
        guard let file = file,
              let font = defaults.dictionary(forKey: key)?[URL(fileURLWithPath: file).standardizedFileURL.path] as? String,
              fonts.contains(font) else { return system }
        return font
    }

    static func setFont(_ font: String, forFile file: String, defaults: UserDefaults = .standard) {
        guard fonts.contains(font) else { return }
        var stored = defaults.dictionary(forKey: key) ?? [:]
        stored[URL(fileURLWithPath: file).standardizedFileURL.path] = font == system ? nil : font
        defaults.set(stored, forKey: key)
    }

    /// After Save As: the font belongs to the document's new path only.
    static func moveFont(_ font: String, from oldFile: String?, to newFile: String, defaults: UserDefaults = .standard) {
        if let oldFile = oldFile { setFont(system, forFile: oldFile, defaults: defaults) }
        setFont(font, forFile: newFile, defaults: defaults)
    }

    /// Drops the entries of files that no longer exist (run at launch).
    static func pruneMissing(defaults: UserDefaults = .standard) {
        guard let stored = defaults.dictionary(forKey: key) else { return }
        let kept = stored.filter { FileManager.default.fileExists(atPath: $0.key) }
        if kept.count != stored.count { defaults.set(kept, forKey: key) }
    }
}

// MARK: - CotypistListTab

/// Cotypist, a third-party autocomplete app, takes Tab to accept its grey
/// suggestion: its event tap swallows the Tab, which never reaches Marker,
/// and it then posts the accepted word from its own process as key events
/// carrying Unicode text (keyCode 49 in a 17 Nov 2026 event trace). On an empty list
/// item ("- ", "2. ") Tab should indent instead, so Marker drops that
/// insertion, and the rest of its burst, and indents. A correction (Cotypist's
/// backspaces, then the corrected ending) and every other line pass untouched.
struct CotypistListTab {
    static let bundleIdentifier = "app.cotypist.Cotypist"
    /// One acceptance's packets arrive within a few milliseconds.
    static let burst: TimeInterval = 0.3
    static let backspaceKeyCode: UInt16 = 51

    enum Action: Equatable { case pass, drop, indent }

    private var indentedAt = -TimeInterval.infinity
    private var correctedAt = -TimeInterval.infinity

    /// Text a key event inserts: no control characters, no function keys.
    static func isText(_ characters: String) -> Bool {
        !characters.isEmpty && characters.unicodeScalars.allSatisfy { scalar in
            !CharacterSet.controlCharacters.contains(scalar) && !(0xF700...0xF8FF).contains(scalar.value)
        }
    }

    /// What to do with a key event Cotypist sent (without Command, Control or Option).
    mutating func action(keyDown: Bool, keyCode: UInt16, characters: String, time: TimeInterval,
                         onEmptyListItem: Bool, composing: Bool) -> Action {
        if keyCode == Self.backspaceKeyCode {
            if keyDown { correctedAt = time }
            return .pass
        }
        guard Self.isText(characters) else { return .pass }
        if time - indentedAt < Self.burst { return .drop }
        guard keyDown, onEmptyListItem, !composing, time - correctedAt >= Self.burst else { return .pass }
        indentedAt = time
        return .indent
    }
}

// MARK: - MarkerWebView

final class MarkerWebView: WKWebView {
    /// The page reports whether the caret is on an empty list item (`emptyListItem`).
    var caretOnEmptyListItem = false
    private var cotypistListTab = CotypistListTab()
    /// Which event-source processes are Cotypist, so each pid is looked up once.
    private var cotypistSources: [pid_t: Bool] = [:]

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if routeAppCommand(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if routeAppCommand(event) || takeCotypistListTab(event) {
            return
        }
        super.keyDown(with: event)
    }

    override func keyUp(with event: NSEvent) {
        if takeCotypistListTab(event) {
            return
        }
        super.keyUp(with: event)
    }

    /// True when Marker took the event: Cotypist accepting a suggestion on an
    /// empty list item becomes Tab's indent (see CotypistListTab).
    private func takeCotypistListTab(_ event: NSEvent) -> Bool {
        guard event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
              let source = event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID),
              source > 0, source <= Int64(Int32.max) else { return false }
        let pid = pid_t(source)
        if cotypistSources[pid] == nil {
            cotypistSources[pid] = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == CotypistListTab.bundleIdentifier
        }
        guard cotypistSources[pid] == true else { return false }
        let action = cotypistListTab.action(
            keyDown: event.type == .keyDown, keyCode: event.keyCode, characters: event.characters ?? "",
            time: event.timestamp, onEmptyListItem: caretOnEmptyListItem,
            composing: (self as NSView as? NSTextInputClient)?.hasMarkedText() ?? false)
        switch action {
        case .pass:
            return false
        case .drop:
            return true
        case .indent:
            callAsyncJavaScript("window.marker.indentListItem?.()", arguments: [:], in: nil, in: .page, completionHandler: nil)
            return true
        }
    }

    private func routeAppCommand(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown,
              let key = event.charactersIgnoringModifiers?.lowercased() else {
            return false
        }

        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard flags.contains(.command),
              !flags.contains(.option),
              !flags.contains(.control) else {
            return false
        }

        let target = AppDelegate.shared
        switch (key, flags.contains(.shift)) {
        case ("n", false):
            return NSApp.sendAction(#selector(AppDelegate.newDocument(_:)), to: target, from: self)
        case ("o", false):
            return NSApp.sendAction(#selector(AppDelegate.openDocument(_:)), to: target, from: self)
        case ("s", false):
            return NSApp.sendAction(#selector(AppDelegate.saveDocument(_:)), to: target, from: self)
        case ("s", true):
            return NSApp.sendAction(#selector(AppDelegate.saveDocumentAs(_:)), to: target, from: self)
        case ("w", false):
            return NSApp.sendAction(#selector(AppDelegate.closeDocument(_:)), to: target, from: self)
        case ("r", false):
            return NSApp.sendAction(#selector(AppDelegate.reloadPage(_:)), to: target, from: self)
        default:
            return false
        }
    }
}

// MARK: - DocumentWindow

class DocumentWindow: NSObject, WKScriptMessageHandler, WKScriptMessageHandlerWithReply,
                      WKNavigationDelegate, NSWindowDelegate {
    static let documentTabbingIdentifier = "com.marker.document"

    let window: NSWindow
    let webView: WKWebView
    var filePath: String?
    var fileWatcher: DispatchSourceFileSystemObject?
    /// Bumped by stopFileWatcher, so a pending look for a missing file stops.
    var watcherGeneration = 0
    var reloadCheckScheduled = false
    var lastSavedContent: String = ""
    /// The text Marker last wrote to or read from `filePath`. The disk holding
    /// it, or an autosave still on its way there, is Marker's own doing and
    /// not an outside edit.
    var lastPersistedContent: String?
    /// Autosaves handed to `saveQueue` that have not finished yet.
    var writesInFlight: [String] = []
    /// The file's line break. The page always sends "\n"; a file written
    /// with "\r\n" throughout is saved with "\r\n" again.
    var lineBreak = "\n"
    var pendingSave: DispatchWorkItem?
    let saveQueue = DispatchQueue(label: "com.marker.document-save", qos: .userInitiated)
    var saveRevision = 0
    var pageLoaded = false
    var isClosing = false
    /// The page's font ("system", "serif" or "anthropic"), stored per file once the document has a path.
    var font = "system"
    /// The page shows the raw file (the rail's Source button); kept across a reload, checked in View > Source.
    var sourceView = false
    var isStamping = false
    /// The file's path in each listed commit (it may have been renamed), for text(git:<sha>).
    var commitPaths: [String: String] = [:]

    init(filePath: String? = nil, initialContent: String = "") {
        self.filePath = filePath
        self.lastSavedContent = initialContent

        // Window
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 700),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.tabbingMode = .preferred
        window.tabbingIdentifier = DocumentWindow.documentTabbingIdentifier
        // NSWindow defaults to isReleasedWhenClosed=true, which double-releases
        // an ARC-managed window on any close() path.
        window.isReleasedWhenClosed = false
        window.center()

        // WKWebView
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        webView = MarkerWebView(frame: .zero, configuration: config)
        window.contentView = webView

        super.init()

        config.userContentController.add(self, name: "editor")
        // History requests are answered: `await messageHandlers.history.postMessage({op})`.
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "history")
        font = MarkerDocumentFonts.font(forFile: filePath)
        if let filePath = filePath {
            noteOpened(filePath)
        }
        webView.navigationDelegate = self
        window.delegate = self
        // The red X invokes AppKit's NSWindow.__close directly (not
        // performClose:), so retarget it: multi-tab windows confirm and close
        // all tabs; a lone tab closes like Cmd+W.
        if let closeButton = window.standardWindowButton(.closeButton) {
            closeButton.target = self
            closeButton.action = #selector(closeButtonClicked(_:))
        }
        updateWindowTitle()

        // Load index.html from Resources
        let bundle = Bundle.main
        if let htmlURL = bundle.url(forResource: "index", withExtension: "html") {
            // Allow read access to the entire filesystem so relative images in .md files work
            webView.loadFileURL(htmlURL, allowingReadAccessTo: URL(fileURLWithPath: "/"))
        }

        // AppKit auto-tabs a new document into the frontmost group as it is
        // ordered in. Past the width the tab bar can show at full size it
        // stacks the oldest tabs into 0-40pt slivers that swallow clicks and
        // can't be grabbed to drag out (see TabBarMetrics), so a document that
        // would overflow the group starts its own window instead.
        let tabHost = DocumentWindow.autoTabHostWindow()
        let joinsHostGroup = DocumentWindow.tabGroupHasRoomForAnotherTab(tabHost)
        window.tabbingMode = joinsHostGroup ? .preferred : .disallowed
        if !joinsHostGroup, let tabHost = tabHost {
            // Cascade off the full window so the spill reads as a new window
            // rather than a tab that silently vanished under the old one.
            window.setFrameTopLeftPoint(
                NSPoint(x: tabHost.frame.minX + 24, y: tabHost.frame.maxY - 24)
            )
        }

        window.makeKeyAndOrderFront(nil)

        // Auto-tabbing is decided while the window is ordered in. Restore the
        // preferred mode straight afterwards so the user can still drag this
        // window into a tab bar, or use Window > Merge All Windows: the cap
        // governs automatic placement only, never an explicit user action.
        DispatchQueue.main.async { [weak self] in
            self?.window.tabbingMode = .preferred
        }
    }

    /// The window AppKit would auto-tab a newly ordered-in document into.
    /// `keyWindow`/`mainWindow` are both nil while the app is inactive — which
    /// is the normal case for `open -g -a Marker file.md` — so fall back to the
    /// frontmost visible document window.
    static func autoTabHostWindow() -> NSWindow? {
        func isDocumentWindow(_ candidate: NSWindow) -> Bool {
            return candidate.tabbingIdentifier == documentTabbingIdentifier
        }
        if let key = NSApp.keyWindow, isDocumentWindow(key) { return key }
        if let main = NSApp.mainWindow, isDocumentWindow(main) { return main }
        return NSApp.orderedWindows.first { $0.isVisible && isDocumentWindow($0) }
    }

    /// True when `host`'s tab group can take one more tab without AppKit
    /// compressing the bar's oldest tabs into unclickable slivers.
    static func tabGroupHasRoomForAnotherTab(_ host: NSWindow?) -> Bool {
        guard let host = host, host.isVisible else { return true }
        let tabCount = host.tabGroup?.windows.count ?? 1
        return tabCount < TabBarMetrics.maxTabs(forWindowWidth: host.frame.width)
    }

    func focus(activate: Bool = false) {
        if let tabGroup = window.tabGroup {
            tabGroup.selectedWindow = window
        }
        window.makeKeyAndOrderFront(nil)
        if activate {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    /// Close this tab through the safe path. Never calls performClose: on
    /// macOS 26 performClose performs a click on the (retargeted) close
    /// button — re-entering closeButtonClicked — and AppKit's __close must
    /// not run for these windows anyway.
    /// `completion` gets whether the tab closed (false: Cancel, a failed save, or a sheet in the way).
    func requestClose(_ completion: ((Bool) -> Void)? = nil) {
        guard !isClosing else { completion?(true); return }
        guard window.attachedSheet == nil else { completion?(false); return }
        prepareToClose { [weak self] allowed in
            if allowed { self?.closeDetachedFromTabGroup() }
            completion?(self?.isClosing ?? true)
        }
    }

    // Red X (title-bar close button, retargeted in init). One click closes
    // the whole window: with multiple tabs, confirm first, then close every
    // tab through the safe detach path; a lone tab closes like Cmd+W.
    @objc private func closeButtonClicked(_ sender: Any?) {
        let tabCount = window.tabGroup?.windows.count ?? 1
        if tabCount > 1 {
            confirmCloseAllTabs(count: tabCount)
        } else {
            requestClose()
        }
    }

    private func confirmCloseAllTabs(count: Int) {
        let alert = NSAlert()
        alert.messageText = "Close all \(count) tabs?"
        alert.informativeText = "Every tab in this window will close."
        alert.addButton(withTitle: "Close All Tabs")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertFirstButtonReturn, let self = self else { return }
            self.closeAllTabsWhenSheetDetaches()
        }
    }

    private func closeAllTabsWhenSheetDetaches() {
        // The completion handler runs while the confirmation sheet is still
        // attached; tearing this window down (or presenting a dirty scratch
        // tab's save prompt on it) misbehaves until the sheet detaches.
        guard window.attachedSheet == nil else {
            DispatchQueue.main.async { [weak self] in self?.closeAllTabsWhenSheetDetaches() }
            return
        }
        AppDelegate.shared.closeAllTabs(in: window)
    }

    // MARK: Navigation delegate — page loaded

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        loadFileContent()
        if filePath != nil {
            startFileWatcher()
        }
    }

    /// The page is gone (a WebKit crash, or macOS reclaiming memory) and every
    /// call into it now fails, which blocked Save, Close and Quit for good.
    /// Swift holds the last text the page sent: work from that, save it, and
    /// load the page again from it. (A table cell's unsent draft is lost.)
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        pageLoaded = false
        guard !isClosing else { return }
        // A failed save keeps the text here, so don't reload over it from disk.
        guard flushPendingSave() else { return }
        stopFileWatcher()
        webView.reload()
    }

    // MARK: Load file content into editor

    private func loadFileContent() {
        let content: String
        if let filePath = filePath {
            do {
                content = try String(contentsOfFile: filePath, encoding: .utf8)
            } catch {
                presentOpenError(error)
                return
            }
        } else {
            content = lastSavedContent
        }
        lastSavedContent = content
        lineBreak = Self.lineBreak(of: content) ?? lineBreak
        if let filePath = filePath {
            lastPersistedContent = content
            rememberText(content, file: filePath)
        }

        let dirURL = documentDirectoryURL()
        let baseUri = dirURL.absoluteString

        // Use callAsyncJavaScript to avoid string escaping issues
        webView.callAsyncJavaScript(
            "window.marker.loadFile(content, baseUri, options)",
            arguments: ["content": content, "baseUri": baseUri,
                        "options": ["font": font, "source": sourceView, "author": MarkerUser.commentAuthor]],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    // MARK: History: stamps, git history and checkpoints

    private static let untitledReason = "Save the document first, then it can be stamped."

    /// Answers the page's HistoryHost (src/macos/history-host.ts). Git and
    /// checkpoint work runs off the main thread; replies come back on it.
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let reply = { (value: Any?) in replyHandler(value ?? NSNull(), nil) }
        let body = message.body as? [String: Any]
        switch message.frameInfo.isMainFrame ? body?["op"] as? String : nil {
        case "status":
            guard let file = filePath else { reply(["git": "none", "reason": Self.untitledReason]); return }
            Self.inBackground({ MarkerGit.status(forFile: file) }, then: reply)
        case "list":
            listHistory(reply)
        case "text":
            guard let id = body?["id"] as? String, let file = filePath else { reply(nil); return }
            if id.hasPrefix("cp:") {
                Self.inBackground(on: MarkerCheckpoints.queue, {
                    MarkerCheckpoints.text(id, file: file, root: MarkerCheckpoints.defaultRoot)
                }, then: reply)
            } else if id.hasPrefix("git:") {
                let sha = String(id.dropFirst(4))
                let knownPath = commitPaths[sha]
                Self.inBackground({ MarkerGit.text(atCommit: sha, file: file, knownPath: knownPath) }, then: reply)
            } else {
                reply(nil)
            }
        case "stamp":
            stamp(reply)
        default:
            replyHandler(nil, "Marker did not understand the history request.")
        }
    }

    /// Runs `work` on `queue`, then `completion` with its result on the main thread.
    private static func inBackground<T>(on queue: DispatchQueue = .global(qos: .userInitiated),
                                        _ work: @escaping () -> T, then completion: @escaping (T) -> Void) {
        queue.async {
            let result = work()
            DispatchQueue.main.async { completion(result) }
        }
    }

    /// Commits and checkpoints, newest first.
    private func listHistory(_ reply: @escaping (Any?) -> Void) {
        guard let file = filePath else { reply([Any]()); return }
        Self.inBackground({ () -> ([MarkerGit.Commit], [[String: Any]]) in
            let commits = MarkerGit.history(forFile: file)
            // Through the queue, so a checkpoint noted at open is listed.
            let checkpoints = MarkerCheckpoints.queue.sync {
                MarkerCheckpoints.versions(forFile: file, root: MarkerCheckpoints.defaultRoot)
            }
            return (commits, checkpoints)
        }, then: { [weak self] commits, checkpoints in
            for commit in commits { self?.commitPaths[commit.sha] = commit.path }
            reply(MarkerCheckpoints.interleave(commits.map(\.payload), checkpoints))
        })
    }

    /// Saves the editor's latest text, then commits this file alone.
    private func stamp(_ reply: @escaping (Any?) -> Void) {
        func failure(_ error: String) { reply(["ok": false, "error": error]) }
        guard filePath != nil else { failure(Self.untitledReason); return }
        guard !isStamping else { failure("A stamp is already in progress."); return }
        isStamping = true
        // Commit what the editor shows: flush a table cell being typed in and
        // the debounced autosave, so the file on disk is the latest text.
        withCurrentEditorContent { [weak self] ready in
            guard let self = self else { failure("The document was closed."); return }
            guard ready, let file = self.filePath, self.flushPendingSave() else {
                self.isStamping = false
                failure("Marker could not save the file, so it was not stamped.")
                return
            }
            Self.inBackground({ MarkerGit.stamp(file: file) }, then: { result in
                self.isStamping = false
                reply(result)
                if result["ok"] as? Bool == true { self.notifyHistoryChanged() }
            })
        }
    }

    /// Tells the page that list() or status() may have changed.
    private func notifyHistoryChanged() {
        guard pageLoaded, !isClosing else { return }
        webView.callAsyncJavaScript("window.marker.historyChanged?.()", arguments: [:], in: nil, in: .page, completionHandler: nil)
    }

    /// Runs `work` on the checkpoint queue and tells the page if it kept a checkpoint.
    private func keepCheckpoint(_ work: @escaping (URL) -> Bool) {
        Self.inBackground(on: MarkerCheckpoints.queue, { work(MarkerCheckpoints.defaultRoot) }, then: { [weak self] kept in
            if kept { self?.notifyHistoryChanged() }
        })
    }

    /// Before the page asks for history: an edit made while Marker was closed
    /// becomes an Outside edit, and a file git doesn't track gets an Opened state.
    private func noteOpened(_ file: String) {
        keepCheckpoint { [weak self] root in
            guard let text = try? String(contentsOfFile: file, encoding: .utf8) else { return false }
            // Git stays off the checkpoint queue, which saves and list() wait on;
            // the Opened state follows once git has answered.
            DispatchQueue.global(qos: .utility).async {
                guard !MarkerGit.isTracked(file: file) else { return }
                self?.keepCheckpoint { root in MarkerCheckpoints.noteOpenedOutsideGit(file: file, text: text, root: root) }
            }
            let modified = (try? FileManager.default.attributesOfItem(atPath: file))?[.modificationDate] as? Date
            return MarkerCheckpoints.noteOpened(file: file, text: text, modified: modified ?? Date(), root: root)
        }
    }

    /// Keeps both sides of an outside write, so Changes can show who made it.
    private func keepOutsideEdit(before: String, after: String, file: String) {
        keepCheckpoint { root in
            defer { MarkerCheckpoints.recordLastKnown(after, file: file, root: root) }
            return MarkerCheckpoints.add(.outside, pre: before, post: after, file: file, root: root) != nil
        }
    }

    /// Records the text Marker just wrote or loaded, so the next open can tell
    /// whether someone else changed the file in between.
    func rememberText(_ text: String, file: String) {
        MarkerCheckpoints.queue.async {
            MarkerCheckpoints.recordLastKnown(text, file: file, root: MarkerCheckpoints.defaultRoot)
        }
    }

    func runRail(_ id: String) {
        guard pageLoaded else { return }
        webView.callAsyncJavaScript("window.marker.runRail(id)", arguments: ["id": id], in: nil, in: .page, completionHandler: nil)
    }

    private func setFont(_ newFont: String) {
        guard MarkerDocumentFonts.fonts.contains(newFont) else { return }
        font = newFont
        // Untitled documents stay unstored until Save As gives them a path.
        if let filePath = filePath {
            MarkerDocumentFonts.setFont(newFont, forFile: filePath)
        }
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController,
                              didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }

        switch type {
        case "save":
            guard let content = body["content"] as? String else { return }
            saveFile(content: content)
        case "openLink":
            guard let urlString = body["url"] as? String else { return }
            openLink(urlString)
        case "pasteImage":
            guard let imageData = body["imageData"] as? String,
                  let filename = body["filename"] as? String else { return }
            saveImageData(base64Data: imageData, filename: filename)
        case "pasteImagePath":
            guard let sourcePath = body["sourcePath"] as? String else { return }
            copyImageFromPath(sourcePath: sourcePath)
        case "wordCount":
            guard let visible = body["visible"] as? Bool else { return }
            AppDelegate.shared.wordCountVisible = visible
        case "font":
            guard let font = body["font"] as? String else { return }
            setFont(font)
        case "sourceView":
            guard let on = body["on"] as? Bool else { return }
            sourceView = on
        case "emptyListItem":
            guard let on = body["on"] as? Bool else { return }
            (webView as? MarkerWebView)?.caretOnEmptyListItem = on
        default:
            break
        }
    }

    private static let unsafeLinkSchemes: Set<String> = ["javascript", "data", "vbscript"]

    private func openLink(_ string: String) {
        guard let url = Self.resolveURL(
            string,
            baseDirectory: documentDirectoryURL(),
            currentFilePath: filePath
        ) else { return }
        NSWorkspace.shared.open(url)
    }

    /// Build a URL from a markdown link target. Unsafe script/data schemes are
    /// blocked as defense-in-depth; relative markdown links resolve against the
    /// current document directory so `[note](other.md)` works in Marker.
    static func resolveURL(_ string: String, baseDirectory: URL? = nil, currentFilePath: String? = nil) -> URL? {
        let target = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return nil }

        if let url = URL(string: target), let scheme = url.scheme {
            return unsafeLinkSchemes.contains(scheme.lowercased()) ? nil : url
        }

        if let encoded = target.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed),
           let url = URL(string: encoded),
           let scheme = url.scheme {
            return unsafeLinkSchemes.contains(scheme.lowercased()) ? nil : url
        }

        guard let baseDirectory = baseDirectory else { return nil }
        return resolveFileURL(target, baseDirectory: baseDirectory, currentFilePath: currentFilePath)
    }

    private static func resolveFileURL(_ target: String, baseDirectory: URL, currentFilePath: String?) -> URL? {
        let parts = splitFragment(target)
        let rawPath = parts.path
        let path = (rawPath.removingPercentEncoding ?? rawPath)
        let fileURL: URL

        if path.isEmpty {
            guard let currentFilePath = currentFilePath else { return nil }
            fileURL = URL(fileURLWithPath: currentFilePath)
        } else {
            let expandedPath = NSString(string: path).expandingTildeInPath
            if expandedPath.hasPrefix("/") {
                fileURL = URL(fileURLWithPath: expandedPath)
            } else {
                fileURL = baseDirectory.appendingPathComponent(expandedPath)
            }
        }

        guard let fragment = parts.fragment else {
            return fileURL.standardizedFileURL
        }

        var components = URLComponents(url: fileURL.standardizedFileURL, resolvingAgainstBaseURL: false)
        components?.fragment = fragment
        return components?.url ?? fileURL.standardizedFileURL
    }

    private static func splitFragment(_ target: String) -> (path: String, fragment: String?) {
        guard let hash = target.firstIndex(of: "#") else {
            return (target, nil)
        }
        let path = String(target[..<hash])
        let fragmentStart = target.index(after: hash)
        return (path, String(target[fragmentStart...]))
    }

    // MARK: Image paste support

    private func saveImageData(base64Data: String, filename: String) {
        guard let docDir = documentDirectoryForWriting() else {
            showSavePanel { [weak self] saved in
                guard saved else { return }
                self?.saveImageData(base64Data: base64Data, filename: filename)
            }
            return
        }

        guard let safeFilename = sanitizedImageFilename(filename) else {
            presentImageError(message: "The pasted image filename was not valid.")
            return
        }

        guard let data = Data(base64Encoded: base64Data) else {
            presentImageError(message: "The pasted image data was not valid.")
            return
        }

        do {
            let imagesDir = try imagesDirectory(in: docDir)
            let imageURL = Self.unusedImageURL(filename: safeFilename, in: imagesDir)
            try data.write(to: imageURL, options: .withoutOverwriting)
            insertImage(path: "images/\(imageURL.lastPathComponent)")
        } catch {
            presentImageError(error)
            return
        }
    }

    private func copyImageFromPath(sourcePath: String) {
        guard let docDir = documentDirectoryForWriting() else {
            showSavePanel { [weak self] saved in
                guard saved else { return }
                self?.copyImageFromPath(sourcePath: sourcePath)
            }
            return
        }
        let sourceURL = sourceURLForImagePath(sourcePath)
        guard let filename = sanitizedImageFilename(sourceURL.lastPathComponent) else {
            presentImageError(message: "The pasted image path did not include a filename.")
            return
        }

        let fm = FileManager.default
        do {
            let imagesDir = try imagesDirectory(in: docDir)
            let originalURL = imagesDir.appendingPathComponent(filename)
            let isAlreadyLocal = sourceURL.resolvingSymlinksInPath() == originalURL.resolvingSymlinksInPath()
            let destURL = isAlreadyLocal ? originalURL : Self.unusedImageURL(filename: filename, in: imagesDir)
            if !isAlreadyLocal {
                try fm.copyItem(at: sourceURL, to: destURL)
            }
            insertImage(path: "images/\(destURL.lastPathComponent)")
        } catch {
            presentImageError(error)
            return
        }
    }

    static func unusedImageURL(filename: String, in directory: URL) -> URL {
        let original = directory.appendingPathComponent(filename)
        let stem = original.deletingPathExtension().lastPathComponent
        let ext = original.pathExtension
        var candidate = original
        var suffix = 2
        while FileManager.default.fileExists(atPath: candidate.path) {
            let name = "\(stem)-\(suffix)" + (ext.isEmpty ? "" : ".\(ext)")
            candidate = directory.appendingPathComponent(name)
            suffix += 1
        }
        return candidate
    }

    private func sourceURLForImagePath(_ sourcePath: String) -> URL {
        let trimmed = sourcePath.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: trimmed), url.isFileURL {
            return url
        }
        let expandedPath = NSString(string: trimmed).expandingTildeInPath
        return URL(fileURLWithPath: expandedPath)
    }

    private func sanitizedImageFilename(_ filename: String) -> String? {
        let safeFilename = URL(fileURLWithPath: filename).lastPathComponent
        return safeFilename.isEmpty || safeFilename == "." || safeFilename == ".." ? nil : safeFilename
    }

    private func imagesDirectory(in documentDirectory: URL) throws -> URL {
        let imagesDir = documentDirectory.appendingPathComponent("images")
        let fm = FileManager.default
        if !fm.fileExists(atPath: imagesDir.path) {
            try fm.createDirectory(at: imagesDir, withIntermediateDirectories: true)
        }
        return imagesDir
    }

    private func insertImage(path: String) {
        webView.callAsyncJavaScript(
            "window.marker.insertImage(path)",
            arguments: ["path": path],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    // MARK: File save (debounced — 300ms, always saves latest content)

    /// "\r\n" for a text that uses only "\r\n", "\n" for any other text with
    /// a line break, nil for a text without one (as the embed judges it).
    static func lineBreak(of text: String) -> String? {
        let scalars = text.unicodeScalars
        guard scalars.contains("\n") || scalars.contains("\r") else { return nil }
        let rest = text.replacingOccurrences(of: "\r\n", with: "")
        return rest.unicodeScalars.contains("\n") || rest.unicodeScalars.contains("\r") ? "\n" : "\r\n"
    }

    private func saveFile(content: String) {
        lastSavedContent = lineBreak == "\n" ? content : content.replacingOccurrences(of: "\n", with: lineBreak)
        saveRevision += 1
        guard let filePath = filePath else {
            window.isDocumentEdited = true
            return
        }
        window.isDocumentEdited = true
        pendingSave?.cancel()

        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.pendingSave = nil
            let contentToSave = self.lastSavedContent
            let revision = self.saveRevision
            self.writesInFlight.append(contentToSave)

            self.saveQueue.async {
                let result = Result {
                    try contentToSave.write(toFile: filePath, atomically: true, encoding: .utf8)
                }
                if case .success = result {
                    self.rememberText(contentToSave, file: filePath)
                }
                DispatchQueue.main.async {
                    if let index = self.writesInFlight.firstIndex(of: contentToSave) {
                        self.writesInFlight.remove(at: index)
                    }
                    if case .success = result, self.filePath == filePath {
                        self.lastPersistedContent = contentToSave
                    }
                    // A newer edit, explicit save or Save As owns the dirty
                    // state now. An older completion must not clear it.
                    guard self.saveRevision == revision, self.filePath == filePath else { return }
                    switch result {
                    case .success:
                        self.window.isDocumentEdited = false
                    case .failure(let error):
                        self.window.isDocumentEdited = true
                        self.presentSaveError(error)
                    }
                }
            }
        }
        pendingSave = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: work)
    }

    /// Write the latest content synchronously and cancel the debounced save.
    /// Called on window close and app termination so an edit made within the
    /// 300 ms debounce window is not lost when the window/app goes away before
    /// the pending save fires.
    @discardableResult
    func flushPendingSave() -> Bool {
        guard let filePath = filePath, window.isDocumentEdited else { return true }
        pendingSave?.cancel()
        pendingSave = nil
        saveRevision += 1
        do {
            // Wait for earlier autosaves, then write the latest edit last.
            try saveQueue.sync {
                try lastSavedContent.write(toFile: filePath, atomically: true, encoding: .utf8)
            }
            lastPersistedContent = lastSavedContent
            rememberText(lastSavedContent, file: filePath)
            window.isDocumentEdited = false
            return true
        } catch {
            window.isDocumentEdited = true
            presentSaveError(error)
            return false
        }
    }

    func saveDocument(_ sender: Any?) {
        withCurrentEditorContent { [weak self] ready in
            guard ready, let self = self else { return }
            if self.filePath == nil {
                self.showSavePanel()
            } else {
                self.flushPendingSave()
            }
        }
    }

    func saveDocumentAs(_ sender: Any?) {
        withCurrentEditorContent { [weak self] ready in
            if ready { self?.showSavePanel() }
        }
    }

    func reloadEditor() {
        withCurrentEditorContent { [weak self] ready in
            guard ready, let self = self, self.flushPendingSave() else { return }
            self.stopFileWatcher()
            self.pageLoaded = false
            self.webView.reload()
        }
    }

    func toggleWordCount() {
        guard pageLoaded else { return }
        webView.callAsyncJavaScript("window.marker.toggleWordCount()", arguments: [:], in: nil, in: .page, completionHandler: nil)
    }

    private func withCurrentEditorContent(_ completion: @escaping (Bool) -> Void) {
        guard pageLoaded else { completion(true); return }
        webView.callAsyncJavaScript("return window.marker.flushEdits()", arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self = self, !self.isClosing else { completion(false); return }
            switch result {
            case .success(let value):
                if let content = value as? String,
                   content != self.lastSavedContent.replacingOccurrences(of: "\r\n", with: "\n") {
                    self.saveFile(content: content)
                }
                completion(true)
            case .failure(let error):
                self.presentSaveError(error)
                completion(false)
            }
        }
    }

    func prepareToClose(_ completion: @escaping (Bool) -> Void) {
        withCurrentEditorContent { [weak self] ready in
            guard ready, let self = self, self.window.attachedSheet == nil else {
                completion(false)
                return
            }
            if self.filePath == nil && self.window.isDocumentEdited {
                self.confirmUnsavedChanges(completion)
            } else {
                completion(self.flushPendingSave())
            }
        }
    }

    private func showSavePanel(completion: ((Bool) -> Void)? = nil) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        panel.nameFieldStringValue = suggestedSaveName()
        panel.allowedContentTypes = [
            UTType(filenameExtension: "md"),
            UTType(filenameExtension: "markdown"),
        ].compactMap { $0 }

        panel.beginSheetModal(for: window) { [self] response in
            guard response == .OK, let url = panel.url else {
                completion?(false)
                return
            }
            let saved = self.saveDocument(to: url)
            completion?(saved)
        }
    }

    private func saveDocument(to url: URL) -> Bool {
        let oldPath = filePath
        let resolvedPath = (url.path as NSString).resolvingSymlinksInPath

        if let existingWindow = AppDelegate.shared.existingWindow(forPath: resolvedPath, excluding: self) {
            presentSaveConflict(for: url, existingWindow: existingWindow)
            return false
        }

        pendingSave?.cancel()
        pendingSave = nil
        saveRevision += 1

        do {
            try saveQueue.sync {
                try lastSavedContent.write(toFile: resolvedPath, atomically: true, encoding: .utf8)
            }
        } catch {
            presentSaveError(error)
            return false
        }

        stopFileWatcher()
        filePath = resolvedPath
        lastPersistedContent = lastSavedContent
        rememberText(lastSavedContent, file: resolvedPath)
        // The font goes with the document (an untitled one's choice is stored now).
        MarkerDocumentFonts.moveFont(font, from: oldPath, to: resolvedPath)
        window.isDocumentEdited = false
        updateWindowTitle()
        updateEditorBaseUri()
        startFileWatcher()
        AppDelegate.shared.windowPathChanged(self, oldPath: oldPath, newPath: resolvedPath)
        // A new file means a new repository status and history; the old
        // commits' paths belong to the old file.
        commitPaths = [:]
        notifyHistoryChanged()
        return true
    }

    private func suggestedSaveName() -> String {
        if let filePath = filePath {
            return URL(fileURLWithPath: filePath).lastPathComponent
        }
        return "Untitled.md"
    }

    private func documentDirectoryURL() -> URL {
        if let filePath = filePath {
            return URL(fileURLWithPath: filePath).deletingLastPathComponent()
        }
        return FileManager.default.homeDirectoryForCurrentUser
    }

    private func documentDirectoryForWriting() -> URL? {
        guard let filePath = filePath else { return nil }
        return URL(fileURLWithPath: filePath).deletingLastPathComponent()
    }

    private func updateWindowTitle() {
        guard let filePath = filePath else {
            window.title = "Untitled"
            window.subtitle = "Unsaved"
            window.tab.title = "Untitled"
            window.representedURL = nil
            return
        }

        let fileURL = URL(fileURLWithPath: filePath)
        let title = fileURL.lastPathComponent
        window.title = title
        window.subtitle = fileURL.deletingLastPathComponent().path
        window.tab.title = title
        window.representedURL = fileURL
    }

    private func updateEditorBaseUri() {
        guard pageLoaded else { return }
        updateEditorContent(lastSavedContent)
    }

    private func updateEditorContent(_ content: String) {
        webView.callAsyncJavaScript(
            "window.marker.updateFromDisk(content, baseUri)",
            arguments: ["content": content, "baseUri": documentDirectoryURL().absoluteString],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func presentSaveError(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.messageText = "The document could not be saved."
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    private func presentOpenError(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.messageText = "The document could not be opened."
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    private func presentImageError(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.messageText = "The image could not be inserted."
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    private func presentImageError(message: String) {
        let alert = NSAlert()
        alert.messageText = "The image could not be inserted."
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    private func presentSaveConflict(for url: URL, existingWindow: DocumentWindow) {
        let alert = NSAlert()
        alert.messageText = "That document is already open."
        alert.informativeText = """
        Marker is already editing \(url.lastPathComponent). Use the existing window or choose a different filename.
        """
        alert.alertStyle = .warning
        alert.beginSheetModal(for: window) { _ in
            existingWindow.focus(activate: true)
        }
    }

    // MARK: File watcher

    private func startFileWatcher(attempt: Int = 0) {
        guard let filePath = filePath else { return }
        let fd = open(filePath, O_EVTONLY)
        guard fd >= 0 else {
            // Gone for now: a tool that moves the file away before writing the
            // new one, or a branch switch. Keep looking until it is back.
            retryFileWatcher(attempt: attempt)
            return
        }

        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .delete, .rename],
            queue: .main
        )

        source.setEventHandler { [weak self] in
            guard let self = self else { return }
            let event = source.data

            if event.contains(.delete) || event.contains(.rename) {
                // File was replaced (atomic write) — re-create watcher and reload content
                source.cancel()
                self.fileWatcher = nil
                self.startFileWatcher()
                // Atomic writes (e.g. from AI tools) don't fire .write on the new fd,
                // so reload content here after a small delay
                self.reloadIfChanged()
                return
            }

            self.reloadIfChanged()
        }

        source.setCancelHandler {
            // Close the fd THIS source owns, captured locally. When the watcher
            // is re-created after a rename/atomic write, a handler that closed a
            // shared/mutable fd field would close the NEW watcher's fd instead,
            // silently killing hot-reload after the first atomic write.
            close(fd)
        }

        fileWatcher = source
        source.resume()
    }

    /// Looks for the missing file again, soon at first and then every 2 s,
    /// until it is back or the watcher is stopped (close, Save As, reload).
    private func retryFileWatcher(attempt: Int) {
        let generation = watcherGeneration
        let delay = min(0.1 * Double(1 << min(attempt, 5)), 2.0)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.watcherGeneration == generation, self.fileWatcher == nil else { return }
            self.startFileWatcher(attempt: attempt + 1)
            if self.fileWatcher != nil { self.reloadIfChanged() }
        }
    }

    private func reloadIfChanged() {
        // One look per burst of events, a moment later so an atomic write has finished.
        guard !reloadCheckScheduled else { return }
        reloadCheckScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            guard let self = self else { return }
            self.reloadCheckScheduled = false
            // An autosave is still on its way to disk: look once it has landed.
            // (Events are never dropped: an outside write that lands during or
            // just after Marker's own save must still reach the editor.)
            guard self.writesInFlight.isEmpty else { self.reloadIfChanged(); return }
            guard let filePath = self.filePath,
                  let newContent = try? String(contentsOfFile: filePath, encoding: .utf8) else { return }
            // Marker's own write or read, or the text the editor already shows.
            guard newContent != self.lastPersistedContent, newContent != self.lastSavedContent else {
                self.lastPersistedContent = newContent
                return
            }
            self.keepOutsideEdit(before: self.lastSavedContent, after: newContent, file: filePath)
            self.lastSavedContent = newContent
            self.lastPersistedContent = newContent
            self.lineBreak = Self.lineBreak(of: newContent) ?? self.lineBreak

            self.updateEditorContent(newContent)
        }
    }

    private func stopFileWatcher() {
        watcherGeneration += 1
        fileWatcher?.cancel()
        fileWatcher = nil
    }

    func finishCloseCleanup() {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "editor")
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "history", contentWorld: .page)
        webView.navigationDelegate = nil
        window.delegate = nil
        // The close button's target is unsafe-unretained; don't leave it
        // pointing at a controller that is about to deallocate.
        window.standardWindowButton(.closeButton)?.target = nil
    }

    /// Close this document window without letting AppKit's `NSWindow.__close`
    /// run. On macOS 26, closing a window that has ever been part of a native
    /// tab group through __close over-releases tab-group state in the close
    /// animation (_NSWindowTransformAnimation) and crashes in objc_release on
    /// a later autorelease-pool drain. Detach from the tab group when tabbed,
    /// then hide and tear down manually.
    private func closeDetachedFromTabGroup() {
        guard !isClosing, flushPendingSave() else { return }
        if let tabGroup = window.tabGroup, tabGroup.windows.count > 1 {
            let tabWindows = tabGroup.windows
            let currentIndex = tabWindows.firstIndex(where: { $0 === window }) ?? 0
            let replacementIndex = currentIndex == 0 ? 1 : currentIndex - 1
            let replacementWindow = tabWindows[replacementIndex]
            tabGroup.selectedWindow = replacementWindow
            tabGroup.removeWindow(window)
            replacementWindow.makeKeyAndOrderFront(nil)
        }
        window.orderOut(nil)
        beginCloseTeardown()
    }

    private func beginCloseTeardown() {
        guard !isClosing else { return }
        isClosing = true
        stopFileWatcher()
        AppDelegate.shared.windowClosed(self)
    }

    // MARK: Window delegate

    private func confirmUnsavedChanges(_ completion: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Do you want to save this document?"
        alert.informativeText = "Your changes will be lost if you close it without saving."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Don't Save")
        alert.addButton(withTitle: "Cancel")
        // The sheet freezes the whole tab group, so put it where it can be
        // seen: on this tab, selected (Quit and Close All reach hidden tabs).
        if let tabGroup = window.tabGroup, tabGroup.selectedWindow !== window {
            tabGroup.selectedWindow = window
        }
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { completion(false); return }
            // AppKit invokes the callback before detaching the sheet. Wait
            // one turn before presenting Save As or continuing a quit.
            DispatchQueue.main.async {
                switch response {
                case .alertFirstButtonReturn:
                    self.showSavePanel(completion: completion)
                case .alertSecondButtonReturn:
                    completion(true)
                default:
                    completion(false)
                }
            }
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // Defensive: any residual AppKit-origin close must also use the safe
        // path — returning true would run __close (macOS 26 over-release
        // crash, see closeDetachedFromTabGroup).
        requestClose()
        return false
    }

    func windowWillClose(_ notification: Notification) {
        beginCloseTeardown()
    }

    // Handle Cmd+Click links opening in new window
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url {
            // Only the bundled editor may navigate inside the privileged
            // webview. Linked local HTML belongs in its default application;
            // loading it here would also give it the native save bridge.
            if Self.isEditorPage(url, shellURL: Bundle.main.url(forResource: "index", withExtension: "html")) {
                decisionHandler(.allow)
                return
            }
            openLink(url.absoluteString)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.cancel)
    }

    static func isEditorPage(_ url: URL, shellURL: URL?) -> Bool {
        guard let shellURL = shellURL, url.isFileURL else { return false }
        return url.standardizedFileURL.path == shellURL.standardizedFileURL.path
    }

    deinit {
        stopFileWatcher()
    }
}

// MARK: - AppDelegate

class AppDelegate: NSObject, NSApplicationDelegate {
    static var shared: AppDelegate!

    var openWindows: [String: DocumentWindow] = [:]
    var documentWindows: [ObjectIdentifier: DocumentWindow] = [:]
    var recentlyClosedWindows: [DocumentWindow] = []
    var launchScratchWindow: DocumentWindow?
    /// Whether the word count pill shows. Every tab shares the setting and
    /// reports each change, which titles View > Show/Hide Word Count.
    var wordCountVisible = false

    /// When AppKit last told us the app became active. Used to tell a
    /// user-initiated open apart from an agent's `open -g` (see
    /// `isUserInitiatedOpen`).
    private var lastActivation: Date = .distantPast

    /// How recently the app must have been activated for an incoming
    /// open-documents event to count as user-initiated. LaunchServices
    /// activates the app and delivers the odoc event back to back, so the gap
    /// is normally a few milliseconds; the slack covers a loaded machine.
    static let userOpenActivationWindow: TimeInterval = 1.0

    func applicationDidFinishLaunching(_ notification: Notification) {
        AppDelegate.shared = self
        MarkerCheckpoints.queue.async {
            MarkerCheckpoints.pruneAll(root: MarkerCheckpoints.defaultRoot)
            MarkerDocumentFonts.pruneMissing()
        }

        // Small delay to let application(_:open:) fire first if files were passed
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            if self.documentWindows.isEmpty {
                self.launchScratchWindow = self.createScratchDocument()
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        lastActivation = Date()
    }

    /// Two callers send Marker open-documents events and want opposite things:
    ///
    /// - AI agents run `open -g -a Marker file.md` and must NOT steal focus:
    ///   the file opens as a tab in the background, and if Marker happens to
    ///   be frontmost the user's selected tab stays selected.
    /// - Duncan opening a file himself (Finder double-click, Open With, drop on
    ///   the Dock icon, `open file.md` without `-g`) wants Marker in front with
    ///   that file's tab selected, even if the file was already open.
    ///
    /// The odoc Apple Event is identical in both cases (a plain bookmark; the
    /// sender is the transient `open` process, no launch flags), so the only
    /// signal is activation: LaunchServices activates the app immediately
    /// before delivering a user-initiated open (`applicationDidBecomeActive`
    /// fires a few ms ahead of `application(_:open:)`, also at launch), while
    /// `open -g` never activates. "Active, and activated within the last
    /// second" is therefore a user open; "active, but activated long ago" is
    /// an agent opening while Marker is already frontmost. (Measured 2026-08-28
    /// on macOS 26 with a probe app.)
    func isUserInitiatedOpen() -> Bool {
        return NSApp.isActive
            && Date().timeIntervalSince(lastActivation) < AppDelegate.userOpenActivationWindow
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let userInitiated = isUserInitiatedOpen()
        // Agent open while Marker is frontmost: keep the user's tab selected.
        let selectedDocument = (NSApp.isActive && !userInitiated) ? activeDocumentWindow() : nil
        removeLaunchScratchIfSafe()
        var lastOpened: DocumentWindow?
        for url in urls {
            guard url.isFileURL else { continue }
            lastOpened = openFile(path: url.path)
        }
        if userInitiated {
            lastOpened?.focus(activate: true)
        } else {
            selectedDocument?.focus()
        }
    }

    @discardableResult
    func openFile(path: String) -> DocumentWindow {
        // Resolve symlinks for consistent keying
        let resolvedPath = (path as NSString).resolvingSymlinksInPath

        if let existing = openWindows[resolvedPath] {
            existing.focus()
            return existing
        }

        let docWindow = DocumentWindow(filePath: resolvedPath)
        documentWindows[ObjectIdentifier(docWindow)] = docWindow
        openWindows[resolvedPath] = docWindow
        return docWindow
    }

    func windowClosed(_ docWindow: DocumentWindow) {
        documentWindows.removeValue(forKey: ObjectIdentifier(docWindow))
        if let filePath = docWindow.filePath,
           openWindows[filePath] === docWindow {
            openWindows.removeValue(forKey: filePath)
        }
        recentlyClosedWindows.append(docWindow)
        DispatchQueue.main.async { [weak self] in
            docWindow.finishCloseCleanup()
            self?.recentlyClosedWindows.removeAll { $0 === docWindow }
        }
    }

    func windowPathChanged(_ docWindow: DocumentWindow, oldPath: String?, newPath: String) {
        documentWindows[ObjectIdentifier(docWindow)] = docWindow
        if let oldPath = oldPath,
           openWindows[oldPath] === docWindow {
            openWindows.removeValue(forKey: oldPath)
        }
        openWindows[newPath] = docWindow
    }

    func existingWindow(forPath path: String, excluding docWindow: DocumentWindow) -> DocumentWindow? {
        guard let existing = openWindows[path], existing !== docWindow else {
            return nil
        }
        return existing
    }

    /// Close every tab in `window`'s tab group through each tab's normal
    /// close flow (safe detach path — never AppKit's crashing __close;
    /// untitled documents with edits still prompt individually).
    func closeAllTabs(in window: NSWindow) {
        let tabWindows = window.tabGroup?.windows ?? [window]
        let documents = tabWindows.compactMap { tabWindow in
            documentWindows.values.first(where: { $0.window === tabWindow })
        }
        // One tab at a time, as Quit does: a draft's save prompt is a sheet
        // that freezes the whole tab group, so prompts started together
        // overlapped on hidden tabs. Cancel leaves that tab and the rest open.
        AppDelegate.oneAtATime(documents, { document, next in document.requestClose(next) })
    }

    /// Runs `step` on each item in turn, starting the next only once the
    /// previous one finished with true; stops at the first false.
    /// `completion` gets whether every step went through.
    static func oneAtATime<T>(_ items: [T], _ step: @escaping (T, @escaping (Bool) -> Void) -> Void,
                              completion: ((Bool) -> Void)? = nil) {
        guard let first = items.first else { completion?(true); return }
        step(first) { ok in
            if ok {
                oneAtATime(Array(items.dropFirst()), step, completion: completion)
            } else {
                completion?(false)
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Ask about untitled drafts and stop on any failed save. Processing
        // one document at a time avoids overlapping sheets in a tab group.
        let documents = Array(documentWindows.values)
        DispatchQueue.main.async {
            self.prepareForTermination(documents, at: 0, application: sender)
        }
        return .terminateLater
    }

    private func prepareForTermination(_ documents: [DocumentWindow], at index: Int, application: NSApplication) {
        guard index < documents.count else {
            // The last saves queued their last-known records (and an outside
            // write its checkpoint): let them land, or the next open would
            // show Duncan's own last edit as an outside edit.
            MarkerCheckpoints.queue.sync {}
            application.reply(toApplicationShouldTerminate: true)
            return
        }
        documents[index].prepareToClose { allowed in
            if allowed {
                self.prepareForTermination(documents, at: index + 1, application: application)
            } else {
                application.reply(toApplicationShouldTerminate: false)
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            newDocument(nil)
        }
        return true
    }

    @objc func openDocument(_ sender: Any?) {
        showOpenDialog()
    }

    @objc func newDocument(_ sender: Any?) {
        _ = createScratchDocument()
        launchScratchWindow = nil
    }

    private func createScratchDocument() -> DocumentWindow {
        let docWindow = DocumentWindow()
        documentWindows[ObjectIdentifier(docWindow)] = docWindow
        NSApp.activate(ignoringOtherApps: true)
        return docWindow
    }

    private func removeLaunchScratchIfSafe() {
        guard let scratch = launchScratchWindow else { return }
        launchScratchWindow = nil
        guard documentWindows.count == 1,
              scratch.filePath == nil,
              scratch.lastSavedContent.isEmpty,
              !scratch.window.isDocumentEdited else {
            return
        }
        // The safe path, never AppKit's close: the scratch may have been in
        // a tab group (Cmd+O a file into it, close that file), and AppKit
        // closing such a window is the macOS 26 objc_release crash.
        scratch.requestClose()
    }

    @objc func saveDocument(_ sender: Any?) {
        activeDocumentWindow()?.saveDocument(sender)
    }

    @objc func saveDocumentAs(_ sender: Any?) {
        activeDocumentWindow()?.saveDocumentAs(sender)
    }

    @objc func closeDocument(_ sender: Any?) {
        activeDocumentWindow()?.requestClose()
    }

    @objc func reloadPage(_ sender: Any?) {
        activeDocumentWindow()?.reloadEditor()
    }

    @objc func toggleWordCount(_ sender: Any?) {
        activeDocumentWindow()?.toggleWordCount()
    }

    // File > Stamp and View > Contents, Comments and Changes run the rail's
    // buttons (the menu item's representedObject is the button id), so the
    // page shows the same animation, toast and panel as a click.
    @objc func runRailItem(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        activeDocumentWindow()?.runRail(id)
    }

    // Cmd+1...Cmd+8 select tabs 1..8; Cmd+9 selects the last tab (Safari/Chrome convention).
    // Menu item tag carries the 1-based index, or 9 for "last tab".
    @objc func selectTabByIndex(_ sender: NSMenuItem) {
        guard let keyWindow = NSApp.keyWindow,
              let tabGroup = keyWindow.tabGroup else { return }
        let windows = tabGroup.windows
        guard !windows.isEmpty else { return }

        let targetIndex = sender.tag == 9 ? windows.count - 1 : sender.tag - 1
        guard windows.indices.contains(targetIndex) else { return }
        tabGroup.selectedWindow = windows[targetIndex]
    }

    private func showOpenDialog() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [
            UTType(filenameExtension: "md"),
            UTType(filenameExtension: "markdown"),
        ].compactMap { $0 }
        panel.begin { response in
            if response == .OK {
                for url in panel.urls {
                    self.openFile(path: url.path)
                }
            }
        }
    }

    private func activeDocumentWindow() -> DocumentWindow? {
        guard let window = NSApp.keyWindow else { return nil }
        return documentWindows.values.first(where: { $0.window === window })
    }
}

extension AppDelegate: NSMenuItemValidation {
    /// Word count and the rail items need a document (Stamp a saved one);
    /// every other item stays enabled as before.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        switch menuItem.action {
        case #selector(toggleWordCount(_:)):
            menuItem.title = wordCountVisible ? "Hide Word Count" : "Show Word Count"
            return activeDocumentWindow() != nil
        case #selector(runRailItem(_:)):
            let id = menuItem.representedObject as? String
            let document = activeDocumentWindow()
            if id == "source" { menuItem.state = document?.sourceView == true ? .on : .off }
            guard let document = document else { return false }
            return id != "stamp" || document.filePath != nil
        default:
            return true
        }
    }
}

// MARK: - App setup

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate

// Menu bar
let menuBar = NSMenu()

// App menu
let appMenuItem = NSMenuItem()
menuBar.addItem(appMenuItem)
let appMenu = NSMenu()
appMenu.addItem(NSMenuItem(title: "About Marker", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""))
appMenu.addItem(NSMenuItem.separator())
appMenu.addItem(NSMenuItem(title: "Hide Marker", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
let hideOthersItem = NSMenuItem(title: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
hideOthersItem.keyEquivalentModifierMask = [.command, .option]
appMenu.addItem(hideOthersItem)
appMenu.addItem(NSMenuItem(title: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: ""))
appMenu.addItem(NSMenuItem.separator())
appMenu.addItem(NSMenuItem(title: "Quit Marker", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
appMenuItem.submenu = appMenu

// File menu
let fileMenuItem = NSMenuItem(title: "File", action: nil, keyEquivalent: "")
menuBar.addItem(fileMenuItem)
let fileMenu = NSMenu(title: "File")
fileMenu.addItem(NSMenuItem(title: "New Markdown Document", action: #selector(AppDelegate.newDocument(_:)), keyEquivalent: "n"))
fileMenu.addItem(NSMenuItem(title: "Open...", action: #selector(AppDelegate.openDocument(_:)), keyEquivalent: "o"))
fileMenu.addItem(NSMenuItem.separator())
fileMenu.addItem(NSMenuItem(title: "Save", action: #selector(AppDelegate.saveDocument(_:)), keyEquivalent: "s"))
let saveAsItem = NSMenuItem(title: "Save As...", action: #selector(AppDelegate.saveDocumentAs(_:)), keyEquivalent: "S")
saveAsItem.keyEquivalentModifierMask = [.command, .shift]
fileMenu.addItem(saveAsItem)
/// A menu item that runs the side rail's button `id` (Command+Option+`key` when given).
func railMenuItem(_ title: String, id: String, key: String = "") -> NSMenuItem {
    let item = NSMenuItem(title: title, action: #selector(AppDelegate.runRailItem(_:)), keyEquivalent: key)
    item.keyEquivalentModifierMask = [.command, .option]
    item.representedObject = id
    return item
}
// Commits this file alone as "Marker stamp: <filename>".
// No shortcut: Cmd+Option+S is Duncan's global screenshot key.
fileMenu.addItem(railMenuItem("Stamp", id: "stamp"))
fileMenu.addItem(NSMenuItem.separator())
fileMenu.addItem(NSMenuItem(title: "Close Window", action: #selector(AppDelegate.closeDocument(_:)), keyEquivalent: "w"))
fileMenuItem.submenu = fileMenu

// Edit menu
let editMenuItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
menuBar.addItem(editMenuItem)
let editMenu = NSMenu(title: "Edit")
editMenu.addItem(NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"))
editMenu.addItem(NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z"))
editMenu.addItem(NSMenuItem.separator())
editMenu.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
editMenu.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
editMenu.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
editMenu.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
editMenuItem.submenu = editMenu

// View menu
let viewMenuItem = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
menuBar.addItem(viewMenuItem)
let viewMenu = NSMenu(title: "View")
viewMenu.addItem(NSMenuItem(title: "Reload", action: #selector(AppDelegate.reloadPage(_:)), keyEquivalent: "r"))
viewMenu.addItem(NSMenuItem.separator())
// The editor sees Option+Shift+W first and handles it, so this equivalent mainly
// labels the item; it acts when the page has not taken the key.
let wordCountItem = NSMenuItem(title: "Show Word Count", action: #selector(AppDelegate.toggleWordCount(_:)), keyEquivalent: "W")
wordCountItem.keyEquivalentModifierMask = [.option, .shift]
viewMenu.addItem(wordCountItem)
viewMenu.addItem(NSMenuItem.separator())
// The rail's panels, for the keyboard. Command+Option+C is free in the page and the app.
viewMenu.addItem(railMenuItem("Contents", id: "contents"))
viewMenu.addItem(railMenuItem("Comments", id: "comments"))
viewMenu.addItem(railMenuItem("Changes", id: "changes", key: "c"))
// Command+Option+U, Safari's View Source. The page takes the key first and
// handles it, so this equivalent mainly labels the item, as Word Count's does.
viewMenu.addItem(railMenuItem("Source", id: "source", key: "u"))
// Command+T, the Mac's Show Fonts key. The page takes it first (and puts the
// keyboard in the picker), so this equivalent mainly labels the item.
let fontItem = NSMenuItem(title: "Font…", action: #selector(AppDelegate.runRailItem(_:)), keyEquivalent: "t")
fontItem.representedObject = "font"
viewMenu.addItem(fontItem)
viewMenuItem.submenu = viewMenu

// Window menu
let windowMenuItem = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
menuBar.addItem(windowMenuItem)
let windowMenu = NSMenu(title: "Window")
windowMenu.addItem(NSMenuItem(title: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m"))
windowMenu.addItem(NSMenuItem.separator())
// Cmd+1...Cmd+9 — switch to tab by index (Safari/Chrome convention; Cmd+9 = last tab)
for i in 1...9 {
    let title = i < 9 ? "Show Tab \(i)" : "Show Last Tab"
    let item = NSMenuItem(title: title, action: #selector(AppDelegate.selectTabByIndex(_:)), keyEquivalent: "\(i)")
    item.tag = i
    windowMenu.addItem(item)
}
windowMenuItem.submenu = windowMenu
app.windowsMenu = windowMenu

app.mainMenu = menuBar
app.run()
