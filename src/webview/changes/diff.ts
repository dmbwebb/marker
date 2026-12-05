/**
 * Word-level diff of raw Markdown, for the changes view.
 *
 * Two passes: a line diff (core's Myers in ../diff) lines up the unchanged
 * lines, then each run of differing lines is diffed again by token (words,
 * whitespace runs, punctuation runs, comment markers). Runs that are whole
 * new or whole removed lines become block changes; a run rewritten beyond
 * recognition becomes a block replacement. A small cleanup then merges the
 * noise a raw word diff leaves (single spaces or a comma kept between two
 * edits, `**` added around a word) so each change reads as one edit.
 *
 * Bounded: the token diff gives up past a number of edits per run and past a
 * time budget for the whole document; what is left is shown line by line
 * (`coarse` says so).
 */
import { diffLines } from '../diff';

/** Old text [aFrom, aTo) became new text [bFrom, bTo). One side may be empty. */
export interface Edit {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

export interface DiffChange extends Edit {
  /**
   * Whole lines: inserted lines (A side empty), removed lines (B side empty),
   * or lines rewritten beyond word-by-word reading (both sides).
   */
  block: boolean;
}

export interface DiffResult {
  changes: DiffChange[];
  /** Part of the document was compared line by line only (too big or too slow). */
  coarse: boolean;
}

export interface DiffOptions {
  /** Merge the noise of a raw word diff (default true). Attribution diffs turn it off. */
  cleanup?: boolean;
  /** Time for the whole word-level pass before falling back to lines (ms, default 120). */
  budgetMs?: number;
  /** Token edits per run of changed lines before that run falls back to lines (default 1500). */
  maxTokenEdits?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/** Below this share of matching words a rewritten run shows as removed and new lines. */
const BLOCK_SIMILARITY = 0.3;
/** Runs with more tokens than this are compared line by line. */
const MAX_RUN_TOKENS = 60000;
const LINE_EDITS = 4000;

/* ---------- tokens ---------- */

// Comment markers stay whole; words keep inner apostrophes (Friday’s); runs of
// one punctuation character stay together (`**`, `##`, `---`); every line
// break is its own token. Every character falls in exactly one token.
const TOKEN = /<!--\/?c\d+-->|[\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*|\n|[^\S\n]+|([^\p{L}\p{M}\p{N}_\s])\1*/gu;

/** Token boundaries of `text`: starts of every token, then text.length. */
export function tokenize(text: string): number[] {
  const starts: number[] = [];
  TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN.exec(text))) starts.push(m.index);
  starts.push(text.length);
  return starts;
}

/* ---------- Myers on interned sequences ---------- */

/**
 * Matched index pairs between A and B (ascending), by Myers' O(ND) algorithm,
 * or null past `maxEdits` edits or the deadline.
 */
function myersMatches(A: Int32Array, B: Int32Array, maxEdits: number, deadline: number, now: () => number): Array<[number, number]> | null {
  const N = A.length;
  const M = B.length;
  const max = Math.min(N + M, maxEdits);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    if ((d & 31) === 31 && now() > deadline) return null;
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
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
  return matches.reverse();
}

/* ---------- word diff of one run ---------- */

const WORDY = /[\p{L}\p{N}]/u;
const SYNTAX_ONLY = /^[^\p{L}\p{N}\s]*$/u;

interface RunResult {
  edits: Edit[];
  /** Share of word characters that matched, 0..1. */
  similarity: number;
}

/**
 * Token diff of a[a0, a1) against b[b0, b1). Edits are in absolute offsets.
 * Null when it gives up (too many edits, past the deadline).
 */
function diffRun(
  a: string, a0: number, a1: number,
  b: string, b0: number, b1: number,
  maxEdits: number, deadline: number, now: () => number,
): RunResult | null {
  const sa = a.slice(a0, a1);
  const sb = b.slice(b0, b1);
  const ta = tokenize(sa);
  const tb = tokenize(sb);
  const n = ta.length - 1;
  const m = tb.length - 1;
  if (n + m > MAX_RUN_TOKENS) return null;
  const ids = new Map<string, number>();
  const intern = (s: string): number => {
    let id = ids.get(s);
    if (id === undefined) ids.set(s, id = ids.size);
    return id;
  };
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  for (let i = 0; i < n; i++) A[i] = intern(sa.slice(ta[i], ta[i + 1]));
  for (let j = 0; j < m; j++) B[j] = intern(sb.slice(tb[j], tb[j + 1]));

  // Common leading tokens never reach Myers. Trailing ones do: trimming them
  // would tie a sentence's full stop to the last one in the new text
  // ("seasn." to "season. More." must keep "." after "season").
  let start = 0;
  while (start < n && start < m && A[start] === B[start]) start++;
  let matches: Array<[number, number]> = [];
  if (start < n && start < m) {
    const inner = myersMatches(A.subarray(start), B.subarray(start), maxEdits, deadline, now);
    if (!inner) return null;
    matches = inner.map(([i, j]) => [i + start, j + start] as [number, number]);
  }
  const all: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) all.push([i, i]);
  all.push(...matches);

