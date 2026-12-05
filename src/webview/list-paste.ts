import { EditorState, type Extension, type Text, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { getFrontmatterRange } from './decorations/frontmatter';
import { commentsField, inCode } from './comments/state';
import { protectedRanges } from './comments/format';
import { columnAfter, fullTree, indentString, listItemOnLine, listUsesTabs, renumberChanges } from './list-indent';

// List-aware paste. Copied list lines carry their markers ("- ", "2. ") and
// their nesting depth; pasted as plain text they doubled up ("- - item",
// "1. 1. item") and kept the source's depth. listPastePlan rewrites the
// pasted lines for where they land:
//
// - onto an empty list item, the first pasted item takes that item's place;
// - complete items pasted at the start of an item with text, or at the end
//   of a line, become lines of their own before or after it (after the
//   item's children), never text merged into it;
// - into the middle of text, the first line's marker is dropped and its text
//   continues the line, as with any paste;
// - pasted items are re-indented by structure to the destination's level
//   (children at their new parent's content column: 2 under "- ", 3 under
//   "1. "), and top-level items pasted into a list take that list's marker
//   (its bullet, or numbering), keeping their own task boxes; a task list
//   gives box-less items "[ ] ".
//
// listPasteRenumber then renumbers the ordered lists any paste or cut
// touched, in the same transaction (one undo step).

// Indent, marker, padding and task box of a list line; a bare marker counts.
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(\[[ xX]\](?:[ \t]+|$))?|$)/;
const THEMATIC_BREAK = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const ORDERED_LINE = /^[ \t]*\d{1,9}[.)](?:[ \t]|$)/;

interface Prefix {
  indent: string;
  marker: string;
  padding: string;
  box: string;
  /** Length of the whole prefix, box included. */
  length: number;
  /** Column of the marker, and where the item's content (and children) start. */
  col: number;
  contentCol: number;
}

function listPrefix(text: string): Prefix | null {
  const m = ITEM.exec(text);
  if (!m || THEMATIC_BREAK.test(text)) return null;
  const [all, indent, marker, padding = '', box = ''] = m;
  const col = columnAfter(indent);
  const markerEnd = col + marker.length;
  const padded = columnAfter(padding, markerEnd);
  // CommonMark: no padding, or more than four columns of it, means content one past the marker.
  const contentCol = padded > markerEnd && padded - markerEnd <= 4 ? padded : markerEnd + 1;
  return { indent, marker, padding, box, length: all.length, col, contentCol };
}

type ClipLine =
  | { kind: 'item'; raw: string; prefix: Prefix; content: string }
  | { kind: 'text'; raw: string; col: number; text: string }
  | { kind: 'blank'; raw: string };

function parseClip(lines: string[]): ClipLine[] {
  let fence: string | null = null;
  return lines.map((raw): ClipLine => {
    if (!raw.trim()) return { kind: 'blank', raw };
    const indent = /^[ \t]*/.exec(raw)![0];
    const text: ClipLine = { kind: 'text', raw, col: columnAfter(indent), text: raw.slice(indent.length) };
    const opening = FENCE.exec(raw)?.[1];
    if (fence) {
      if (opening && opening[0] === fence[0] && opening.length >= fence.length) fence = null;
      return text;
    }
    const prefix = listPrefix(raw);
    if (prefix) return { kind: 'item', raw, prefix, content: raw.slice(prefix.length) };
    if (opening) fence = opening;
    return text;
  });
}

/** The destination list's marker, for the top-level items pasted into it. */
interface ListStyle {
  /** The marker of the `index`th top-level pasted item. */
  marker(index: number): string;
  /** "[ ] " when the destination is a task list. */
  box: string;
}

/** The destination item's style; numbering continues from its number plus `next`. */
function styleOf(prefix: Prefix, next = 0): ListStyle {
  const ordered = /^(\d+)([.)])$/.exec(prefix.marker);
  return {
    marker: index => (ordered ? `${Number(ordered[1]) + next + index}${ordered[2]}` : prefix.marker),
    box: prefix.box ? '[ ] ' : '',
  };
}

interface EmitOptions {
  /** Marker column of top-level pasted items. */
  col: number;
  /** The destination list's marker for top-level items; null keeps their own. */
  style: ListStyle | null;
  useTabs: boolean;
  /**
   * The first line continues the destination line: its marker (if any) is
   * dropped and items under it nest at this content column.
   */
  continues?: number;
}

