import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDeclaration, markerSwift } from './swift-source';

// The file watcher and the autosave, sliced out of the shipped MarkerApp.swift
// and run against real files: real DispatchSource events, real atomic writes,
// real timers. Only the page (updateEditorContent) and the checkpoint store
// are stubbed, to record what reached them.

const source = markerSwift;
const declaration = (header: string): string => extractDeclaration(source, header);

let results: Record<string, string>;

beforeAll(() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'marker-file-watch-')));
  const swift = String.raw`
import Foundation
class Window { var isDocumentEdited = false }
class Probe {
    let window = Window()
    var errors = 0
    /// What reached the page through updateFromDisk.
    var shown: [String] = []
    /// Outside edits kept as checkpoints (before -> after).
    var outside: [String] = []
    func rememberText(_ text: String, file: String) {}
    func keepOutsideEdit(before: String, after: String, file: String) { outside.append(before + " -> " + after) }
    func updateEditorContent(_ content: String) { shown.append(content) }
    func presentSaveError(_ error: Error) { errors += 1 }
    ${source.slice(source.indexOf('    var filePath:'), source.indexOf('    init(filePath:'))}
    ${declaration('private func saveFile(content:')}
    @discardableResult ${declaration('func flushPendingSave()')}
    ${declaration('private func startFileWatcher(')}
    ${declaration('private func retryFileWatcher(')}
    ${declaration('private func reloadIfChanged()')}
    ${declaration('private func stopFileWatcher()')}
    ${declaration('static func lineBreak(of')}
    func openFile(_ path: String) {
        filePath = path
        lastSavedContent = try! String(contentsOfFile: path, encoding: .utf8)
        lastPersistedContent = lastSavedContent   // as loadFileContent does
        startFileWatcher()
    }
    func edit(_ content: String) { saveFile(content: content) }
    func stop() { stopFileWatcher() }
}
func spin(_ seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
}
func write(_ text: String, _ url: URL) { try! text.write(to: url, atomically: true, encoding: .utf8) }
func disk(_ url: URL) -> String { (try? String(contentsOf: url, encoding: .utf8)) ?? "<missing>" }
func report(_ name: String, _ value: Any) { print("\(name)=\(value)") }
let root = URL(fileURLWithPath: CommandLine.arguments[1])

// Marker's own autosave is not mistaken for an outside edit.
let ownFile = root.appendingPathComponent("own.md")
write("base", ownFile)
let own = Probe()
own.openFile(ownFile.path)
own.edit("mine")
spin(1.0)
report("ownShown", own.shown.count)
report("ownDisk", disk(ownFile))
own.stop()

// Typing on while an autosave is on its way to disk: the older save landing
// must not pull the editor back to it.
let typingFile = root.appendingPathComponent("typing.md")
write("base", typingFile)
let typing = Probe()
typing.openFile(typingFile.path)
typing.edit("a")
spin(0.32)
typing.edit("ab")
spin(0.12)
typing.edit("abc")
spin(1.0)
report("typingShown", typing.shown.count)
report("typingDisk", disk(typingFile))
report("typingText", typing.lastSavedContent)
typing.stop()

// An agent's atomic write landing just after Marker's autosave reaches the editor.
let raceFile = root.appendingPathComponent("race.md")
write("base", raceFile)
let race = Probe()
race.openFile(raceFile.path)
race.edit("mine")
spin(0.4)
write("agent", raceFile)
spin(1.2)
report("raceShown", race.shown.last ?? "<none>")
report("raceText", race.lastSavedContent)
report("raceOutside", race.outside.joined(separator: "|"))
race.stop()

// The same while Duncan types in bursts, so autosaves keep landing.
let burstFile = root.appendingPathComponent("burst.md")
write("base", burstFile)
let burst = Probe()
burst.openFile(burstFile.path)
burst.edit("one")
spin(0.45)
burst.edit("one two")
spin(0.45)
write("agent between saves", burstFile)
spin(1.0)
report("burstShown", burst.shown.last ?? "<none>")
report("burstDisk", disk(burstFile))
burst.stop()

// A tool that moves the file away and writes a new one a moment later.
let movedFile = root.appendingPathComponent("moved.md")
write("base", movedFile)
let moved = Probe()
moved.openFile(movedFile.path)
try! FileManager.default.moveItem(at: movedFile, to: root.appendingPathComponent("moved.md~"))
spin(0.3)
try! Data("rewritten".utf8).write(to: movedFile)
spin(1.5)
report("movedShown", moved.shown.last ?? "<none>")
write("again", movedFile)
spin(0.8)
report("movedAgain", moved.shown.last ?? "<none>")
moved.stop()

// Deleted, then restored seconds later (a branch switch).
let goneFile = root.appendingPathComponent("gone.md")
write("base", goneFile)
let gone = Probe()
gone.openFile(goneFile.path)
try! FileManager.default.removeItem(at: goneFile)
spin(2.5)
write("restored", goneFile)
spin(3.0)
report("goneShown", gone.shown.last ?? "<none>")
gone.stop()
`;
  const script = join(dir, 'main.swift');
  const binary = join(dir, 'probe');
  writeFileSync(script, swift);
  execFileSync('swiftc', [script, '-o', binary], { timeout: 60000 });
  const output = execFileSync(binary, [dir], { encoding: 'utf8', timeout: 30000 });
  results = Object.fromEntries(output.trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}, 90000);

describe('native file watcher', () => {
  it('does not treat Marker\'s own autosave as an outside edit', () => {
    expect(results.ownShown).toBe('0');
    expect(results.ownDisk).toBe('mine');
  });

  it('does not pull the editor back to an older save while the user keeps typing', () => {
    expect(results.typingShown).toBe('0');
    expect(results.typingText).toBe('abc');
    expect(results.typingDisk).toBe('abc');
  });

  it('shows an outside write that lands just after an autosave, and keeps it as an Outside edit', () => {
    expect(results.raceShown).toBe('agent');
    expect(results.raceText).toBe('agent');
    expect(results.raceOutside).toBe('mine -> agent');
  });

  it('shows an outside write that lands between autosaves while Duncan types in bursts', () => {
    expect(results.burstShown).toBe('agent between saves');
    expect(results.burstDisk).toBe('agent between saves');
  });

  it('keeps watching a file that was moved away and written again a moment later', () => {
    expect(results.movedShown).toBe('rewritten');
    expect(results.movedAgain).toBe('again');
  });

  it('picks up a deleted file once it is restored', () => {
    expect(results.goneShown).toBe('restored');
  });
});