  const edits: Edit[] = [];
  let matchedWord = 0;
  let pa = 0;
  let pb = 0;
  const flush = (ia: number, ib: number): void => {
    if (ia > pa || ib > pb) edits.push({ aFrom: a0 + ta[pa], aTo: a0 + ta[ia], bFrom: b0 + tb[pb], bTo: b0 + tb[ib] });
  };
  for (const [i, j] of all) {
    flush(i, j);
    const tok = sa.slice(ta[i], ta[i + 1]);
    if (WORDY.test(tok)) matchedWord += tok.length;
    pa = i + 1;
    pb = j + 1;
  }
  flush(n, m);
  const wordChars = (s: string): number => {
    let count = 0;
    for (const ch of s) if (WORDY.test(ch)) count++;
    return count;
  };
  // Against the shorter side: text added to a kept sentence is not a rewrite.
  const least = Math.min(wordChars(sa), wordChars(sb));
  return { edits, similarity: least ? matchedWord / least : 1 };
}

/* ---------- cleanup ---------- */

const wordCount = (s: string): number => s.split(/\s+/).filter(w => WORDY.test(w)).length;

function editLength(e: Edit): number {
  return Math.max(e.aTo - e.aFrom, e.bTo - e.bFrom);
}

const COMMENT_MARKERS = /<!--\/?c\d+-->/g;

/** Text that is nothing but Marker comment markers (and the line breaks of marker lines). */
function onlyMarkers(s: string): boolean {
  return s.includes('<!--') && !s.replace(COMMENT_MARKERS, '').trim();
}

/**
 * An edit that only adds or removes comment markers (a comment made or
 * deleted). Rendered layouts hide those, so they must never be merged with
 * the visible text around them: "mat" with a comment on it is not a change.
 */
function markerEdit(a: string, b: string, e: Edit): boolean {
  const del = a.slice(e.aFrom, e.aTo);
  const ins = b.slice(e.bFrom, e.bTo);
  return (!del || onlyMarkers(del)) && (!ins || onlyMarkers(ins));
}

