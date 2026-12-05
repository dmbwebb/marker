import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDeclaration, markerSwift } from './swift-source';

// Cotypist (an autocomplete app) swallows Tab while its suggestion shows and
// then posts the accepted word from its own process as key events carrying
// Unicode text (keyCode 49 in the 17 Nov 2026 packet trace). On an empty list
// item Marker turns that insertion back into Tab's indent. CotypistListTab is
// sliced out of the shipped MarkerApp.swift, compiled with a driver that
// replays packet sequences, and its decisions asserted here; MarkerWebView's
// glue (the sender's bundle identity, the page's flag) is pinned by source.

interface Packet { down: boolean; key: number; text: string; t: number; empty: boolean; composing?: boolean }

const SEQUENCES: Record<string, Packet[]> = {
  // Tab accepting "Next" on "- ": the key-down becomes an indent, its key-up goes too.
  acceptOnEmptyItem: [
    { down: true, key: 49, text: 'Next', t: 10, empty: true },
    { down: false, key: 49, text: ' ', t: 10.004, empty: true },
  ],
  // A long acceptance arrives as several packets; one Tab indents once.
  burst: [
    { down: true, key: 49, text: 'Something long', t: 10, empty: true },
    { down: false, key: 49, text: ' ', t: 10.001, empty: true },
    { down: true, key: 49, text: ' that wraps', t: 10.002, empty: true },
    { down: false, key: 49, text: ' ', t: 10.003, empty: true },
  ],
  // Pressing Tab again later (Cotypist offered again) indents again.
  secondTab: [
    { down: true, key: 49, text: 'Next', t: 10, empty: true },
    { down: false, key: 49, text: ' ', t: 10.004, empty: true },
    { down: true, key: 49, text: 'Next', t: 11.5, empty: true },
  ],
  // Everywhere else Tab still accepts: the insertion passes.
  acceptMidSentence: [
    { down: true, key: 49, text: 'itely', t: 10, empty: false },
    { down: false, key: 49, text: ' ', t: 10.004, empty: false },
  ],
  // A correction (backspaces, then the corrected ending) is never taken, even
  // when the backspaces left an empty item behind.
  correction: [
    { down: true, key: 51, text: '\b', t: 10, empty: false },
    { down: false, key: 51, text: '\b', t: 10.001, empty: false },
    { down: true, key: 49, text: 'the', t: 10.01, empty: true },
  ],
  // IME composition, control characters and function keys pass.
  composing: [{ down: true, key: 49, text: 'Next', t: 10, empty: true, composing: true }],
  controls: [
    { down: true, key: 48, text: '\t', t: 10, empty: true },
    { down: true, key: 36, text: '\r', t: 11, empty: true },
    { down: true, key: 123, text: '\u{F702}', t: 12, empty: true },
    { down: true, key: 49, text: '', t: 13, empty: true },
  ],
};

let actions: Record<string, string[]>;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-cotypist-'));
  const swiftFile = join(dir, 'main.swift');
  const binary = join(dir, 'cotypistprobe');
  const swiftString = (s: string) => `"${[...s].map(c => (/^[\w ]$/.test(c) ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`)).join('')}"`;
  const runs = Object.entries(SEQUENCES).map(([name, packets]) => [
    `do { var tab = CotypistListTab(); var out: [String] = []`,
    ...packets.map(p => `out.append("\\(tab.action(keyDown: ${p.down}, keyCode: ${p.key}, characters: ${swiftString(p.text)}, time: ${p.t}, onEmptyListItem: ${p.empty}, composing: ${p.composing ?? false}))")`),
    `print("${name}=" + out.joined(separator: ",")) }`,
  ].join('\n'));
  writeFileSync(swiftFile, ['import Foundation', extractDeclaration(markerSwift, 'struct CotypistListTab {'), ...runs, ''].join('\n'));
  execFileSync('swiftc', [swiftFile, '-o', binary], { stdio: 'pipe', timeout: 120000 });
  actions = Object.fromEntries(execFileSync(binary, { encoding: 'utf8' }).trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1).split(',')];
  }));
}, 180000);

describe('Cotypist on an empty list item', () => {
  it('turns an accepted suggestion on an empty list item into one indent', () => {
    expect(actions.acceptOnEmptyItem).toEqual(['indent', 'drop']);
    expect(actions.burst).toEqual(['indent', 'drop', 'drop', 'drop']);
    expect(actions.secondTab).toEqual(['indent', 'drop', 'indent']);
  });

  it('leaves Tab accepting suggestions everywhere else', () => {
    expect(actions.acceptMidSentence).toEqual(['pass', 'pass']);
  });

  it('never takes part of a correction, IME composition or a control key', () => {
    expect(actions.correction).toEqual(['pass', 'pass', 'pass']);
    expect(actions.composing).toEqual(['pass']);
    expect(actions.controls).toEqual(['pass', 'pass', 'pass', 'pass']);
  });

  it('checks the sender and the page before anything reaches WebKit', () => {
    const webView = extractDeclaration(markerSwift, 'final class MarkerWebView: WKWebView {');
    expect(webView).toMatch(/override func keyDown\(with event: NSEvent\) \{\s*if routeAppCommand\(event\) \|\| takeCotypistListTab\(event\)/);
    expect(webView).toMatch(/override func keyUp\(with event: NSEvent\) \{\s*if takeCotypistListTab\(event\)/);
    expect(webView).toContain('.eventSourceUnixProcessID');
    expect(webView).toContain('bundleIdentifier == CotypistListTab.bundleIdentifier');
    expect(webView).toContain('event.modifierFlags.intersection([.command, .control, .option]).isEmpty');
    expect(webView).toContain('window.marker.indentListItem?.()');
    expect(markerSwift).toContain('static let bundleIdentifier = "app.cotypist.Cotypist"');
    expect(markerSwift).toMatch(/case "emptyListItem":\s*guard let on = body\["on"\] as\? Bool else \{ return \}\s*\(webView as\? MarkerWebView\)\?\.caretOnEmptyListItem = on/);
  });
});
