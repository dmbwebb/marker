import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDeclaration, markerSwift } from './swift-source';

// Behavioural coverage of the history rail's native side. MarkerGit,
// MarkerCheckpoints and MarkerDocumentFonts are sliced out of the shipped
// MarkerApp.swift, compiled with a small driver, and run against throwaway
// git repositories and a throwaway checkpoint folder: real git, real files.

const DRIVER = String.raw`
func emit(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
}

func checkpointScenarios(root: URL) -> [String: Any] {
    var r: [String: Any] = [:]
    let day: TimeInterval = 24 * 60 * 60
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    let file = "/notes/x/../x/plan.md"

    r["dirName"] = MarkerCheckpoints.directory(forFile: file, root: root).lastPathComponent
    r["dirStandardized"] = MarkerCheckpoints.directory(forFile: file, root: root) == MarkerCheckpoints.directory(forFile: "/notes/x/plan.md", root: root)

    // Outside edit with both sides, then Opened states.
    let outside = MarkerCheckpoints.add(.outside, pre: "before", post: "after", time: t0, file: file, root: root, now: t0)!
    r["outsideId"] = outside.id
    r["indexWritten"] = FileManager.default.fileExists(atPath: MarkerCheckpoints.directory(forFile: file, root: root).appendingPathComponent("index.json").path)
    r["openedSameSkipped"] = MarkerCheckpoints.add(.opened, pre: nil, post: "after", time: t0.addingTimeInterval(1), file: file, root: root, now: t0) == nil
    let opened = MarkerCheckpoints.add(.opened, pre: nil, post: "newer", time: t0.addingTimeInterval(2), file: file, root: root, now: t0)
    r["openedKept"] = opened != nil
    r["versions"] = MarkerCheckpoints.versions(forFile: file, root: root, now: t0)
    r["postText"] = MarkerCheckpoints.text("cp:" + outside.id, file: file, root: root) ?? NSNull()
    r["preText"] = MarkerCheckpoints.text("cp:" + outside.id + ":pre", file: file, root: root) ?? NSNull()
    r["badIdsRejected"] = [
        "cp:../../etc/passwd", "cp:" + outside.id + ":post", "cp:", "cp:A/B", "git:" + outside.id, outside.id,
    ].allSatisfy { MarkerCheckpoints.text($0, file: file, root: root) == nil }

    // At most 100 per file: the oldest go, files and all.
    let busy = "/notes/busy.md"
    for i in 0..<105 {
        MarkerCheckpoints.add(.outside, pre: "pre \(i)", post: "post \(i)", time: t0.addingTimeInterval(Double(i)), file: busy, root: root, now: t0)
    }
    let busyDir = MarkerCheckpoints.directory(forFile: busy, root: root)
    let busyVersions = MarkerCheckpoints.versions(forFile: busy, root: root, now: t0)
    r["busyCount"] = busyVersions.count
    r["busyNewestText"] = MarkerCheckpoints.text(busyVersions.first!["id"] as! String, file: busy, root: root) ?? NSNull()
    r["busyOldestText"] = MarkerCheckpoints.text(busyVersions.last!["id"] as! String, file: busy, root: root) ?? NSNull()
    r["busyFiles"] = ((try? FileManager.default.contentsOfDirectory(atPath: busyDir.path)) ?? []).count

    // 30 days: an old state is dropped by the next write, and never listed.
    let aging = "/notes/aging.md"
    let old = MarkerCheckpoints.add(.outside, pre: "a", post: "b", time: t0, file: aging, root: root, now: t0)!
    r["oldListedAt29Days"] = MarkerCheckpoints.versions(forFile: aging, root: root, now: t0.addingTimeInterval(29 * day)).count
    r["oldListedAt31Days"] = MarkerCheckpoints.versions(forFile: aging, root: root, now: t0.addingTimeInterval(31 * day)).count
    let later = t0.addingTimeInterval(31 * day)
    MarkerCheckpoints.add(.outside, pre: "b", post: "c", time: later, file: aging, root: root, now: later)
    r["oldTextGone"] = MarkerCheckpoints.text("cp:" + old.id, file: aging, root: root) == nil
    r["tooOldNotKept"] = MarkerCheckpoints.add(.outside, pre: "x", post: "y", time: t0, file: aging, root: root, now: later) == nil

    // Interleaving keeps git's own commit order.
    let merged = MarkerCheckpoints.interleave(
        [["id": "g1", "time": 500.0], ["id": "g2", "time": 300.0], ["id": "g3", "time": 400.0]],
        [["id": "c1", "time": 450.0], ["id": "c2", "time": 350.0], ["id": "c3", "time": 100.0]]
    )
    r["interleaved"] = merged.map { $0["id"] as! String }

    // Contract v1.2: the last text Marker wrote or loaded, checked at open.
    // The record's age is its file's real modification time, so these use the real clock.
    let now = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))
    // DocumentWindow's order: the closed-edit check, then (outside git, once git has answered) Opened.
    func open(_ file: String, _ text: String, modified: Date, inGit: Bool, now: Date) -> Bool {
        let outside = MarkerCheckpoints.noteOpened(file: file, text: text, modified: modified, root: root, now: now)
        let opened = !inGit && MarkerCheckpoints.noteOpenedOutsideGit(file: file, text: text, root: root, now: now)
        return outside || opened
    }
    let doc = "/notes/closed.md"
    let modified = now.addingTimeInterval(-60)
    r["neverSeen"] = open(doc, "v1", modified: modified, inGit: true, now: now)
    r["neverSeenCount"] = MarkerCheckpoints.versions(forFile: doc, root: root, now: now).count
    r["reopenUnchanged"] = open(doc, "v1", modified: modified, inGit: true, now: now)
    MarkerCheckpoints.recordLastKnown("v2", file: doc, root: root)   // Marker's own save
    r["reopenAfterOwnSave"] = open(doc, "v2", modified: modified, inGit: true, now: now)
    r["reopenAfterOutsideEdit"] = open(doc, "v3 by Claude", modified: modified, inGit: true, now: now)
    let closedVersions = MarkerCheckpoints.versions(forFile: doc, root: root, now: now)
    r["closedVersions"] = closedVersions
    if let first = closedVersions.first {
        r["closedPre"] = MarkerCheckpoints.text(first["preId"] as! String, file: doc, root: root) ?? NSNull()
        r["closedPost"] = MarkerCheckpoints.text(first["id"] as! String, file: doc, root: root) ?? NSNull()
    }
    r["closedModifiedMs"] = modified.timeIntervalSince1970 * 1000
    r["reopenAgain"] = open(doc, "v3 by Claude", modified: modified, inGit: true, now: now)

    // Outside git: Opened when the text differs from the newest kept state. Edited
    // while closed: the Outside edit already holds that text, so no second Opened.
    let loose = "/notes/loose.md"
    let firstOpen = now.addingTimeInterval(-7200)
    r["looseFirst"] = open(loose, "l1", modified: firstOpen, inGit: false, now: firstOpen)
    r["looseSame"] = open(loose, "l1", modified: firstOpen, inGit: false, now: firstOpen.addingTimeInterval(60))
    r["looseEdited"] = open(loose, "l2", modified: now.addingTimeInterval(-3600), inGit: false, now: now)
    r["looseKinds"] = MarkerCheckpoints.versions(forFile: loose, root: root, now: now).map { $0["title"] as! String }

    // A record older than 30 days is no evidence.
    let stale = "/notes/stale.md"
    MarkerCheckpoints.recordLastKnown("s1", file: stale, root: root)
    let staleLast = MarkerCheckpoints.directory(forFile: stale, root: root).appendingPathComponent(MarkerCheckpoints.lastKnownName)
    try! FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-31 * day)], ofItemAtPath: staleLast.path)
    r["staleRecordIgnored"] = !open(stale, "s2", modified: Date(), inGit: true, now: Date())

    // pruneAll: stale records, expired states and empty folders go.
    let gone = "/notes/gone.md"
    MarkerCheckpoints.recordLastKnown("g", file: gone, root: root)
    let goneDir = MarkerCheckpoints.directory(forFile: gone, root: root)
    try! FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-31 * day)], ofItemAtPath: goneDir.appendingPathComponent(MarkerCheckpoints.lastKnownName).path)
    MarkerCheckpoints.pruneAll(root: root, now: later.addingTimeInterval(day))
    r["prunedFolderGone"] = !FileManager.default.fileExists(atPath: goneDir.path)
    r["prunedAgingCount"] = MarkerCheckpoints.versions(forFile: aging, root: root, now: later).count
    r["prunedBusyCount"] = MarkerCheckpoints.versions(forFile: busy, root: root, now: t0).count
    return r
}

func fontScenarios() -> [String: Any] {
    let suite = "marker-font-test-\(ProcessInfo.processInfo.processIdentifier)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    var r: [String: Any] = [:]
    r["untitled"] = MarkerDocumentFonts.font(forFile: nil, defaults: defaults)
    r["unseen"] = MarkerDocumentFonts.font(forFile: "/a/b.md", defaults: defaults)
    MarkerDocumentFonts.setFont("serif", forFile: "/a/x/../b.md", defaults: defaults)
    r["stored"] = MarkerDocumentFonts.font(forFile: "/a/b.md", defaults: defaults)
    r["otherFile"] = MarkerDocumentFonts.font(forFile: "/a/c.md", defaults: defaults)
    MarkerDocumentFonts.setFont("comic-sans", forFile: "/a/b.md", defaults: defaults)
    r["unknownIgnored"] = MarkerDocumentFonts.font(forFile: "/a/b.md", defaults: defaults)
    MarkerDocumentFonts.setFont("anthropic", forFile: "/a/c.md", defaults: defaults)
    MarkerDocumentFonts.setFont("system", forFile: "/a/b.md", defaults: defaults)
    r["systemNotStored"] = (defaults.dictionary(forKey: MarkerDocumentFonts.key) ?? [:]).keys.sorted()

    // Save As moves the entry; an untitled document's choice lands on its first path.
    MarkerDocumentFonts.moveFont("anthropic", from: "/a/c.md", to: "/a/d.md", defaults: defaults)
    MarkerDocumentFonts.moveFont("serif", from: nil, to: "/a/e.md", defaults: defaults)
    r["afterMove"] = defaults.dictionary(forKey: MarkerDocumentFonts.key) as? [String: String] ?? [:]

    // At launch, entries of files that no longer exist go.
    let existing = URL(fileURLWithPath: CommandLine.arguments[0])   // this probe binary: a file that exists
    MarkerDocumentFonts.setFont("serif", forFile: existing.path, defaults: defaults)
    MarkerDocumentFonts.pruneMissing(defaults: defaults)
    r["afterPrune"] = (defaults.dictionary(forKey: MarkerDocumentFonts.key) ?? [:]).keys.sorted()
    r["existingPath"] = existing.standardizedFileURL.path
    return r
}

let args = CommandLine.arguments
switch args[1] {
case "status":
    emit(MarkerGit.status(forFile: args[2]))
case "list":
    emit(MarkerGit.history(forFile: args[2]).map { commit -> [String: Any] in
        var version = commit.payload
        version["path"] = commit.path
        return version
    })
case "text":
    let text: Any = MarkerGit.text(atCommit: args[3], file: args[2]) ?? NSNull()
    emit(["text": text])
case "stamp":
    emit(MarkerGit.stamp(file: args[2]))
case "tracked":
    emit(["tracked": MarkerGit.isTracked(file: args[2])])
case "checkpoints":
    emit(checkpointScenarios(root: URL(fileURLWithPath: args[2])))
case "fonts":
    emit(fontScenarios())
default:
    fatalError("unknown command")
}
`;