/** Whether the equal text between two edits reads better as part of one change. */
function shouldMerge(a: string, b: string, left: Edit, right: Edit): boolean {
  if (markerEdit(a, b, left) || markerEdit(a, b, right)) return false;
  // Whole new or removed lines (a paragraph, the comment block) stay blocks
  // of their own, never glued to an edit inside the line before them.
  if (isBlockEdit(a, b, left) || isBlockEdit(a, b, right)) return false;
  const eq = a.slice(left.aTo, right.aFrom);
  if (eq.includes('\n')) return false;
  if (/^[^\S\n]+$/.test(eq)) return true;
  const words = wordCount(eq);
  const short = words <= 3 && eq.length <= 16;
  const editWords = (e: Edit): number => Math.max(wordCount(a.slice(e.aFrom, e.aTo)), wordCount(b.slice(e.bFrom, e.bTo)));
  const within = (k: number): boolean => k * eq.length <= editLength(left) && k * eq.length <= editLength(right);
  // diff-match-patch's semantic rule: a short unchanged run no longer than
  // the edits on both sides is part of a rewrite, when one of them rewrites
  // two or more words. Single-word typo fixes either side of a word stay apart.
  if (short && words >= 1 && within(1) && (editWords(left) >= 2 || editWords(right) >= 2)) return true;
  if (words >= 1 && words <= 2 && within(2)) return true;
  // A punctuation-only deletion never stands alone beside a nearby edit
  // ("twice; both times the backup ran" rewritten reads as one change).
  const punctuationGone = (e: Edit): boolean => e.aTo > e.aFrom && !WORDY.test(a.slice(e.aFrom, e.aTo));
  if (short && (punctuationGone(left) || punctuationGone(right))) return true;
  // Markup added or removed around text (`**word**`, `[word](url)`): one change.
  const syntaxOnly = (e: Edit): boolean => SYNTAX_ONLY.test(a.slice(e.aFrom, e.aTo)) && SYNTAX_ONLY.test(b.slice(e.bFrom, e.bTo));
  const ls = syntaxOnly(left);
  const rs = syntaxOnly(right);
  if (ls && rs && eq.length <= 80) return true;
  if ((ls || rs) && !/\s/.test(eq) && eq.length <= 40) return true;
  return false;
}

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;
const isWordAt = (text: string, pos: number): boolean => pos >= 0 && pos < text.length && WORD_CHAR.test(text[pos]);

/**
 * A short punctuation or space edit glued to words on both sides
 * ("time preference" to "time-preference") grows to cover those words, so
 * it reads as the word that changed.
 */
function growGlued(a: string, b: string, edits: Edit[]): void {
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    const da = a.slice(e.aFrom, e.aTo);
    const db = b.slice(e.bFrom, e.bTo);
    if (da.length > 3 || db.length > 3 || !SYNTAX_ONLY.test(da.replace(/ /g, '')) || !SYNTAX_ONLY.test(db.replace(/ /g, ''))) continue;
    if (!isWordAt(b, e.bFrom - 1) || !isWordAt(b, e.bTo)) continue;
    const prevB = i > 0 ? edits[i - 1].bTo : 0;
    const nextB = i + 1 < edits.length ? edits[i + 1].bFrom : b.length;
    let left = 0;
    while (e.bFrom - left - 1 >= prevB && isWordAt(b, e.bFrom - left - 1)) left++;
    let right = 0;
    while (e.bTo + right < nextB && isWordAt(b, e.bTo + right)) right++;
    edits[i] = { aFrom: e.aFrom - left, aTo: e.aTo + right, bFrom: e.bFrom - left, bTo: e.bTo + right };
  }
}

/**
 * How good a place the boundary before `pos` is for a change to start or end
 * (after diff-match-patch's semantic score): blank line > line break > end of
 * a sentence > whitespace > punctuation > inside a word.
 */
function boundaryScore(text: string, pos: number): number {
  if (pos <= 0 || pos >= text.length) return 6;
  const c1 = text[pos - 1];
  const c2 = text[pos];
  const nonWord1 = !WORDY.test(c1);
  const nonWord2 = !WORDY.test(c2);
  const space1 = nonWord1 && /\s/.test(c1);
  const space2 = nonWord2 && /\s/.test(c2);
  const break1 = c1 === '\n';
  const break2 = c2 === '\n';
  if ((break1 && break2) || (break1 && text[pos - 2] === '\n') || (break2 && text[pos + 1] === '\n')) return 5;
  if (break1 || break2) return 4;
  if (nonWord1 && !space1 && space2) return 3;
  if (space1 || space2) return 2;
  if (nonWord1 || nonWord2) return 1;
  return 0;
}