/** Re-indents the pasted lines by structure (see the module comment). */
function emit(clip: ClipLine[], o: EmitOptions): string[] {
  const first = clip[0];
  const itemCols = clip.flatMap(line => (line.kind === 'item' ? [line.prefix.col] : []));
  const base = first.kind === 'item' ? first.prefix.col : Math.min(...itemCols);
  // Open items: where their content started in the clip, and where it starts now.
  const stack: Array<{ from: number; to: number }> = [];
  let topLevel = 0;
  return clip.map((line, index) => {
    if (index === 0 && (o.continues !== undefined || line.kind !== 'item')) {
      // A partial first line has no marker to read its depth from: items
      // deeper than the shallowest pasted item belonged under it.
      const from = line.kind === 'item' ? line.prefix.contentCol : base + 1;
      if (o.continues !== undefined) stack.push({ from, to: o.continues });
      return line.kind === 'item' ? line.content : line.raw;
    }
    if (line.kind === 'blank') return '';
    if (line.kind === 'item') {
      const { prefix } = line;
      while (stack.length && prefix.col < stack[stack.length - 1].from) stack.pop();
      const parent = stack[stack.length - 1];
      let col = o.col;
      let style = o.style;
      if (parent) {
        // Tab-indented lists nest at the next tab stop, as Tab does (within CommonMark's 3 spare columns).
        col = o.useTabs ? Math.ceil(parent.to / 4) * 4 : parent.to;
        style = null;
      }
      const marker = style ? style.marker(topLevel++) : prefix.marker;
      const box = prefix.box || (style ? style.box : '');
      const width = Math.max(1, prefix.contentCol - prefix.col - prefix.marker.length);
      const padding = (prefix.padding || box || line.content) ? ' '.repeat(width) : '';
      stack.push({ from: prefix.contentCol, to: col + marker.length + width });
      return indentString(col, o.useTabs) + marker + padding + box + line.content;
    }
    // Continuation text and code inside an item moves with that item.
    let shift = o.col - base;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].from <= line.col) {
        shift = stack[i].to - stack[i].from;
        break;
      }
    }
    return indentString(Math.max(0, line.col + shift), o.useTabs) + line.text;
  });
}

export interface ListPaste {
  from: number;
  to: number;
  insert: string;
  /** Where the caret goes: after the pasted text. */
  cursor: number;
}

/**
 * How to paste `text` (already through the clipboard input filters) at the
 * selection when it holds list lines, or null when a plain paste is right:
 * no list line in it, several cursors, code, front matter, or nothing to
 * change.
 */
export function listPastePlan(state: EditorState, text: string): ListPaste | null {
  if (state.selection.ranges.length !== 1) return null;
  const { from, to } = state.selection.main;
  const lines = text.split(/\r\n?|\n/);
  // Whole copied lines (a triple-click, Shift+Down) end with a line break.
  const wholeLines = lines.length > 1 && lines[lines.length - 1] === '';
  if (wholeLines) lines.pop();
  const clip = parseClip(lines);
  if (!clip.some(line => line.kind === 'item') || inCode(state, from)) return null;
  const frontmatter = getFrontmatterRange(state);
  if (frontmatter && from < frontmatter.to && to > frontmatter.from) return null;

  const br = state.lineBreak;
  const line = state.doc.lineAt(from);
  // Lists inside quotes and callouts carry "> " on every line: left to the plain paste.
  if (/^[ \t]*>/.test(line.text)) return null;
  const end = state.doc.lineAt(to);
  const tail = state.sliceDoc(to, end.to);
  const itemFirst = clip[0].kind === 'item';
  const plan = (planFrom: number, planTo: number, pasted: string, after = ''): ListPaste =>
    ({ from: planFrom, to: planTo, insert: pasted + after, cursor: planFrom + pasted.length });
  const dest = listPrefix(line.text);
  let result: ListPaste;

  if (dest) {
    const item = listItemOnLine(fullTree(state), line);
    const style = styleOf(dest);
    const o: EmitOptions = {
      col: dest.col,
      style,
      useTabs: dest.indent.includes('\t') || (item ? listUsesTabs(state, item) : false),
    };
    const prefixEnd = line.from + dest.length;
    // A new item at the destination's level, for text that needs one.
    const newPrefix = indentString(dest.col, o.useTabs) + dest.marker + ' ' + style.box;
    const itemText = line.text.slice(dest.length);
    if (from <= prefixEnd && (to <= prefixEnd ? !itemText.trim() : !tail.trim())) {
      // Onto an empty item (or over all of an item's text): the paste takes its place.
      const pasted = emit(clip, itemFirst ? o : { ...o, continues: dest.contentCol });
      if (!itemFirst) pasted[0] = line.text.slice(0, dest.length) + pasted[0];
      result = plan(line.from, to <= prefixEnd ? line.to : end.to, pasted.join(br));
    } else if (from <= prefixEnd && from === to && (itemFirst || wholeLines)) {
      // At the start of an item with text: the pasted items go before it.
      const pasted = emit(clip, o);
      if (!itemFirst) pasted[0] = newPrefix + pasted[0];
      result = plan(line.from, line.from, pasted.join(br), br);
    } else if (from > prefixEnd && from === to && itemFirst && !tail.trim()) {
      // At the end of an item: new items after it and its children.
      const at = item ? state.doc.lineAt(item.to).to : line.to;
      result = plan(at, at, br + emit(clip, { ...o, style: styleOf(dest, 1) }).join(br));
    } else {
      // Into the item's text: the first line continues it.
      const start = Math.max(from, prefixEnd);
      const pasted = emit(clip, { ...o, style: styleOf(dest, 1), continues: dest.contentCol }).join(br);
      result = plan(start, to, pasted, wholeLines && tail.trim() ? br + newPrefix : '');
    }
  } else {
    const indent = /^[ \t]*/.exec(line.text)![0];
    const before = state.sliceDoc(line.from, from);
    const o: EmitOptions = { col: columnAfter(indent), style: null, useTabs: indent.includes('\t') };
    if (!before.trim() && !tail.trim()) {
      // A blank line (or a whole selected line): the list goes here, at this line's indent.
      result = plan(line.from, end.to, emit(clip, o).join(br));
    } else if (!before.trim() && (itemFirst || wholeLines)) {
      // At the start of a paragraph: the list goes before it, a blank line between.
      result = plan(line.from, to, emit(clip, o).join(br), br + br + before);
    } else if (before.trim() && from === to && itemFirst && !tail.trim()) {
      // At the end of a paragraph line: the list starts on the next line.
      result = plan(line.to, line.to, br + emit(clip, o).join(br));
    } else {
      result = plan(from, to, emit(clip, { ...o, continues: o.col }).join(br), wholeLines && tail.trim() ? br : '');
    }
  }

  if (result.from === from && result.to === to && result.insert === text) return null;
  // Never rewrite the hidden markers or block of Marker comments.
  const parsed = state.field(commentsField, false)?.parsed;
  if (parsed && result.to > result.from &&
      protectedRanges(parsed, state.doc.length).some(([a, b]) => a < result.to && b > result.from)) return null;
  return result;
}

