import { describe, expect, it } from 'vitest';
import { computeLineChanges, diffLines } from '../../src/webview/diff';

function apply(text: string, changes: { from: number; to: number; insert: string }[]): string {
  let out = text;
  for (const change of [...changes].reverse()) {
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  }
  return out;
}

describe('diffLines', () => {
  it('finds nothing in equal texts', () => {
    expect(diffLines(['a', 'b'], ['a', 'b'])).toEqual([]);
  });

  it('separates distant changes into hunks', () => {
    expect(diffLines(['a', 'b', 'c', 'd', 'e'], ['a', 'B', 'c', 'd', 'E'])).toEqual([
      { aFrom: 1, aTo: 2, bFrom: 1, bTo: 2 },
      { aFrom: 4, aTo: 5, bFrom: 4, bTo: 5 },
    ]);
  });

  it('reports insertions and deletions', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'c', 'd'])).toEqual([
      { aFrom: 1, aTo: 2, bFrom: 1, bTo: 1 },
      { aFrom: 3, aTo: 3, bFrom: 2, bTo: 3 },
    ]);
  });

  it('falls back to one hunk beyond the edit limit', () => {
    const a = Array.from({ length: 50 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 50 }, (_, i) => (i % 2 ? `b${i}` : `a${i}`));
    expect(diffLines(a, b, 10)).toEqual([{ aFrom: 1, aTo: 50, bFrom: 1, bTo: 50 }]);
    expect(diffLines(a, b).length).toBe(25);
  });
});

describe('computeLineChanges', () => {
  it('describes changed lines in new-text positions', () => {
    const { changes, regions } = computeLineChanges('a\nb\nc\nd\n', 'a\nB\nc\nd\nE\n');
    expect(apply('a\nb\nc\nd\n', changes)).toBe('a\nB\nc\nd\nE\n');
    expect(regions).toEqual([{ from: 2, to: 3 }, { from: 8, to: 9 }]);
  });

  it('keeps each change minimal inside its lines', () => {
    const { changes } = computeLineChanges('the cat sat\nend', 'the dog sat\nend');
    expect(changes).toEqual([{ from: 4, to: 7, insert: 'dog' }]);
  });

  it('places deletions between their neighbours, or after the last line', () => {
    expect(computeLineChanges('a\nb\nc', 'a\nc').regions).toEqual([{ from: 2, to: 2, deletion: 'before' }]);
    expect(computeLineChanges('a\nb', 'a').regions).toEqual([{ from: 1, to: 1, deletion: 'after' }]);
  });

  it.each([
    ['', 'x'], ['x', ''], ['a\n', 'a\nb\n'], ['a\nb\n', 'b\n'], ['\n\n', '\n'], ['a', 'a\n'],
    ['---\ntitle: x\n---\n', '\n---\ntitle: x\n---\n'], ['one\ntwo\nthree', 'zero\none\nthree\nfour'],
  ])('turns %j into %j exactly', (before, after) => {
    expect(apply(before, computeLineChanges(before, after).changes)).toBe(after);
  });

  it('round-trips random edits exactly, with ascending non-overlapping changes', () => {
    let seed = 7;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const words = ['alpha', 'beta', '', 'gamma', '- item', '| a | b |', '---', 'delta'];
    for (let round = 0; round < 300; round++) {
      const lines = Array.from({ length: random(12) }, () => words[random(words.length)]);
      const before = lines.join('\n');
      const edited = [...lines];
      for (let k = random(5); k > 0; k--) {
        const at = random(edited.length + 1);
        const op = random(3);
        if (op === 0) edited.splice(at, 0, words[random(words.length)]);
        else if (op === 1) edited.splice(at, 1);
        else edited[at] = `changed ${round}`;
      }
      const after = edited.join('\n') + (random(2) ? '\n' : '');
      const { changes, regions } = computeLineChanges(before, after);
      expect(apply(before, changes)).toBe(after);
      for (let i = 1; i < changes.length; i++) expect(changes[i].from).toBeGreaterThanOrEqual(changes[i - 1].to);
      expect(regions.length).toBe(changes.length);
      for (const region of regions) {
        expect(region.from).toBeGreaterThanOrEqual(0);
        expect(region.to).toBeLessThanOrEqual(after.length);
      }
    }
  });
});