const COMBINING = /\p{M}/u;

/** Whether the boundary before `pos` falls inside one character: a surrogate pair, or before a combining mark. */
function insideChar(text: string, pos: number): boolean {
  if (pos <= 0 || pos >= text.length) return false;
  const c = text.charCodeAt(pos);
  if (c >= 0xdc00 && c <= 0xdfff) {
    const p = text.charCodeAt(pos - 1);
    if (p >= 0xd800 && p <= 0xdbff) return true;
  }
  return COMBINING.test(text[pos]);
}

/**
 * Slides each one-sided edit through the equal text around it to where it
 * starts and ends at the best boundaries (later on ties): "failures[. Ask
 * Sam … January]." becomes "failures.[ Ask Sam … January.]".
 */
function slide(a: string, b: string, edits: Edit[]): void {
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    const ins = e.bTo > e.bFrom;
    if (ins === (e.aTo > e.aFrom)) continue;
    const text = ins ? b : a;
    let from = ins ? e.bFrom : e.aFrom;
    let to = ins ? e.bTo : e.aTo;
    const lo = i > 0 ? (ins ? edits[i - 1].bTo : edits[i - 1].aTo) : 0;
    const hi = i + 1 < edits.length ? (ins ? edits[i + 1].bFrom : edits[i + 1].aFrom) : text.length;
    // Leftmost place it can start, then try every place rightwards.
    while (from > lo && text[from - 1] === text[to - 1]) {
      from--;
      to--;
    }
    // Where the token diff put it (token boundaries never split a character), unless a better place is found.
    let best = ins ? e.bFrom : e.aFrom;
    let bestScore = -1;
    for (let f = from, t = to; ; f++, t++) {
      const score = boundaryScore(text, f) + boundaryScore(text, t);
      // Sliding goes by UTF-16 unit: never stop inside an emoji (or before a combining mark).
      if (score >= bestScore && !insideChar(text, f) && !insideChar(text, t)) {
        bestScore = score;
        best = f;
      }
      if (t >= hi || text[f] !== text[t]) break;
    }
    const shift = best - (ins ? e.bFrom : e.aFrom);
    if (shift) edits[i] = { aFrom: e.aFrom + shift, aTo: e.aTo + shift, bFrom: e.bFrom + shift, bTo: e.bTo + shift };
  }
}

/**
 * Merges edits whose equal gap is noise, and slides one-sided edits to
 * clean boundaries; ascending, non-overlapping in and out. `canMerge` can
 * veto a merge (attribution keeps different authors' edits apart).
 */
export function cleanupEdits(a: string, b: string, input: Edit[], canMerge?: (left: Edit, right: Edit) => boolean): Edit[] {
  const edits = input.map(e => ({ ...e }));
  growGlued(a, b, edits);
  const out = mergeNoise(a, b, edits, canMerge);
  slide(a, b, out);
  return out;
}

function mergeNoise(a: string, b: string, out: Edit[], canMerge?: (left: Edit, right: Edit) => boolean): Edit[] {
  let i = 0;
  while (i < out.length - 1) {
    const left = out[i];
    const right = out[i + 1];
    // Adjacent edits (no gap at all) always join.
    const join = left.aTo === right.aFrom && left.bTo === right.bFrom || shouldMerge(a, b, left, right);
    if (join && (!canMerge || canMerge(left, right))) {
      out.splice(i, 2, { aFrom: left.aFrom, aTo: right.aTo, bFrom: left.bFrom, bTo: right.bTo });
      if (i > 0) i--;
    } else {
      i++;
    }
  }
  return out;
}

/* ---------- block detection ---------- */

/** Whether text[from, to) is whole lines of `text` with something visible in them. */
function wholeLines(text: string, from: number, to: number): boolean {
  if (to <= from) return false;
  const piece = text.slice(from, to);
  if (!piece.trim()) return false;
  // One line exactly, or text that starts on a line boundary (a line start,
  // or the break ending the line before) and ends on one.
  if (isLineStart(text, from) && isLineEnd(text, to)) return true;
  const startOk = isLineStart(text, from) || piece[0] === '\n';
  const endOk = isLineEnd(text, to) || piece[piece.length - 1] === '\n';
  return startOk && endOk && piece.includes('\n');
}

