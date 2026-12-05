/**
 * Comments stored in the Markdown file itself, invisible to other renderers.
 *
 * Commented text sits between two HTML comments, `<!--c1-->text<!--/c1-->`
 * (on lines of their own around a code block, table, diagram or maths), and
 * every thread lives in one HTML comment block, normally at the end:
 *
 *   <!-- Comments (Marker)
 *   c1 on "response rate held above 91%"
 *     Duncan 2026-10-31 14:02: Is this weighted?
 *     Claude 2026-10-31 14:05: Unweighted. Weighted it is 89.4%.
 *       A second paragraph is indented four spaces.
 *   c4 on "balance tables" (resolved)
 *     Duncan 2026-10-30 17:20: Use the 18 sampled villages.
 *   -->
 *
 * Agents read and write the same format, so parsing is lenient (a comment
 * without a time, extra spaces) and every edit here touches only the lines it
 * must, leaving anything it does not understand in place.
 */

export interface CommentEntry {
  author: string;
  /** Local time as written, `YYYY-MM-DD HH:MM`, or '' when absent. */
  time: string;
  text: string;
  /** The comment's lines in the document: its first line's start to its last line's end. */
  from: number;
  to: number;
}

export interface CommentThread {
  id: string;
  quote: string;
  resolved: boolean;
  comments: CommentEntry[];
  /** Header line start to the end of the thread's last line. */
  from: number;
  to: number;
  headerTo: number;
}

export interface CommentBlock {
  /** Start of the `<!-- Comments` line to the end of the closing `-->` line. */
  from: number;
  to: number;
  /** Start of the closing `-->` (its line, or within the last line when written there): new threads go in front of it. */
  closeFrom: number;
  /** The `-->` ends a comment line rather than standing alone. */
  closeInline: boolean;
  /** Where the `-->` itself starts. */
  closeAt: number;
  /** What the editor hides: the block, plus the blank lines before it when nothing follows. */
  hideFrom: number;
  hideTo: number;
  threads: CommentThread[];
}

export interface Marker {
  id: string;
  close: boolean;
  from: number;
  to: number;
  /** Alone on its line: the whole line (and its break) is hidden. */
  line: boolean;
  lineFrom: number;
  lineTo: number;
}

export interface Anchor {
  id: string;
  /** The commented text, between the markers (equal when it was all deleted). */
  from: number;
  to: number;
  /** Around whole blocks (markers on lines of their own). */
  block: boolean;
}

export interface ParsedComments {
  block: CommentBlock | null;
  markers: Marker[];
  anchors: Map<string, Anchor>;
}

export const EMPTY_COMMENTS: ParsedComments = { block: null, markers: [], anchors: new Map() };

