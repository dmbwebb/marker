import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDeclaration, markerSwift } from './swift-source';

const source = markerSwift;
const declaration = (header: string): string => extractDeclaration(source, header);

let results: Record<string, boolean>;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-file-safety-'));
  // Compile the actual save methods with a tiny window/error surface. The
  // writes, debounce timers, serial queue and completion callbacks are real.
  const swift = String.raw`
import Foundation
class Window { var isDocumentEdited = false }
class Probe {
    let window = Window()
    var errors = 0
    var insertedImages: [String] = []
    /// Texts the saves record as Marker's last write (the checkpoint store's last.md).
    var remembered: [String] = []
    func rememberText(_ text: String, file: String) { remembered.append(text) }
    ${source.slice(source.indexOf('    var filePath:'), source.indexOf('    init(filePath:'))}
    ${declaration('private func saveFile(content:')}
    @discardableResult ${declaration('func flushPendingSave()')}
    ${declaration('private func copyImageFromPath(')}
    ${declaration('private func saveImageData(')}
    ${declaration('static func unusedImageURL(')}
    ${declaration('static func isEditorPage(')}
    ${declaration('private func sourceURLForImagePath(')}
    ${declaration('private func sanitizedImageFilename(')}
    ${declaration('private func imagesDirectory(')}
    ${declaration('private func documentDirectoryForWriting(')}
    ${declaration('static func lineBreak(of')}
    func presentSaveError(_ error: Error) { errors += 1 }
    func presentImageError(_ error: Error) { errors += 1 }
    func presentImageError(message: String) { errors += 1 }
    func showSavePanel(completion: ((Bool) -> Void)? = nil) { completion?(false) }
    func insertImage(path: String) { insertedImages.append(path) }
    func edit(_ content: String) { saveFile(content: content) }
    func paste(_ source: String) { copyImageFromPath(sourcePath: source) }
    func pasteData(_ base64: String, filename: String) { saveImageData(base64Data: base64, filename: filename) }
}
func spin(_ seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
}
let root = URL(fileURLWithPath: CommandLine.arguments[1])
let file = root.appendingPathComponent("note.md")
try "external content".write(to: file, atomically: true, encoding: .utf8)
let clean = Probe()
clean.filePath = file.path
clean.lastSavedContent = "stale content"
clean.flushPendingSave()
print("cleanPreserved=\((try String(contentsOf: file, encoding: .utf8)) == "external content")")
print("cleanNotRemembered=\(clean.remembered.isEmpty)")

let unreadable = Probe()
unreadable.filePath = root.appendingPathComponent("missing.md").path
unreadable.flushPendingSave()
print("failedOpenNotCreated=\(!FileManager.default.fileExists(atPath: unreadable.filePath!))")

let invalid = Probe()
invalid.filePath = root.path
invalid.edit("unsaved")
let saved = invalid.flushPendingSave()
print("failedSaveRetained=\(!saved && invalid.window.isDocumentEdited && invalid.errors == 1)")
print("failedSaveNotRemembered=\(invalid.remembered.isEmpty)")

let changing = Probe()
changing.filePath = file.path
changing.edit("first")
spin(0.31)
changing.edit("latest")
changing.flushPendingSave()
spin(0.4)
print("latestSaved=\((try String(contentsOf: file, encoding: .utf8)) == "latest" && !changing.window.isDocumentEdited)")
print("savesRemembered=\(changing.remembered.last == "latest")")

let stale = Probe()
stale.filePath = file.path
let gate = DispatchSemaphore(value: 0)
stale.saveQueue.async { gate.wait() }
stale.edit("old autosave")
spin(0.35)
stale.edit("new pending edit")
gate.signal()
spin(0.1)
print("oldCompletionStaysDirty=\(stale.window.isDocumentEdited)")
stale.flushPendingSave()

let images = root.appendingPathComponent("images")
try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true)
let existingImage = images.appendingPathComponent("figure.png")
try Data("original".utf8).write(to: existingImage)
let sourceImage = root.appendingPathComponent("figure.png")
try Data("replacement".utf8).write(to: sourceImage)
let paste = Probe()
paste.filePath = file.path
paste.paste(sourceImage.path)
print("imageCollisionPreserved=\((try Data(contentsOf: existingImage)) == Data("original".utf8) && paste.insertedImages == ["images/figure-2.png"])")
paste.paste(root.appendingPathComponent("missing/figure.png").path)
print("missingSourcePreserved=\((try Data(contentsOf: existingImage)) == Data("original".utf8) && paste.errors == 1 && paste.insertedImages.count == 1)")
paste.paste(existingImage.path)
print("selfCopyPreserved=\(paste.insertedImages.last == "images/figure.png" && paste.errors == 1)")
paste.pasteData(Data("clipboard".utf8).base64EncodedString(), filename: "figure.png")
print("clipboardCollisionPreserved=\((try Data(contentsOf: existingImage)) == Data("original".utf8) && paste.insertedImages.last == "images/figure-3.png")")
let shell = root.appendingPathComponent("index.html")
print("editorNavigation=\(Probe.isEditorPage(shell, shellURL: shell))")
print("localHTMLBlocked=\(!Probe.isEditorPage(root.appendingPathComponent("other.html"), shellURL: shell))")
print("remoteNavigationBlocked=\(!Probe.isEditorPage(URL(string: "https://example.com/index.html")!, shellURL: shell))")

// The page always sends \n; a file written with \r\n keeps its line breaks.
func lineBreaksKept(_ original: String, edited: String) -> String {
    let url = root.appendingPathComponent("breaks.md")
    try! original.write(to: url, atomically: true, encoding: .utf8)
    let doc = Probe()
    doc.filePath = url.path
    doc.lastSavedContent = original
    doc.lineBreak = Probe.lineBreak(of: original) ?? "\n"   // as loadFileContent does
    doc.edit(edited)
    doc.flushPendingSave()
    return (try! String(contentsOf: url, encoding: .utf8)).replacingOccurrences(of: "\r", with: "\\r").replacingOccurrences(of: "\n", with: "\\n")
}
print("crlfKept=\(lineBreaksKept("one\r\ntwo\r\n", edited: "one\ntwo!\n") == "one\\r\\ntwo!\\r\\n")")
print("lfKept=\(lineBreaksKept("one\ntwo\n", edited: "one\ntwo!\n") == "one\\ntwo!\\n")")
print("mixedBecomesLf=\(lineBreaksKept("one\r\ntwo\n", edited: "one\ntwo!\n") == "one\\ntwo!\\n")")
`;
  const script = join(dir, 'main.swift');
  const binary = join(dir, 'probe');
  writeFileSync(script, swift);
  execFileSync('swiftc', [script, '-o', binary], { timeout: 30000 });
  const output = execFileSync(binary, [dir], { encoding: 'utf8', timeout: 10000 });
  results = Object.fromEntries(output.trim().split('\n').map(line => {
    const [name, value] = line.split('=');
    return [name, value === 'true'];
  }));
}, 40000);