/** Whether a one-sided edit adds or removes whole lines. */
export function isBlockEdit(a: string, b: string, e: Edit): boolean {
  const del = e.aTo > e.aFrom;
  const ins = e.bTo > e.bFrom;
  if (ins && !del) return wholeLines(b, e.bFrom, e.bTo);
  if (del && !ins) return wholeLines(a, e.aFrom, e.aTo);
  return false;
}

/* ---------- splitting ---------- */

const isLineStart = (text: string, pos: number): boolean => pos === 0 || text[pos - 1] === '\n';
const isLineEnd = (text: string, pos: number): boolean => pos === text.length || text[pos] === '\n';

/**
 * Pieces of a one-sided range [from, to) of `text`: text finishing the line it
 * starts in, then whole lines grouped into blocks (a paragraph, a heading, a
 * run of list items; the blank lines before a block go with it), then text
 * starting the line it ends in. Unsplit unless whole visible lines are in it.
 */
function splitRange(text: string, from: number, to: number): Array<[number, number]> {
  const piece = text.slice(from, to);
  const first = piece.indexOf('\n');
  if (first < 0) return [[from, to]];
  let head = from;
  if (!isLineStart(text, from)) head = from + first;
  let tail = to;
  if (!isLineEnd(text, to)) tail = from + piece.lastIndexOf('\n') + 1;
  if (tail <= head || !wholeLines(text, head, tail)) return [[from, to]];
  const out: Array<[number, number]> = [];
  if (head > from) out.push([from, head]);
  // Blocks: break before each non-blank line that follows a blank one.
  let start = head;
  let pos = head;
  let sawBlank = false;
  let sawText = false;
  while (pos < tail) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 || nl >= tail ? tail : nl + 1;
    const line = text.slice(pos, end);
    const blank = !line.trim();
    if (!blank && sawBlank && sawText) {
      out.push([start, pos]);
      start = pos;
      sawText = false;
    }
    if (blank) sawBlank = true;
    else {
      sawText = true;
      sawBlank = false;
    }
    pos = end;
  }
  if (start < tail) out.push([start, tail]);
  // A trailing piece with nothing visible joins the block before it.
  const last = out[out.length - 1];
  if (out.length > 1 && !text.slice(last[0], last[1]).trim()) {
    out.pop();
    out[out.length - 1][1] = last[1];
  }
  if (tail < to) out.push([tail, to]);
  return out;
}

/**
 * A replacement inside one line whose other side runs on into whole lines
 * ("near" to "close\n\nA new paragraph."): the replaced words, then the
 * lines, so the lines are a block of their own (and a comment block added
 * after the last line is never part of a visible change).
 */
function splitTrailingLines(a: string, b: string, changes: readonly DiffChange[]): DiffChange[] {
  const out: DiffChange[] = [];
  for (const c of changes) {
    const del = a.slice(c.aFrom, c.aTo);
    const ins = b.slice(c.bFrom, c.bTo);
    if (!del || !ins || del.includes('\n') === ins.includes('\n')) {
      out.push(c);
      continue;
    }
    const k = (del.includes('\n') ? del : ins).indexOf('\n');
    const [text, from, to] = del.includes('\n') ? [a, c.aFrom, c.aTo] : [b, c.bFrom, c.bTo];
    if (!wholeLines(text, from + k, to)) {
      out.push(c);
      continue;
    }
    const head: Edit = del.includes('\n')
      ? { aFrom: c.aFrom, aTo: c.aFrom + k, bFrom: c.bFrom, bTo: c.bTo }
      : { aFrom: c.aFrom, aTo: c.aTo, bFrom: c.bFrom, bTo: c.bFrom + k };
    const tail: Edit = del.includes('\n')
      ? { aFrom: c.aFrom + k, aTo: c.aTo, bFrom: c.bTo, bTo: c.bTo }
      : { aFrom: c.aTo, aTo: c.aTo, bFrom: c.bFrom + k, bTo: c.bTo };
    out.push({ ...head, block: c.block }, { ...tail, block: isBlockEdit(a, b, tail) });
  }
  return out;
}

