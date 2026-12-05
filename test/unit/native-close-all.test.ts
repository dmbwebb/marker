import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Close All Tabs (the red X on a tabbed window) closes the tabs one at a
// time. A draft's save prompt is a window-modal sheet, and any sheet freezes
// the whole native tab group: started together, several prompts overlapped
// and some landed on hidden tabs, leaving a frozen tab bar with no visible
// sheet to answer.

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

function between(start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing Swift source between ${start} and ${end}`);
  return source.slice(from, to);
}

let log: string[];

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-close-all-'));
  const swift = String.raw`
import Foundation
enum Probe {
    ${declaration('static func oneAtATime<')}
}
func spin(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
var log: [String] = []
// Each "tab" answers after a while, as a save prompt would; tab 3 is cancelled.
Probe.oneAtATime([1, 2, 3, 4], { tab, done in
    log.append("ask \(tab)")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
        log.append("answer \(tab)")
        done(tab != 3)
    }
}, completion: { all in log.append("finished \(all)") })
spin(0.5)
Probe.oneAtATime([String](), { _, done in done(true) }, completion: { all in log.append("empty \(all)") })
print(log.joined(separator: "\n"))
`;
  const script = join(dir, 'main.swift');
  const binary = join(dir, 'probe');
  writeFileSync(script, swift);
  execFileSync('swiftc', [script, '-o', binary], { timeout: 60000 });
  log = execFileSync(binary, { encoding: 'utf8', timeout: 10000 }).trim().split('\n');
}, 90000);

describe('Close All Tabs', () => {
  it('asks each tab only after the previous one has answered, and stops at Cancel', () => {
    expect(log).toEqual([
      'ask 1', 'answer 1', 'ask 2', 'answer 2', 'ask 3', 'answer 3', 'finished false', 'empty true',
    ]);
  });

  it('closes the window\'s tabs through oneAtATime and each tab\'s safe close path', () => {
    const sweep = between('func closeAllTabs(in window: NSWindow)', 'func applicationShouldTerminateAfterLastWindowClosed');
    expect(sweep).toContain('AppDelegate.oneAtATime(');
    expect(sweep).toContain('requestClose(');
    expect(sweep).not.toMatch(/for .* in [\s\S]*requestClose/);
  });

  it('reports back from requestClose whether the tab really closed', () => {
    const request = between('func requestClose(', '// Red X');
    expect(request).toContain('completion?(');
    expect(request).toContain('closeDetachedFromTabGroup()');
  });

  it('never closes a document window through AppKit\'s close, not even the launch scratch', () => {
    // Cmd+O a file into the launch scratch's window, close it, then open one
    // from Finder: the scratch has been in a tab group, and AppKit's close
    // of such a window is the macOS 26 objc_release crash (CLAUDE.md).
    const scratch = between('private func removeLaunchScratchIfSafe', '@objc func saveDocument');
    expect(scratch).toContain('requestClose(');
    expect(source).not.toMatch(/\.window\.close\(\)|\bwindow\.close\(\)/);
  });

  it('shows a draft\'s save prompt on its own tab, selected first', () => {
    const confirm = between('private func confirmUnsavedChanges', 'func windowShouldClose');
    const select = confirm.indexOf('tabGroup.selectedWindow = window');
    expect(select).toBeGreaterThan(-1);
    expect(select).toBeLessThan(confirm.indexOf('beginSheetModal'));
  });
});
