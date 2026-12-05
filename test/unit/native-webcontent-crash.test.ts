import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// When a tab's WebContent process dies (a WebKit crash, or macOS reclaiming
// memory), every call into the page fails. Save, Close, Stamp and Quit all
// ask the page for its text first, so before this fix the tab could not be
// closed and Marker could not quit: only a force quit, which loses untitled
// drafts that Swift itself still held. This runs the shipped handlers in a
// real offscreen WKWebView and kills its WebContent process.

const source = readFileSync('macos/MarkerApp.swift', 'utf8');

function declaration(header: string): string {
  const start = source.indexOf(header);
  if (start < 0) throw new Error(`Missing Swift declaration: ${header}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unbalanced Swift declaration: ${header}`);
}

let results: Record<string, string>;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-webcontent-crash-'));
  const swift = String.raw`
import Cocoa
import WebKit
class Probe: NSObject, WKNavigationDelegate {
    let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
    var pageLoaded = false
    var isClosing = false
    var lastSavedContent = "draft"
    var loads = 0
    var errors = 0
    var flushes = 0
    var flushSucceeds = true
    @discardableResult func flushPendingSave() -> Bool { flushes += 1; return flushSucceeds }
    func stopFileWatcher() {}
    func saveFile(content: String) { lastSavedContent = content }
    func presentSaveError(_ error: Error) { errors += 1 }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { pageLoaded = true; loads += 1 }
    ${declaration('func webViewWebContentProcessDidTerminate(')}
    ${declaration('private func withCurrentEditorContent(')}
    func ready(_ completion: @escaping (Bool) -> Void) { withCurrentEditorContent(completion) }
}
func spin(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
func report(_ name: String, _ value: Any) { print("\(name)=\(value)") }
func kill(_ probe: Probe) {
    let pid = (probe.webView.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value ?? 0
    if pid > 0 { Darwin.kill(pid, SIGKILL) }
}
// A file URL, as Marker loads its index.html.
let page = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("index.html")
try! "<html><body><script>window.marker = { flushEdits() { return 'draft' } }</script></body></html>"
    .write(to: page, atomically: true, encoding: .utf8)
func load(_ probe: Probe) { probe.webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent()) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let probe = Probe()
probe.webView.navigationDelegate = probe
load(probe)
spin(2.0)
report("loadedFirst", probe.loads)
kill(probe)
spin(1.0)
var answer = "none"
probe.ready { ok in answer = String(ok) }
spin(0.5)
report("readyAfterCrash", answer)
report("errorsAfterCrash", probe.errors)
report("flushedBeforeReload", probe.flushes)
spin(2.5)
report("reloaded", probe.loads)
answer = "none"
probe.ready { ok in answer = String(ok) }
spin(0.5)
report("readyAfterReload", answer)

// A save that fails right then: the page stays down, but closing still works
// from the text Swift holds (and its save error), rather than never answering.
let stuck = Probe()
stuck.flushSucceeds = false
stuck.webView.navigationDelegate = stuck
load(stuck)
spin(2.0)
kill(stuck)
spin(1.5)
answer = "none"
stuck.ready { ok in answer = String(ok) }
spin(0.5)
report("stuckReady", answer)
report("stuckLoads", stuck.loads)
`;
  const script = join(dir, 'main.swift');
  const binary = join(dir, 'probe');
  writeFileSync(script, swift);
  execFileSync('swiftc', ['-framework', 'Cocoa', '-framework', 'WebKit', script, '-o', binary], { timeout: 90000 });
  const output = execFileSync(binary, [dir], { encoding: 'utf8', timeout: 30000 });
  results = Object.fromEntries(output.trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}, 120000);

describe('a tab whose WebContent process died', () => {
  it('can still be saved, closed and quit, from the text Swift holds', () => {
    expect(results.loadedFirst).toBe('1');
    expect(results.readyAfterCrash).toBe('true');
    expect(results.errorsAfterCrash).toBe('0');
  });

  it('saves the latest text, then loads the page again', () => {
    expect(results.flushedBeforeReload).toBe('1');
    expect(results.reloaded).toBe('2');
    expect(results.readyAfterReload).toBe('true');
  });

  it('does not reload over a draft it could not save', () => {
    expect(results.stuckReady).toBe('true');
    expect(results.stuckLoads).toBe('1');
  });
});
