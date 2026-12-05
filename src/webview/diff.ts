/**
 * Compute the minimal change between old and new content by finding
 * the common prefix and suffix. This lets CodeMirror preserve its
 * viewport and scroll position for unchanged regions.
 */
export function computeMinimalChange(
  oldContent: string,
  newContent: string
): { from: number; to: number; insert: string } | null {
  if (oldContent === newContent) return null;

  const oldLen = oldContent.length;
  const newLen = newContent.length;

  // Find common prefix
  let prefixLen = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefixLen < minLen && oldContent.charCodeAt(prefixLen) === newContent.charCodeAt(prefixLen)) {
    prefixLen++;
  }

  // Find common suffix (don't overlap with prefix)
  let suffixLen = 0;
  while (
    suffixLen < (oldLen - prefixLen) &&
    suffixLen < (newLen - prefixLen) &&
    oldContent.charCodeAt(oldLen - 1 - suffixLen) === newContent.charCodeAt(newLen - 1 - suffixLen)
  ) {
    suffixLen++;
  }

  return {
    from: prefixLen,
    to: oldLen - suffixLen,
    insert: newContent.slice(prefixLen, newLen - suffixLen),
  };
}

/** A run of differing lines: old lines [aFrom, aTo) became new lines [bFrom, bTo). */
export interface LineHunk {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

/**
 * A changed place in the NEW text. `from`..`to` spans whole new lines (the end
 * of the last line, without its line break). A pure deletion has from === to
 * and says where the lines went missing: at the top of the line starting at
 * `from` ('before'), or below the last line when they were removed from the
 * end ('after').
 */
export interface ChangedRegion {
  from: number;
  to: number;
  deletion?: 'before' | 'after';
}

export interface LineChanges {
  /** Non-overlapping, ascending changes against the OLD text. */
  changes: { from: number; to: number; insert: string }[];
  /** One region per hunk, ascending, in NEW-text positions. */
  regions: ChangedRegion[];
}

/** Myers' algorithm gives up beyond this many line edits and reports one hunk. */
const MAX_LINE_EDITS = 1000;

/**
 * Line-level diff (Myers' O(ND) algorithm, after trimming common leading and
 * trailing lines). Returns the hunks in ascending order; when the two texts
 * differ in more than `maxEdits` lines the differing middle is one hunk.
 */
export function diffLines(a: readonly string[], b: readonly string[], maxEdits = MAX_LINE_EDITS): LineHunk[] {
  const n = a.length;
  const m = b.length;
  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start++;
  let endA = n;
  let endB = m;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return [];
  const whole = [{ aFrom: start, aTo: endA, bFrom: start, bTo: endB }];
  if (start === endA || start === endB) return whole;
  return myers(a, b, start, endA, start, endB, maxEdits) ?? whole;
}

function myers(
  a: readonly string[], b: readonly string[],
  a0: number, a1: number, b0: number, b1: number, maxEdits: number,
): LineHunk[] | null {
  const ids = new Map<string, number>();
  const intern = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    return id;
  };
  const N = a1 - a0;
  const M = b1 - b0;
  const A = Int32Array.from({ length: N }, (_, i) => intern(a[a0 + i]));
  const B = Int32Array.from({ length: M }, (_, i) => intern(b[b0 + i]));
  const max = Math.min(N + M, maxEdits);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds V after step d for diagonals k in [-d, d], at index k + d.
  // The walk back reads only the steps before the last, so that one is not kept.
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
        ? v[off + k + 1]
        : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        found = d;
        break outer;
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;

  // Walk back through the trace collecting the matched (equal) line pairs.
  const matches: Array<[number, number]> = [];
  let x = N;
  let y = M;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const at = (k: number): number => prev[k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const midX = down ? prevX : prevX + 1;
    const midY = midX - k;
    while (x > midX && y > midY) {
      x--;
      y--;
      matches.push([x, y]);
    }
    x = prevX;
    y = prevX - prevK;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    matches.push([x, y]);
  }
  matches.reverse();

  const hunks: LineHunk[] = [];
  let pa = 0;
  let pb = 0;
  const flush = (ta: number, tb: number): void => {
    if (ta > pa || tb > pb) hunks.push({ aFrom: a0 + pa, aTo: a0 + ta, bFrom: b0 + pb, bTo: b0 + tb });
  };
  for (const [ma, mb] of matches) {
    flush(ma, mb);
    pa = ma + 1;
    pb = mb + 1;
  }
  flush(N, M);
  return hunks;
}

function lineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length + 1);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = pos;
    pos += lines[i].length + 1;
  }
  starts[lines.length] = pos; // one past a virtual final line break
  return starts;
}

/**
 * The line-level changes that turn `oldText` into `newText` (both with `\n`
 * line breaks): one minimal character change per differing run of lines, and
 * where each run sits in the new text. Applying every change to `oldText`
 * yields `newText` exactly.
 */
export function computeLineChanges(oldText: string, newText: string): LineChanges {
  if (oldText === newText) return { changes: [], regions: [] };
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const aStart = lineStarts(a);
  const bStart = lineStarts(b);
  const changes: LineChanges['changes'] = [];
  const regions: ChangedRegion[] = [];

  for (const hunk of diffLines(a, b)) {
    const inserted = b.slice(hunk.bFrom, hunk.bTo);
    let from: number;
    let to: number;
    let insert: string;
    if (hunk.aTo < a.length) {
      // An unchanged line follows: swap whole lines, each with its line break.
      from = aStart[hunk.aFrom];
      to = aStart[hunk.aTo];
      insert = inserted.map(line => line + '\n').join('');
    } else if (hunk.aFrom > 0) {
      // The run reaches the end: swap the line break before each line instead.
      from = aStart[hunk.aFrom] - 1;
      to = oldText.length;
      insert = inserted.map(line => '\n' + line).join('');
    } else {
      from = 0;
      to = oldText.length;
      insert = inserted.join('\n');
    }
    // Keep the change minimal so the caret and widgets inside a touched line
    // map as they would for a hand edit.
    const minimal = computeMinimalChange(oldText.slice(from, to), insert);
    if (minimal) changes.push({ from: from + minimal.from, to: from + minimal.to, insert: minimal.insert });

    if (hunk.bFrom < hunk.bTo) {
      regions.push({ from: bStart[hunk.bFrom], to: bStart[hunk.bTo - 1] + b[hunk.bTo - 1].length });
    } else if (hunk.bFrom < b.length) {
      regions.push({ from: bStart[hunk.bFrom], to: bStart[hunk.bFrom], deletion: 'before' });
    } else {
      regions.push({ from: newText.length, to: newText.length, deletion: 'after' });
    }
  }
  return { changes, regions };
}