let work: string;
let probe: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

function run(...args: string[]): any {
  return JSON.parse(execFileSync(probe, args, { env, encoding: 'utf8', timeout: 60000 }));
}

function newRepo(name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  return dir;
}

function write(path: string, text: string): void {
  writeFileSync(path, text);
}

const SHA = /^[0-9a-f]{40}$/;

beforeAll(() => {
  // realpath: git reports /private/var/..., and the probe gets the same paths a user would open.
  work = realpathSync(mkdtempSync(join(tmpdir(), 'marker-history-')));
  const globalConfig = join(work, 'gitconfig');
  writeFileSync(globalConfig, '[init]\n\tdefaultBranch = main\n');
  env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };

  const source = [
    'import Foundation',
    'import CryptoKit',
    extractDeclaration(markerSwift, 'enum MarkerGit {'),
    extractDeclaration(markerSwift, 'enum MarkerCheckpoints {'),
    extractDeclaration(markerSwift, 'enum MarkerDocumentFonts {'),
    DRIVER,
  ].join('\n\n');
  const swiftFile = join(work, 'main.swift');
  probe = join(work, 'historyprobe');
  writeFileSync(swiftFile, source);
  execFileSync('swiftc', [swiftFile, '-o', probe], { stdio: 'pipe', timeout: 240000 });
}, 300000);