/** One-sided changes broken at line ends and blank lines, so each block is its own change. */
function splitChanges(a: string, b: string, input: DiffChange[]): DiffChange[] {
  const changes = splitTrailingLines(a, b, input);
  const out: DiffChange[] = [];
  for (const c of changes) {
    const ins = c.bTo > c.bFrom;
    const del = c.aTo > c.aFrom;
    if (ins === del) {
      out.push(c);
      continue;
    }
    const pieces = ins ? splitRange(b, c.bFrom, c.bTo) : splitRange(a, c.aFrom, c.aTo);
    if (pieces.length === 1) {
      out.push(c);
      continue;
    }
    for (const [from, to] of pieces) {
      const e: Edit = ins
        ? { aFrom: c.aFrom, aTo: c.aFrom, bFrom: from, bTo: to }
        : { aFrom: from, aTo: to, bFrom: c.bFrom, bTo: c.bFrom };
      out.push({ ...e, block: isBlockEdit(a, b, e) });
    }
  }
  return out;
}

/**
 * Added or removed lines that start with a blank line slide down while they
 * can, so the run starts at its text and the blank line separating it goes
 * last ("## Budget" + blank, not blank + "## Budget").
 */
function slideBlankLines(al: readonly string[], bl: readonly string[], hunks: Array<{ aFrom: number; aTo: number; bFrom: number; bTo: number }>): void {
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    const ins = h.aFrom === h.aTo;
    if (ins === (h.bFrom === h.bTo)) continue;
    const lines = ins ? bl : al;
    const next = hunks[i + 1];
    for (;;) {
      const from = ins ? h.bFrom : h.aFrom;
      const to = ins ? h.bTo : h.aTo;
      const limit = next ? (ins ? next.bFrom : next.aFrom) : lines.length;
      if (to >= limit || lines[from].trim() || lines[from] !== lines[to]) break;
      h.aFrom++; h.aTo++; h.bFrom++; h.bTo++;
    }
  }
}

/* ---------- the diff ---------- */

function lineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length + 1);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = pos;
    pos += lines[i].length + 1;
  }
  starts[lines.length] = pos;
  return starts;
}

/**
 * Changes that turn `a` (the older text) into `b`, ascending and
 * non-overlapping on both sides. Both texts use `\n` line breaks.
 */