// What CodeMirror's copy of an empty selection put on the clipboard: its
// paste inserts whole lines above the caret, which list paste leaves alone.
let lastLinewiseCopy: string | null = null;

function filtered(state: EditorState, facet: typeof EditorView.clipboardInputFilter, text: string): string {
  return state.facet(facet).reduce((value, filter) => filter(value, state), text);
}

/** The transaction for pasting `text` at the selection, or null for a plain paste. */
export function listPasteTransaction(state: EditorState, text: string): TransactionSpec | null {
  if (state.readOnly) return null;
  const input = filtered(state, EditorView.clipboardInputFilter, text);
  if (lastLinewiseCopy === input && state.selection.ranges.every(range => range.empty)) return null;
  const plan = listPastePlan(state, input);
  if (!plan) return null;
  return {
    changes: { from: plan.from, to: plan.to, insert: plan.insert },
    selection: { anchor: plan.cursor },
    userEvent: 'input.paste',
    scrollIntoView: true,
  };
}

/** Ordered-item lines the transaction's paste or cut touched, after it. */
function touchedOrderedLines(doc: Text, ranges: Array<[number, number]>): Set<number> {
  const lines = new Set<number>();
  for (const [a, b] of ranges) {
    const first = doc.lineAt(a).number;
    const end = doc.lineAt(b);
    // After a cut, the item that moved up into the gap is the one to
    // renumber; inserted whole lines end at the start of a line they left alone.
    const last = a === b ? Math.min(doc.lines, end.number + 1) : end.number - (b === end.from ? 1 : 0);
    for (let n = first; n <= last; n++) if (ORDERED_LINE.test(doc.line(n).text)) lines.add(n);
  }
  return lines;
}

/**
 * Renumbers the ordered lists a paste or cut added or removed lines in, in
 * the same transaction. A list numbered "1. 1. 1." keeps that style; text
 * pasted within a line leaves the numbers alone.
 */
const listPasteRenumber = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || !(tr.isUserEvent('input.paste') || tr.isUserEvent('delete.cut'))) return tr;
  const ranges: Array<[number, number]> = [];
  const before = tr.startState.doc;
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (inserted.lines > 1 || before.lineAt(fromA).number !== before.lineAt(toA).number) ranges.push([fromB, toB]);
  });
  const touched = touchedOrderedLines(tr.newDoc, ranges);
  if (!touched.size) return tr;
  const changes = renumberChanges(tr.state, new Set(), touched, new Map(), { keepRepeated: true });
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});

/** List-aware paste: the renumbering and the linewise-copy tracking it needs. */
export function listPaste(): Extension {
  return [
    listPasteRenumber,
    EditorView.domEventHandlers({
      copy: (_event, view) => trackCopy(view),
      cut: (_event, view) => trackCopy(view),
    }),
  ];
}

function trackCopy(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.some(range => !range.empty)) {
    lastLinewiseCopy = null;
    return false;
  }
  const lines: string[] = [];
  let upto = -1;
  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.from);
    if (line.number > upto) lines.push(line.text);
    upto = line.number;
  }
  lastLinewiseCopy = filtered(state, EditorView.clipboardOutputFilter, lines.join(state.lineBreak));
  return false;
}