describe('MarkerGit history', () => {
  let repo: string;
  let file: string;
  let shas: string[];

  beforeAll(() => {
    repo = newRepo('history');
    mkdirSync(join(repo, 'notes'));
    const old = join(repo, 'notes', 'a.md');
    file = join(repo, 'b c.md');
    write(old, 'one\n');
    write(join(repo, 'unrelated.md'), 'x\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    write(old, 'one\ntwo\n');
    git(repo, 'commit', '-q', '-am', 'second', '-m', 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');
    git(repo, 'mv', 'notes/a.md', 'b c.md');
    git(repo, 'commit', '-q', '-m', 'rename');
    write(file, 'one\ntwo\nthree\n');
    git(repo, 'commit', '-q', '-am', 'fourth', '-m', 'Co-Authored-By: Codex <noreply@openai.com>');
    write(file, 'one\ntwo\nthree\nfour\n');
    git(repo, 'commit', '-q', '-am', 'fifth', '--author', 'Ada Lovelace <ada@example.com>');
    write(join(repo, 'unrelated.md'), 'y\n');
    git(repo, 'commit', '-q', '-am', 'unrelated change');
    write(file, 'one\ntwo\nthree\nfour\nfive\n');
    git(repo, 'commit', '-q', '-am', 'Marker stamp: b c.md');
    write(file, 'six\n');
    git(repo, 'commit', '-q', '-am', 'seventh', '-m', 'Claude-Session: https://claude.ai/code/session_x');
    write(file, 'seven\n');
    git(repo, 'commit', '-q', '-am', 'eighth', '-m', 'Co-authored-by: Codex GPT-5 <codex@openai.com>');
    shas = git(repo, 'log', '--format=%H', '--follow', '--', 'b c.md').split('\n');
  });

  it('lists the file\'s commits newest first, following the rename, without unrelated commits', () => {
    const list = run('list', file);
    expect(list.map((v: any) => v.title)).toEqual([
      'eighth', 'seventh', 'Marker stamp: b c.md', 'fifth', 'fourth', 'rename', 'second', 'first',
    ]);
    expect(list.map((v: any) => v.id)).toEqual(shas.map((sha) => `git:${sha}`));
    for (const version of list) {
      expect(version.id.slice(4)).toMatch(SHA);
      expect(version.sha).toBe(version.id.slice(4, 11));
      expect(typeof version.time).toBe('number');
      expect(version.time).toBeGreaterThan(1.7e12);
    }
  });

  it('gives each commit the path the file had in it', () => {
    const paths = Object.fromEntries(run('list', file).map((v: any) => [v.title, v.path]));
    expect(paths.first).toBe('notes/a.md');
    expect(paths.second).toBe('notes/a.md');
    expect(paths.rename).toBe('b c.md');
    expect(paths.eighth).toBe('b c.md');
  });

  it('classifies authors: Claude and Codex trailers, Duncan himself, anyone else by name', () => {
    const byTitle = Object.fromEntries(run('list', file).map((v: any) => [v.title, v]));
    expect(byTitle.second.author).toBe('claude');
    expect(byTitle.seventh.author).toBe('claude');
    expect(byTitle.fourth.author).toBe('codex');
    expect(byTitle.eighth.author).toBe('codex');
    expect(byTitle.first.author).toBe('you');
    expect(byTitle.rename.author).toBe('you');
    expect(byTitle.fifth.author).toBe('other');
    expect(byTitle.fifth.authorName).toBe('Ada Lovelace');
    expect(byTitle.first.authorName).toBeUndefined();
  });

  it('marks Marker stamps as kind stamp and other commits as kind commit', () => {
    const kinds = run('list', file).map((v: any) => v.kind);
    expect(kinds).toEqual(['commit', 'commit', 'stamp', 'commit', 'commit', 'commit', 'commit', 'commit']);
  });

  it('reads the file at a commit, from the path it had before the rename', () => {
    expect(run('text', file, shas[shas.length - 1]).text).toBe('one\n');
    expect(run('text', file, shas[shas.length - 2]).text).toBe('one\ntwo\n');
    expect(run('text', file, shas[0]).text).toBe('seven\n');
  });

  it('returns null for unknown or malformed commit ids', () => {
    expect(run('text', file, '0000000000000000000000000000000000000000').text).toBeNull();
    expect(run('text', file, '--output=/tmp/x').text).toBeNull();
    expect(run('text', file, 'HEAD').text).toBeNull();
  });

  it('reports a tracked file on its branch with nothing in the way', () => {
    expect(run('status', file)).toEqual({ git: 'tracked', branch: 'main' });
    expect(run('tracked', file).tracked).toBe(true);
  });
});

describe('MarkerGit stamp', () => {
  it('commits only this file and leaves other staged changes staged and out of the commit', () => {
    const repo = newRepo('stamp-tracked');
    write(join(repo, 'a.md'), 'a1\n');
    write(join(repo, 'other.md'), 'o1\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    write(join(repo, 'a.md'), 'a2\n');
    write(join(repo, 'other.md'), 'o2 staged\n');
    git(repo, 'add', 'other.md');
    write(join(repo, 'other.md'), 'o3 unstaged on top\n');
    const stagedBefore = git(repo, 'ls-files', '-s', 'other.md');

    const result = run('stamp', join(repo, 'a.md'));
    expect(result.ok).toBe(true);
    expect(result.sha).toMatch(SHA);
    expect(result.sha).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('Marker stamp: a.md');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('a.md');
    expect(git(repo, 'show', 'HEAD:a.md')).toBe('a2');
    expect(git(repo, 'show', 'HEAD:other.md')).toBe('o1');
    expect(git(repo, 'ls-files', '-s', 'other.md')).toBe(stagedBefore);
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('other.md');
    expect(readFileSync(join(repo, 'other.md'), 'utf8')).toBe('o3 unstaged on top\n');
    expect(git(repo, 'status', '--porcelain', '--', 'a.md')).toBe('');
  });

  it('says plainly when there is nothing to stamp', () => {
    const repo = newRepo('stamp-nothing');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    const result = run('stamp', join(repo, 'a.md'));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Nothing to stamp/);
  });

  it('adds an untracked file first, and only that file', () => {
    const repo = newRepo('stamp-untracked');
    write(join(repo, 'old.md'), 'old\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    write(join(repo, 'stray.md'), 'not mine\n');
    write(join(repo, 'new.md'), 'fresh\n');
    expect(run('status', join(repo, 'new.md'))).toEqual({ git: 'untracked', branch: 'main' });
    const result = run('stamp', join(repo, 'new.md'));
    expect(result.ok).toBe(true);
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('new.md');
    expect(git(repo, 'ls-files', 'stray.md')).toBe('');
    expect(run('status', join(repo, 'new.md')).git).toBe('tracked');
  });

  it('makes the first commit of a repository that has none', () => {
    const repo = newRepo('stamp-unborn');
    write(join(repo, 'first.md'), 'hello\n');
    expect(run('status', join(repo, 'first.md'))).toEqual({ git: 'untracked', branch: 'main' });
    const result = run('stamp', join(repo, 'first.md'));
    expect(result.ok).toBe(true);
    expect(git(repo, 'log', '--format=%s')).toBe('Marker stamp: first.md');
  });

  it('treats file names as literal paths, not glob patterns', () => {
    const repo = newRepo('stamp-literal');
    write(join(repo, 'x.md'), 'x1\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    write(join(repo, 'x.md'), 'x2 unstaged\n');
    write(join(repo, '[x].md'), 'brackets\n');
    const result = run('stamp', join(repo, '[x].md'));
    expect(result.ok).toBe(true);
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('[x].md');
    expect(git(repo, 'show', 'HEAD:x.md')).toBe('x1');
  });

  it('refuses a gitignored file, in status and in stamp', () => {
    const repo = newRepo('stamp-ignored');
    write(join(repo, '.gitignore'), 'private.md\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    write(join(repo, 'private.md'), 'secret\n');
    const status = run('status', join(repo, 'private.md'));
    expect(status.git).toBe('ignored');
    expect(status.reason).toMatch(/ignores this file/);
    const result = run('stamp', join(repo, 'private.md'));
    expect(result).toEqual({ ok: false, error: status.reason });
    expect(git(repo, 'log', '--format=%s')).toBe('base');
  });

  it('refuses a file outside any repository', () => {
    const dir = join(work, 'no-repo');
    mkdirSync(dir);
    write(join(dir, 'loose.md'), 'loose\n');
    expect(run('status', join(dir, 'loose.md'))).toEqual({ git: 'none', reason: 'This file is not in a git repository.' });
    expect(run('stamp', join(dir, 'loose.md'))).toEqual({ ok: false, error: 'This file is not in a git repository.' });
    expect(run('list', join(dir, 'loose.md'))).toEqual([]);
    expect(run('tracked', join(dir, 'loose.md')).tracked).toBe(false);
  });

  it('refuses on a detached HEAD', () => {
    const repo = newRepo('stamp-detached');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'checkout', '-q', '--detach');
    write(join(repo, 'a.md'), 'b\n');
    const status = run('status', join(repo, 'a.md'));
    expect(status.git).toBe('tracked');
    expect(status.branch).toBeUndefined();
    expect(status.reason).toMatch(/detached HEAD/);
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(run('stamp', join(repo, 'a.md')).error).toMatch(/detached HEAD/);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('refuses during a merge or a rebase', () => {
    for (const [name, state, operation] of [
      ['stamp-merging', 'MERGE_HEAD', 'merge'],
      ['stamp-rebasing', 'rebase-merge', 'rebase'],
    ]) {
      const repo = newRepo(name);
      write(join(repo, 'a.md'), 'a\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');
      write(join(repo, 'a.md'), 'b\n');
      if (state === 'MERGE_HEAD') write(join(repo, '.git', state), git(repo, 'rev-parse', 'HEAD') + '\n');
      else mkdirSync(join(repo, '.git', state));
      expect(run('status', join(repo, 'a.md')).reason).toMatch(new RegExp(`middle of a ${operation}`));
      expect(run('stamp', join(repo, 'a.md')).error).toMatch(new RegExp(`middle of a ${operation}`));
      expect(git(repo, 'log', '--format=%s')).toBe('base');
    }
  });

  it('says the repository is busy when index.lock exists', () => {
    const repo = newRepo('stamp-locked');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    write(join(repo, 'a.md'), 'b\n');
    write(join(repo, '.git', 'index.lock'), '');
    const result = run('stamp', join(repo, 'a.md'));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Another git command is using this repository/);
  });

  it('reports a failing commit hook in plain words and leaves a new file untracked', () => {
    const repo = newRepo('stamp-hook');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    write(hook, '#!/bin/sh\necho "lint failed: trailing space" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    write(join(repo, 'a.md'), 'b\n');
    const tracked = run('stamp', join(repo, 'a.md'));
    expect(tracked.ok).toBe(false);
    expect(tracked.error).toBe('A git hook in this repository stopped the stamp: lint failed: trailing space');
    write(join(repo, 'new.md'), 'n\n');
    expect(run('stamp', join(repo, 'new.md')).error).toMatch(/git hook/);
    expect(git(repo, 'ls-files', 'new.md')).toBe('');
    expect(git(repo, 'log', '--format=%s')).toBe('base');
  });

  it('lets commit hooks use glob pathspecs (Marker\'s literal paths stay its own)', () => {
    const repo = newRepo('stamp-hook-glob');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    // A lint hook that finds its files with a glob, as format-on-commit hooks do.
    const seen = join(work, 'hook-glob-seen.txt');
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    write(hook, `#!/bin/sh\ngit diff --cached --name-only -- "*.md" > "${seen}"\necho "literal=\${GIT_LITERAL_PATHSPECS:-unset}" >> "${seen}"\n`);
    chmodSync(hook, 0o755);
    write(join(repo, 'a.md'), 'b\n');
    expect(run('stamp', join(repo, 'a.md')).ok).toBe(true);
    expect(readFileSync(seen, 'utf8')).toBe('a.md\nliteral=unset\n');
  });

  it('returns what a failing hook said even when its own child keeps the output open', () => {
    const repo = newRepo('stamp-hook-child');
    write(join(repo, 'a.md'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    // The backgrounded sleep inherits stdout and stderr, so git's pipes stay open after git exits.
    write(hook, '#!/bin/sh\necho "lint failed: held open" >&2\nsleep 8 &\nexit 1\n');
    chmodSync(hook, 0o755);
    write(join(repo, 'a.md'), 'b\n');
    const started = Date.now();
    const result = run('stamp', join(repo, 'a.md'));
    expect(result.error).toBe('A git hook in this repository stopped the stamp: lint failed: held open');
    expect(Date.now() - started).toBeLessThan(7000);
  }, 20000);
});

describe('MarkerCheckpoints', () => {
  let r: any;
  let root: string;

  beforeAll(() => {
    root = join(work, 'checkpoints');
    r = run('checkpoints', root);
  });

  it('keeps each file\'s states in a folder named by the SHA-256 of its standardized path', () => {
    expect(r.dirName).toBe(createHash('sha256').update('/notes/x/plan.md').digest('hex'));
    expect(r.dirStandardized).toBe(true);
    expect(r.indexWritten).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it('lists an Outside edit (with the state before it) and Opened states, newest first', () => {
    expect(r.versions).toEqual([
      { id: expect.stringMatching(/^cp:[0-9a-z-]+$/), kind: 'checkpoint', title: 'Opened', author: 'you', time: 1_800_000_002_000 },
      {
        id: `cp:${r.outsideId}`, kind: 'checkpoint', title: 'Outside edit', author: 'outside',
        time: 1_800_000_000_000, preId: `cp:${r.outsideId}:pre`,
      },
    ]);
    expect(r.openedSameSkipped).toBe(true);
    expect(r.openedKept).toBe(true);
  });

  it('reads cp:<id> and cp:<id>:pre, and nothing outside the store', () => {
    expect(r.postText).toBe('after');
    expect(r.preText).toBe('before');
    expect(r.badIdsRejected).toBe(true);
  });

  it('keeps at most 100 states per file, deleting the oldest files', () => {
    expect(r.busyCount).toBe(100);
    expect(r.busyNewestText).toBe('post 104');
    expect(r.busyOldestText).toBe('post 5');
    expect(r.busyFiles).toBe(201);
  });

  it('forgets states after 30 days', () => {
    expect(r.oldListedAt29Days).toBe(1);
    expect(r.oldListedAt31Days).toBe(0);
    expect(r.oldTextGone).toBe(true);
    expect(r.tooOldNotKept).toBe(true);
  });

  it('interleaves checkpoints with commits by time without reordering git\'s commits', () => {
    // g3 is newer than g2 but git lists it after g2; it stays after g2.
    expect(r.interleaved).toEqual(['g1', 'c1', 'c2', 'g2', 'g3', 'c3']);
  });

  it('turns an edit made while Marker was closed into an Outside edit dated by the file\'s modification time', () => {
    expect(r.reopenAfterOutsideEdit).toBe(true);
    expect(r.closedVersions).toHaveLength(1);
    expect(r.closedVersions[0]).toMatchObject({ title: 'Outside edit', author: 'outside', time: r.closedModifiedMs });
    expect(r.closedPre).toBe('v2');
    expect(r.closedPost).toBe('v3 by Claude');
  });

  it('records nothing for a never-seen file, an unchanged reopen, or Marker\'s own saves', () => {
    expect(r.neverSeen).toBe(false);
    expect(r.neverSeenCount).toBe(0);
    expect(r.reopenUnchanged).toBe(false);
    expect(r.reopenAfterOwnSave).toBe(false);
    expect(r.reopenAgain).toBe(false);
  });

  it('keeps an Opened state for files outside git, skipping an unchanged reopen', () => {
    expect(r.looseFirst).toBe(true);
    expect(r.looseSame).toBe(false);
    // Edited while closed: the Outside edit holds the new text, so no second Opened.
    expect(r.looseEdited).toBe(true);
    expect(r.looseKinds).toEqual(['Outside edit', 'Opened']);
  });

  it('ignores a last-known record older than 30 days', () => {
    expect(r.staleRecordIgnored).toBe(true);
  });

  it('prunes every file\'s folder at launch, removing empty ones', () => {
    expect(r.prunedFolderGone).toBe(true);
    expect(r.prunedAgingCount).toBe(1);
    expect(r.prunedBusyCount).toBe(0);
  });
});

describe('MarkerDocumentFonts', () => {
  it('stores a font per standardized path, with System as the unstored default', () => {
    const r = run('fonts');
    expect(r.untitled).toBe('system');
    expect(r.unseen).toBe('system');
    expect(r.stored).toBe('serif');
    expect(r.otherFile).toBe('system');
    expect(r.unknownIgnored).toBe('serif');
    expect(r.systemNotStored).toEqual(['/a/c.md']);
  });

  it('moves a font with Save As and drops entries of files that no longer exist', () => {
    const r = run('fonts');
    expect(r.afterMove).toEqual({ '/a/d.md': 'anthropic', '/a/e.md': 'serif' });
    expect(r.afterPrune).toEqual([r.existingPath]);
  });
});