export function diffTexts(a: string, b: string, options: DiffOptions = {}): DiffResult {
  if (a === b) return { changes: [], coarse: false };
  const now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const deadline = now() + (options.budgetMs ?? 120);
  const maxEdits = options.maxTokenEdits ?? 1500;
  const cleanup = options.cleanup !== false;
  const al = a.split('\n');
  const bl = b.split('\n');
  const as = lineStarts(al);
  const bs = lineStarts(bl);
  const lineEnd = (lines: string[], starts: number[], i: number): number => starts[i] + lines[i].length;
  const changes: DiffChange[] = [];
  let coarse = false;

  const hunks = diffLines(al, bl, LINE_EDITS);
  slideBlankLines(al, bl, hunks);
  for (const h of hunks) {
    if (h.aFrom === h.aTo || h.bFrom === h.bTo) {
      // Whole lines added or removed: a block (one side has no lines).
      const ins = h.aFrom === h.aTo;
      const [lines, starts, from, to, text] = ins ? [bl, bs, h.bFrom, h.bTo, b] : [al, as, h.aFrom, h.aTo, a];
      const [otherLines, otherStarts, at, otherText] = ins ? [al, as, h.aFrom, a] : [bl, bs, h.bFrom, b];
      let pFrom: number;
      let pTo: number;
      let q: number;
      if (to < lines.length) {
        pFrom = starts[from];
        pTo = starts[to];
        q = at < otherLines.length ? otherStarts[at] : otherText.length;
      } else {
        // Removed or added at the very end: take the line break before them.
        pFrom = Math.max(0, starts[from] - 1);
        pTo = text.length;
        q = otherText.length;
      }
      const block = wholeLines(text, pFrom, pTo);
      changes.push(ins
        ? { aFrom: q, aTo: q, bFrom: pFrom, bTo: pTo, block }
        : { aFrom: pFrom, aTo: pTo, bFrom: q, bTo: q, block });
      continue;
    }
    const a0 = as[h.aFrom];
    const a1 = lineEnd(al, as, h.aTo - 1);
    const b0 = bs[h.bFrom];
    const b1 = lineEnd(bl, bs, h.bTo - 1);
    const run = now() > deadline ? null : diffRun(a, a0, a1, b, b0, b1, maxEdits, deadline, now);
    if (!run) {
      coarse = true;
      changes.push({ aFrom: a0, aTo: a1, bFrom: b0, bTo: b1, block: true });
      continue;
    }
    if (cleanup && run.similarity < BLOCK_SIMILARITY && wholeLines(a, a0, a1) && wholeLines(b, b0, b1)) {
      changes.push({ aFrom: a0, aTo: a1, bFrom: b0, bTo: b1, block: true });
      continue;
    }
    const edits = cleanup ? cleanupEdits(a, b, run.edits) : run.edits;
    for (const e of edits) changes.push({ ...e, block: isBlockEdit(a, b, e) });
  }
  return { changes: cleanup ? splitChanges(a, b, changes) : changes, coarse };
}

/** Block flags and block splitting for edits made some other way (attribution composes its own). */
export function finalizeEdits(a: string, b: string, edits: readonly Edit[]): DiffChange[] {
  return splitChanges(a, b, edits.map(e => ({ ...e, block: isBlockEdit(a, b, e) })));
}

/**
 * An edit without the words its two sides share at either end (text deleted
 * and put back); null if nothing is left. Shared punctuation alone stays in
 * the edit: "." replaced by "? Four." keeps its full stop as replaced.
 */
export function trimEdit(a: string, b: string, e: Edit): Edit | null {
  const sa = a.slice(e.aFrom, e.aTo);
  const sb = b.slice(e.bFrom, e.bTo);
  if (sa === sb) return null;
  if (!sa || !sb) return e;
  const ta = tokenize(sa);
  const tb = tokenize(sb);
  const tok = (s: string, t: number[], i: number): string => s.slice(t[i], t[i + 1]);
  const n = ta.length - 1;
  const m = tb.length - 1;
  let head = 0;
  while (head < n && head < m && tok(sa, ta, head) === tok(sb, tb, head)) head++;
  if (!WORDY.test(sa.slice(0, ta[head]))) head = 0;
  let tail = 0;
  while (tail < n - head && tail < m - head && tok(sa, ta, n - 1 - tail) === tok(sb, tb, m - 1 - tail)) tail++;
  if (!WORDY.test(sa.slice(ta[n - tail]))) tail = 0;
  const out = { aFrom: e.aFrom + ta[head], aTo: e.aFrom + ta[n - tail], bFrom: e.bFrom + tb[head], bTo: e.bFrom + tb[m - tail] };
  return out.aTo > out.aFrom || out.bTo > out.bFrom ? out : null;
}

/** Applies `changes` (from diffTexts(a, b)) to `a`; yields `b`. For tests and reverts. */
export function applyChanges(a: string, b: string, changes: readonly Edit[]): string {
  let out = '';
  let pos = 0;
  for (const c of changes) {
    out += a.slice(pos, c.aFrom) + b.slice(c.bFrom, c.bTo);
    pos = c.aTo;
  }
  return out + a.slice(pos);
}