describe('native document writes', () => {
  it('does not overwrite an externally changed file when closing a clean tab', () => {
    expect(results.cleanPreserved).toBe(true);
  });
  it('does not create an empty file after an open failure', () => {
    expect(results.failedOpenNotCreated).toBe(true);
  });
  it('keeps a failed save dirty and reports the error', () => {
    expect(results.failedSaveRetained).toBe(true);
  });
  it('records only text that reached disk as Marker\'s last write, so its own saves never look like outside edits', () => {
    expect(results.savesRemembered).toBe(true);
    expect(results.failedSaveNotRemembered).toBe(true);
    expect(results.cleanNotRemembered).toBe(true);
  });
  it('keeps the final flushed edit after background autosaves complete', () => {
    expect(results.latestSaved).toBe(true);
  });
  it('does not let an older autosave clear a newer unsaved edit', () => {
    expect(results.oldCompletionStaysDirty).toBe(true);
  });
  it('renames pasted images instead of replacing an existing image', () => {
    expect(results.imageCollisionPreserved).toBe(true);
  });
  it('preserves the existing image when copying a missing source fails', () => {
    expect(results.missingSourcePreserved).toBe(true);
  });
  it('reuses images already in the document image folder', () => {
    expect(results.selfCopyPreserved).toBe(true);
  });
  it('avoids filename collisions for clipboard image data too', () => {
    expect(results.clipboardCollisionPreserved).toBe(true);
  });
  it('keeps a file\'s \\r\\n line breaks when saving the page\'s \\n text', () => {
    expect(results.crlfKept).toBe(true);
    expect(results.lfKept).toBe(true);
    expect(results.mixedBecomesLf).toBe(true);
  });
  it('loads the bundled editor while keeping other pages out of the native bridge', () => {
    expect(results.editorNavigation).toBe(true);
    expect(results.localHTMLBlocked).toBe(true);
    expect(results.remoteNavigationBlocked).toBe(true);
  });
});
