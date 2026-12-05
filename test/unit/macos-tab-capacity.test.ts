import { describe, expect, it, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDeclaration, markerSwift } from './swift-source';

// Behavioural coverage of the native tab-bar capacity math. Most of
// MarkerApp.swift needs AppKit and a running app, so it can only be checked by
// source invariants — but TabBarMetrics is pure arithmetic, so this suite
// lifts the enum straight out of the shipped Swift source, compiles it, and
// asserts the real numbers it returns. A changed formula fails on values, not
// on string matching.
//
// The expectations below are the widths measured on macOS 26: in a 900pt
// window AppKit lays 7 tabs out at 125pt each (all clickable), and the 8th
// collapses the left of the bar to 64/96pt, then to 0pt as more tabs arrive.
// Clicks on those slivers select nothing at all — the "cannot click on tabs at
// the top" bug.

const PROBE_WIDTHS = [0, 100, 250, 265, 300, 600, 900, 1200, 1440, 1728, 2560];

let maxTabs: Map<number, number>;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-tabbar-'));
  const swiftFile = join(dir, 'main.swift');
  const binary = join(dir, 'tabbarprobe');

  writeFileSync(
    swiftFile,
    [
      'import Foundation',
      '',
      extractDeclaration(markerSwift, 'enum TabBarMetrics {'),
      '',
      `for width in [${PROBE_WIDTHS.join(', ')}] as [CGFloat] {`,
      '    print("\\(Int(width)) \\(TabBarMetrics.maxTabs(forWindowWidth: width))")',
      '}',
      // Sweep for the invariant assertions below.
      'for step in 12...100 {',
      '    let width = CGFloat(step) * 25',
      '    print("\\(Int(width)) \\(TabBarMetrics.maxTabs(forWindowWidth: width))")',
      '}',
      ''
    ].join('\n')
  );

  execFileSync('swiftc', ['-O', swiftFile, '-o', binary], { stdio: 'pipe' });
  const output = execFileSync(binary, { encoding: 'utf8' });

  maxTabs = new Map(
    output
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number])
  );
});

describe('Marker native tab-bar capacity', () => {
  it('caps a default 900pt window at the 7 tabs AppKit still renders full width', () => {
    // Measured: 5 tabs -> 176pt, 6 -> 146pt, 7 -> 125pt (all equal, all
    // clickable); 8 -> 64/96/120... (the left edge starts collapsing).
    expect(maxTabs.get(900)).toBe(7);
  });

  it('scales capacity with the window the user has actually sized', () => {
    expect(maxTabs.get(600)).toBe(4);
    expect(maxTabs.get(1200)).toBe(9);
    expect(maxTabs.get(1440)).toBe(11);
    expect(maxTabs.get(1728)).toBe(14);
    expect(maxTabs.get(2560)).toBe(21);
  });

  it('still allows tabbing in a window too narrow for two full-width tabs', () => {
    // A one-tab cap would mean "never tab", which is worse than slightly
    // narrow tabs. Zero/garbage widths must not produce 0 or a negative cap.
    expect(maxTabs.get(0)).toBe(2);
    expect(maxTabs.get(100)).toBe(2);
    expect(maxTabs.get(250)).toBe(2);
  });

  it('never lets an auto-tabbed group fall below AppKit full tab width', () => {
    // The guarantee that makes tabs clickable: at the cap, every tab still
    // gets at least preferredTabWidth (120pt) of the usable bar.
    for (const [width, cap] of maxTabs) {
      if (width < 265) continue;
      expect(cap).toBeGreaterThanOrEqual(2);
      expect((width - 25) / cap).toBeGreaterThanOrEqual(120);
    }
  });

  it('is monotonic in window width', () => {
    const widths = [...maxTabs.keys()].sort((a, b) => a - b);
    for (let i = 1; i < widths.length; i += 1) {
      expect(maxTabs.get(widths[i])!).toBeGreaterThanOrEqual(maxTabs.get(widths[i - 1])!);
    }
  });
});