const MARKER = /<!--(\/?)(c\d+)-->/g;
const BLOCK_START = /^<!--[ \t]*comments[ \t]*(?:\(marker\))?[ \t]*$/i;
const THREAD_HEADER = /^[ \t]*(c\d+)[ \t]+on[ \t]+"((?:[^"\\]|\\.)*)"[ \t]*(\(resolved\))?[ \t]*$/i;
const COMMENT_TIMED = /^[ \t]{1,3}(\S[^:]*?)[ \t]+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)[ \t]*:[ \t]?(.*)$/;
const INLINE_CLOSE = /(^|[^\\])-->[ \t]*$/;
const COMMENT_PLAIN = /^[ \t]{1,3}(\S[^:]*?)[ \t]*:[ \t]?(.*)$/;
const CONTINUATION = /^(?: {4}|\t)(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export const BLOCK_HEADER = '<!-- Comments (Marker)';

/** `-->` would end the HTML comment early, so text stores it as `--\>`. */
export function escapeText(text: string): string {
  return text.replace(/--(\\*)>/g, (_, slashes: string) => `--\\${slashes}>`);
}

export function unescapeText(text: string): string {
  return text.replace(/--\\(\\*)>/g, (_, slashes: string) => `--${slashes}>`);
}

function escapeQuote(quote: string): string {
  return escapeText(quote.replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
}

function unescapeQuote(quote: string): string {
  return unescapeText(quote).replace(/\\(.)/g, '$1');
}

/** The offset of every line start. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** Fenced code ranges by line scanning: markers inside them are code, not comments. */
function fencedRanges(text: string, starts: number[]): Array<[number, number]> {
  if (text.indexOf('```') < 0 && text.indexOf('~~~') < 0) return [];
  const ranges: Array<[number, number]> = [];
  let open: { char: string; len: number; from: number } | null = null;
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
    const line = text.slice(from, end);
    const m = FENCE.exec(line);
    if (!open) {
      if (m) open = { char: m[1][0], len: m[1].length, from };
    } else if (m && m[1][0] === open.char && m[1].length >= open.len && line.trim() === m[1]) {
      ranges.push([open.from, end]);
      open = null;
    }
  }
  if (open) ranges.push([open.from, text.length]);
  return ranges;
}

/** Whether column `col` of `line` is inside a backtick code span. */
function inCodeSpan(line: string, col: number): boolean {
  for (let i = line.indexOf('`'); i >= 0 && i < col;) {
    let n = 1;
    while (line[i + n] === '`') n++;
    // The span closes at the next run of exactly n backticks.
    let close = -1;
    for (let j = line.indexOf('`', i + n); j >= 0; j = line.indexOf('`', j)) {
      let m = 1;
      while (line[j + m] === '`') m++;
      if (m === n) { close = j; break; }
      j += m;
    }
    if (close < 0) { i = line.indexOf('`', i + n); continue; }
    if (col > i && col < close + n) return true;
    i = line.indexOf('`', close + n);
  }
  return false;
}

function parseBlock(text: string, starts: number[], startLine: number): CommentBlock | null {
  const lineEnd = (i: number) => (i + 1 < starts.length ? starts[i + 1] - 1 : text.length);
  // The block ends at a line that is only `-->`, or (as agents sometimes
  // write it) at a `-->` closing the last comment line.
  let close = -1;
  let closeCol = -1;
  for (let i = startLine + 1; i < starts.length; i++) {
    const line = text.slice(starts[i], lineEnd(i));
    if (line.trim() === '-->') { close = i; break; }
    if (INLINE_CLOSE.test(line)) { close = i; closeCol = line.lastIndexOf('-->'); break; }
  }
  if (close < 0) return null;

  const threads: CommentThread[] = [];
  let thread: CommentThread | null = null;
  let comment: CommentEntry | null = null;
  const finishComment = () => {
    if (comment) comment.text = comment.text.replace(/\n+$/, '');
    comment = null;
  };
  const lastContent = closeCol >= 0 ? close : close - 1;
  for (let i = startLine + 1; i <= lastContent; i++) {
    const from = starts[i];
    const to = i === close ? from + text.slice(from, from + closeCol).trimEnd().length : lineEnd(i);
    const line = text.slice(from, to);
    // A comment's continuation line is its text, even when it reads like a header.
    const header = comment && CONTINUATION.test(line) ? null : THREAD_HEADER.exec(line);
    if (header) {
      finishComment();
      thread = { id: header[1].toLowerCase(), quote: unescapeQuote(header[2]), resolved: !!header[3], comments: [], from, to, headerTo: to };
      threads.push(thread);
      continue;
    }
    if (!thread) continue;
    const continuation = comment ? CONTINUATION.exec(line) : null;
    if (comment && (continuation || line.trim() === '')) {
      const entry: CommentEntry = comment;
      entry.text += '\n' + unescapeText(continuation ? continuation[1] : '');
      if (line.trim() !== '') { entry.to = to; thread.to = to; }
      continue;
    }
    const timed = COMMENT_TIMED.exec(line);
    const plain = timed ? null : COMMENT_PLAIN.exec(line);
    if (timed || plain) {
      finishComment();
      comment = timed
        ? { author: timed[1].trim(), time: timed[2].replace('T', ' '), text: unescapeText(timed[3]), from, to }
        : { author: plain![1].trim(), time: '', text: unescapeText(plain![2]), from, to };
      thread.comments.push(comment);
      thread.to = to;
      continue;
    }
    finishComment();
  }
  finishComment();

  const from = starts[startLine];
  const to = lineEnd(close);
  // Hide from the end of the last line with text before the block, so the
  // blank lines that separate it disappear too, when nothing follows it.
  let hideFrom = from;
  let hideTo = to;
  if (text.slice(to).trim() === '') {
    hideTo = text.length;
    // Only the block's separator belongs to its hidden metadata. Additional
    // newlines are editable document content, including Enter on its last line.
    const separator = /(?:\r?\n){1,2}$/.exec(text.slice(0, from));
    hideFrom = from - (separator?.[0].length ?? 0);
  } else if (to < text.length) {
    hideTo = to + 1;
  }
  const closeAt = closeCol >= 0 ? starts[close] + closeCol : starts[close];
  // Inline, new threads go after the last comment's text, before the spaces and `-->`.
  const closeFrom = closeCol >= 0 ? starts[close] + text.slice(starts[close], closeAt).trimEnd().length : closeAt;
  return { from, to, closeFrom, closeInline: closeCol >= 0, closeAt, hideFrom, hideTo, threads };
}

/** Parses every comment marker and the comment block in `text`. */
export function parseComments(text: string): ParsedComments {
  if (text.indexOf('<!--') < 0) return EMPTY_COMMENTS;
  const starts = lineStarts(text);
  const fences = fencedRanges(text, starts);
  const inFence = (pos: number) => fences.some(([a, b]) => pos >= a && pos < b);
  const lineIndexAt = (pos: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };

  let block: CommentBlock | null = null;
  for (let i = 0; i < starts.length && !block; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
    if (text.charCodeAt(starts[i]) === 60 /* < */ && BLOCK_START.test(text.slice(starts[i], end)) && !inFence(starts[i])) {
      block = parseBlock(text, starts, i);
    }
  }

  const markers: Marker[] = [];
  MARKER.lastIndex = 0;
  for (let m = MARKER.exec(text); m; m = MARKER.exec(text)) {
    const from = m.index;
    const to = from + m[0].length;
    if (inFence(from) || (block && from >= block.from && from < block.to)) continue;
    const li = lineIndexAt(from);
    const lineFrom = starts[li];
    const lineTo = li + 1 < starts.length ? starts[li + 1] - 1 : text.length;
    if (inCodeSpan(text.slice(lineFrom, lineTo), from - lineFrom)) continue;
    // Alone on its line, after any list indent or quote marks.
    const line = /^[\s>]*$/.test(text.slice(lineFrom, from)) && text.slice(to, lineTo).trim() === '';
    markers.push({ id: m[2], close: m[1] === '/', from, to, line, lineFrom, lineTo });
  }
  return { block, markers, anchors: pairAnchors(markers) };
}

/** Each id's text between its markers; a pair that still holds text wins over an emptied duplicate. */
function pairAnchors(markers: Marker[]): Map<string, Anchor> {
  const anchors = new Map<string, Anchor>();
  for (const open of markers) {
    if (open.close) continue;
    const close = markers.find(m => m.close && m.id === open.id && m.from >= open.to);
    let anchor: Anchor;
    if (!close) {
      anchor = { id: open.id, from: open.to, to: open.to, block: open.line };
    } else if (open.line && close.line) {
      anchor = { id: open.id, from: Math.min(open.lineTo + 1, close.lineFrom), to: Math.max(open.lineTo + 1, close.lineFrom - 1), block: true };
    } else {
      anchor = { id: open.id, from: open.to, to: close.from, block: false };
    }
    const seen = anchors.get(open.id);
    if (!seen || (seen.from === seen.to && anchor.to > anchor.from)) anchors.set(open.id, anchor);
  }
  return anchors;
}

export interface HiddenRange {
  from: number;
  to: number;
  /** Whole lines (hidden as a block), as opposed to text within a line. */
  lines: boolean;
}

/**
 * What the editor hides: every marker (its whole line when it stands alone)
 * and the block. A block at the end of the document is hidden from the end of
 * the text before it, so its separating blank lines go too.
 */
export function hiddenRanges(parsed: ParsedComments): HiddenRange[] {
  const ranges: HiddenRange[] = parsed.markers.map(m => m.line
    ? { from: m.lineFrom, to: m.lineTo, lines: true }
    : { from: m.from, to: m.to, lines: false });
  const b = parsed.block;
  if (b) ranges.push(b.hideFrom < b.from ? { from: b.hideFrom, to: b.hideTo, lines: false } : { from: b.from, to: b.to, lines: true });
  return ranges.sort((x, y) => x.from - y.from);
}

/** A marker's hidden extent: the marker, or its whole line with the line break. */
export function markerExtent(m: Marker, docLength: number): [number, number] {
  return m.line ? [m.lineFrom, Math.min(docLength, m.lineTo + 1)] : [m.from, m.to];
}

/**
 * What user edits may not touch: the markers of threads that exist and the
 * block. A marker whose thread is gone stays hidden but can be deleted.
 */
export function protectedRanges(parsed: ParsedComments, docLength: number): Array<[number, number]> {
  const live = new Set(parsed.block?.threads.map(t => t.id) ?? []);
  const ranges = parsed.markers.filter(m => live.has(m.id)).map(m => markerExtent(m, docLength));
  if (parsed.block) ranges.push([parsed.block.hideFrom, parsed.block.hideTo]);
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** `text` without its comments (markers, marker lines and the block), as copied out of Marker. */
export function stripComments(text: string): string {
  if (text.indexOf('<!--') < 0) return text;
  // Pasted text can have Windows line endings, which the line parsing does not
  // expect; the editor stores line breaks as \n anyway.
  if (text.indexOf('\r') >= 0) text = text.replace(/\r\n?/g, '\n');
  const parsed = parseComments(text);
  const cut = parsed.markers.map(m => markerExtent(m, text.length));
  const b = parsed.block;
  if (b) cut.push([b.hideFrom, b.hideTo]);
  if (!cut.length) return text;
  cut.sort((x, y) => x[0] - y[0]);
  let out = '';
  let pos = 0;
  for (const [a, z] of cut) {
    if (a > pos) out += text.slice(pos, a);
    pos = Math.max(pos, z);
  }
  out += text.slice(pos);
  // A trailing block took the final line break with it.
  return b && b.hideTo >= text.length && text.endsWith('\n') && !out.endsWith('\n') ? out + '\n' : out;
}

/** Every position in `parsed` moved through a change mapping. */
export function mapParsed(parsed: ParsedComments, map: (pos: number, assoc: -1 | 1) => number): ParsedComments {
  const markers = parsed.markers.map(m => ({
    ...m,
    from: map(m.from, 1), to: map(m.to, -1), lineFrom: map(m.lineFrom, 1), lineTo: map(m.lineTo, -1),
  }));
  const b = parsed.block;
  // Hidden ranges never grow over text inserted at their edges.
  const block = b && {
    from: map(b.from, 1), to: map(b.to, -1), closeFrom: map(b.closeFrom, 1), closeInline: b.closeInline, closeAt: map(b.closeAt, 1),
    hideFrom: map(b.hideFrom, 1), hideTo: map(b.hideTo, -1),
    threads: b.threads.map(t => ({
      ...t, from: map(t.from, 1), to: map(t.to, -1), headerTo: map(t.headerTo, -1),
      comments: t.comments.map(c => ({ ...c, from: map(c.from, 1), to: map(c.to, -1) })),
    })),
  };
  return { block, markers, anchors: pairAnchors(markers) };
}

/* ---------- writing ---------- */

export interface NewComment {
  author: string;
  time: string;
  text: string;
}

export interface Change {
  from: number;
  to?: number;
  insert?: string;
}

export function formatTime(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** One line of Markdown, plainly: no markers, link targets or emphasis marks. */
export function plainQuote(markdown: string, max = 200): string {
  const text = markdown
    .replace(MARKER, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|==|~~|`+)/g, '')
    .replace(/(^|\s)[*_](\S)/g, '$1$2')
    .replace(/(\S)[*_](?=\s|$|[.,;:!?)])/g, '$1')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)[ \t]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

function commentLines(comment: NewComment): string {
  const [first, ...rest] = escapeText(comment.text.replace(/\r\n?/g, '\n').trim()).split('\n');
  const head = `  ${comment.author.replace(/[:\n]/g, ' ').trim() || 'Someone'}${comment.time ? ' ' + comment.time : ''}: ${first}`;
  return [head, ...rest.map(line => (line.trim() ? `    ${line}` : ''))].join('\n');
}

function headerLine(id: string, quote: string, resolved: boolean): string {
  return `${id} on "${escapeQuote(quote)}"${resolved ? ' (resolved)' : ''}`;
}

export function threadText(id: string, quote: string, resolved: boolean, comments: NewComment[]): string {
  return [headerLine(id, quote, resolved), ...comments.map(commentLines)].join('\n');
}

/** The next free thread id: one past the highest in use anywhere in the document. */
export function nextThreadId(parsed: ParsedComments): string {
  let max = 0;
  const see = (id: string) => { max = Math.max(max, parseInt(id.slice(1), 10) || 0); };
  parsed.markers.forEach(m => see(m.id));
  parsed.block?.threads.forEach(t => see(t.id));
  return `c${max + 1}`;
}

/** The change that appends a thread to the block, creating the block if there is none. */
export function appendThread(doc: string, parsed: ParsedComments, thread: string): Change {
  // A `-->` at the end of the last comment line moves to a line of its own.
  const b = parsed.block;
  if (b) return b.closeInline ? { from: b.closeFrom, to: b.closeAt, insert: `\n${thread}\n` } : { from: b.closeFrom, insert: thread + '\n' };
  // A blank line separates a new block from the text before it.
  let lead = '\n\n';
  if (doc.length === 0 || doc.endsWith('\n\n')) lead = '';
  else if (doc.endsWith('\n')) lead = '\n';
  return { from: doc.length, insert: `${lead}${BLOCK_HEADER}\n${thread}\n-->\n` };
}

/**
 * Starts a thread on `from`..`to`. Inline ranges get markers at their ends;
 * `block` ranges (whole lines) get marker lines above and below.
 */
export function addThreadChanges(
  doc: string, parsed: ParsedComments, range: { from: number; to: number; block: boolean },
  id: string, quote: string, comment: NewComment,
): Change[] {
  // Marker lines take the block's list indent or quote marks, so the block
  // stays inside its list item or quote for every renderer.
  const prefixAt = (pos: number) => /^[ \t>]*/.exec(doc.slice(doc.lastIndexOf('\n', pos - 1) + 1, pos + 200))![0];
  const changes: Change[] = range.block
    ? [{ from: range.from, insert: `${prefixAt(range.from)}<!--${id}-->\n` }, { from: range.to, insert: `\n${prefixAt(range.to)}<!--/${id}-->` }]
    : [{ from: range.from, insert: `<!--${id}-->` }, { from: range.to, insert: `<!--/${id}-->` }];
  changes.push(appendThread(doc, parsed, threadText(id, quote, false, [comment])));
  return changes;
}

export function findThread(parsed: ParsedComments, id: string): CommentThread | undefined {
  return parsed.block?.threads.find(t => t.id === id);
}

export function replyChanges(thread: CommentThread, comment: NewComment): Change[] {
  return [{ from: thread.to, insert: '\n' + commentLines(comment) }];
}

export function resolveChanges(thread: CommentThread, resolved: boolean, quote = thread.quote): Change[] {
  return [{ from: thread.from, to: thread.headerTo, insert: headerLine(thread.id, quote, resolved) }];
}

export function editChanges(thread: CommentThread, index: number, text: string): Change[] {
  const c = thread.comments[index];
  if (!c) return [];
  return [{ from: c.from, to: c.to, insert: commentLines({ author: c.author, time: c.time, text }) }];
}

/** Removes one reply; removing the first comment removes the whole thread. */
export function deleteCommentChanges(doc: string, parsed: ParsedComments, thread: CommentThread, index: number): Change[] {
  if (index === 0) return deleteThreadChanges(doc, parsed, thread.id);
  const c = thread.comments[index];
  return c ? [{ from: c.from - 1, to: c.to }] : [];
}

/** Removes a thread, its markers, and the whole block when it was the last thread. */
export function deleteThreadChanges(doc: string, parsed: ParsedComments, id: string): Change[] {
  const changes: Change[] = [];
  for (const m of parsed.markers) {
    if (m.id !== id) continue;
    const [from, to] = markerExtent(m, doc.length);
    changes.push({ from, to });
  }
  const block = parsed.block;
  const thread = findThread(parsed, id);
  if (block && thread) {
    if (block.threads.length === 1) {
      // Back to the text as it was before the first comment: drop the block
      // and the blank lines in front of it, keep one final line break.
      if (block.hideTo >= doc.length) {
        const from = block.hideFrom;
        const keepBreak = from > 0 && doc.slice(from, block.from).includes('\n') ? 1 : 0;
        changes.push({ from: from + keepBreak, to: doc.length });
      } else {
        changes.push({ from: block.from, to: block.hideTo });
      }
    } else {
      changes.push({ from: thread.from - 1, to: thread.to });
    }
  }
  return changes.sort((a, b) => a.from - b.from);
}
