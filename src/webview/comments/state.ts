/**
 * Comments in the editor: the parsed markers and threads, which thread is
 * open, the selection waiting for its first comment, and the commands that
 * write comments into the document. Every write is a document change tagged
 * `commentOp` and kept out of the undo history (see `op`); the margin UI
 * (ui.ts) only reads this state and calls these commands.
 */
import {
  Annotation,
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  findClusterBreak,
  type Extension,
  type SelectionRange,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { externalChange } from '../change-marks';
import { getFrontmatterRange } from '../decorations/frontmatter';
import { findMathSpans } from '../decorations/math';
import * as F from './format';
import { clipboardCommentOp, commentClipboard } from './clipboard';

export interface CommentsOptions {
  /** Name written on this editor's comments. */
  author: string;
}

export const commentsConfig = Facet.define<CommentsOptions, CommentsOptions>({
  combine: values => values[0] ?? { author: 'You' },
});

/**
 * The side rail lists the threads: no count pill is drawn, and the open count
 * is the rail button's badge.
 */
export const commentsInRail = Facet.define<boolean, boolean>({
  combine: values => values.some(Boolean),
});

/** Our own comment writes: allowed to touch markers and the comment block. */
export const commentOp = Annotation.define<boolean>();

export interface DraftRange {
  from: number;
  to: number;
  block: boolean;
}

export interface CommentsState {
  parsed: F.ParsedComments;
  /** The open thread, if any. */
  active: string | null;
  /** Opened from its card or by stepping, rather than by the caret entering its text. */
  explicit: boolean;
  showResolved: boolean;
  /** Text selected for a new comment that has not been written yet. */
  draft: DraftRange | null;
  /** Threads with comments from someone else that arrived from outside and are not yet opened. */
  unseen: ReadonlySet<string>;
  /** The margin's cards are hidden: threads show as count marks, an open one under its text, as in narrow editors. */
  cardsHidden: boolean;
}

export const setActiveComment = StateEffect.define<{ id: string | null; explicit: boolean }>();
export const setShowResolved = StateEffect.define<boolean>();
export const setDraft = StateEffect.define<DraftRange | null>();
export const setCardsHidden = StateEffect.define<boolean>();

const EMPTY_SET: ReadonlySet<string> = new Set();

function reparse(old: F.ParsedComments, tr: Transaction): F.ParsedComments {
  const hadAny = old.markers.length > 0 || old.block !== null;
  // Another writer (an agent, another editor) can change anything.
  let touched = hadAny && tr.annotation(externalChange) === true;
  const hidden = hadAny ? F.hiddenRanges(old).map(r => [r.from, r.to] as [number, number]) : [];
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (touched) return;
    // A marker or block line can only appear or change with a < or > typed or
    // pasted; an edit touching a hidden range, even at its edge, may change it.
    if (inserted.length && /[<>]/.test(inserted.sliceString(0))) touched = true;
    else if (hidden.some(([a, b]) => fromA <= b && toA >= a)) touched = true;
    else touched = codeOrMarkerLineChanged(tr, old, fromA, toA, fromB, toB);
  });
  if (touched) return F.parseComments(tr.newDoc.toString());
  if (!hadAny) return F.EMPTY_COMMENTS;
  return F.mapParsed(old, (pos, assoc) => tr.changes.mapPos(pos, assoc));
}

const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/m;
const MARKER_ALONE = /^[ \t>]*<!--\/?c\d+-->[ \t]*$/m;
const MARKER_TEXT = /<!--\/?c\d+-->/;

/** The comment block when it has text after it (it hides only its own lines), else null. */
function blockWithTextAfter(block: F.CommentBlock | null): F.CommentBlock | null {
  return block && block.hideFrom === block.from ? block : null;
}

/**
 * Edits away from every hidden range that still change what a full parse
 * finds: a fence line (markers in code are not markers), backticks on a
 * marker's line (a code span), a line left holding nothing but a marker
 * (hidden as a whole line), or nothing but blank lines left after the block
 * (which makes it the trailing block).
 */
function codeOrMarkerLineChanged(
  tr: Transaction, old: F.ParsedComments, fromA: number, toA: number, fromB: number, toB: number,
): boolean {
  const a = tr.startState.doc, b = tr.newDoc;
  const lo = a.lineAt(fromA).from, hi = a.lineAt(toA).to;
  const before = a.sliceString(lo, hi);
  const after = b.sliceString(b.lineAt(fromB).from, b.lineAt(toB).to);
  if (FENCE_LINE.test(before) || FENCE_LINE.test(after) || MARKER_ALONE.test(after)) return true;
  // Marker syntax inside a code span is no marker, so look at the text, not the markers.
  if ((before.includes('`') || after.includes('`')) && (MARKER_TEXT.test(before) || MARKER_TEXT.test(after))) return true;
  const block = blockWithTextAfter(old.block);
  if (block && fromA >= block.hideTo) {
    for (const it = b.iterRange(tr.changes.mapPos(block.hideTo, -1)); !it.next().done;) {
      if (/\S/.test(it.value)) return false;
    }
    return true;
  }
  return false;
}

function threadVisible(state: CommentsState, id: string): boolean {
  const t = F.findThread(state.parsed, id);
  return !!t && (!t.resolved || state.showResolved);
}

/** The innermost visible thread whose text holds `pos`. */
export function threadAt(state: CommentsState, pos: number): string | null {
  let best: F.Anchor | null = null;
  for (const a of state.parsed.anchors.values()) {
    if (a.from === a.to || pos < a.from || pos > a.to || !threadVisible(state, a.id)) continue;
    if (!best || a.to - a.from < best.to - best.from) best = a;
  }
  return best ? best.id : null;
}

export const commentsField = StateField.define<CommentsState>({
  create(state) {
    return {
      parsed: F.parseComments(state.doc.toString()),
      active: null, explicit: false, showResolved: false, draft: null, unseen: EMPTY_SET, cardsHidden: false,
    };
  },
  update(value, tr) {
    let { active, explicit, showResolved, draft, unseen, cardsHidden } = value;
    const parsed = tr.docChanged ? reparse(value.parsed, tr) : value.parsed;

    if (draft && tr.docChanged) {
      const from = tr.changes.mapPos(draft.from, 1);
      const to = tr.changes.mapPos(draft.to, -1);
      draft = to > from ? { ...draft, from, to } : null;
    }

    if (tr.docChanged && tr.annotation(externalChange) && parsed.block) {
      const author = tr.startState.facet(commentsConfig).author;
      const next = new Set(unseen);
      for (const t of parsed.block.threads) {
        const before = F.findThread(value.parsed, t.id)?.comments.length ?? 0;
        if (t.comments.slice(before).some(c => c.author !== author)) next.add(t.id);
      }
      unseen = next;
    }

    let stated = false;
    for (const e of tr.effects) {
      if (e.is(setActiveComment)) { active = e.value.id; explicit = e.value.explicit; stated = true; }
      else if (e.is(setShowResolved)) showResolved = e.value;
      else if (e.is(setDraft)) draft = e.value;
      else if (e.is(setCardsHidden)) cardsHidden = e.value;
    }

    let next: CommentsState = { parsed, active, explicit, showResolved, draft, unseen, cardsHidden };
    // The caret entering commented text opens that thread; leaving closes it.
    if (!stated && tr.selection && (tr.isUserEvent('select') || tr.isUserEvent('input') || tr.isUserEvent('delete'))) {
      const sel = tr.newSelection.main;
      next = { ...next, active: sel.empty ? threadAt(next, sel.head) : null, explicit: false };
    }
    if (next.active && !F.findThread(parsed, next.active)) next = { ...next, active: null, explicit: false };
    if (next.active && next.unseen.has(next.active)) {
      const seen = new Set(next.unseen);
      seen.delete(next.active);
      next = { ...next, unseen: seen };
    }
    if (next.unseen.size && [...next.unseen].some(id => !F.findThread(parsed, id))) {
      next = { ...next, unseen: new Set([...next.unseen].filter(id => F.findThread(parsed, id))) };
    }
    const same = next.parsed === value.parsed && next.active === value.active && next.explicit === value.explicit &&
      next.showResolved === value.showResolved && next.draft === value.draft && next.unseen === value.unseen &&
      next.cardsHidden === value.cardsHidden;
    return same ? value : next;
  },
});

/* ---------- decorations ---------- */

const hideInline = Decoration.replace({});
const hideLines = Decoration.replace({ block: true });

interface CommentDecorations {
  /** Hidden markers and block, for atomicRanges. */
  hidden: DecorationSet;
  all: DecorationSet;
}

function buildDecorations(state: EditorState): CommentDecorations {
  const cs = state.field(commentsField);
  const hidden = F.hiddenRanges(cs.parsed)
    .filter(r => r.to > r.from)
    .map(r => (r.lines ? hideLines : hideInline).range(r.from, r.to));
  const marks = [];
  for (const a of cs.parsed.anchors.values()) {
    const t = F.findThread(cs.parsed, a.id);
    if (!t || a.to <= a.from || (t.resolved && !cs.showResolved)) continue;
    const cls = ['cm-md-comment'];
    if (cs.active === a.id) cls.push('cm-md-comment-active');
    if (t.resolved) cls.push('cm-md-comment-resolved');
    marks.push(Decoration.mark({ class: cls.join(' '), attributes: { 'data-comment': a.id } }).range(a.from, a.to));
  }
  if (cs.draft) marks.push(Decoration.mark({ class: 'cm-md-comment cm-md-comment-draft' }).range(cs.draft.from, cs.draft.to));
  const hiddenSet = Decoration.set(hidden, true);
  return { hidden: hiddenSet, all: Decoration.set([...hidden, ...marks], true) };
}

const commentDecorations = StateField.define<CommentDecorations>({
  create: buildDecorations,
  update(value, tr) {
    const before = tr.startState.field(commentsField);
    const after = tr.state.field(commentsField);
    return before === after ? value : buildDecorations(tr.state);
  },
  provide: f => [
    EditorView.decorations.from(f, v => v.all),
    EditorView.atomicRanges.of(view => view.state.field(f).hidden),
  ],
});

/* ---------- protecting markers and the block ---------- */

/**
 * Edits may not delete live markers or the block, except comment writes and
 * external updates. Moving text keeps its markers (wrapping a selection in a
 * link): a change is let through when every marker it deletes
 * is inserted again in the same transaction.
 */
const protectMarkers = EditorState.changeFilter.of(tr => {
  if (tr.annotation(commentOp) || tr.annotation(externalChange) || tr.effects.some(e => e.is(clipboardCommentOp))) return true;
  const { parsed } = tr.startState.field(commentsField);
  if (!parsed.markers.length && !parsed.block) return true;
  const docLength = tr.startState.doc.length;
  const prot = F.protectedRanges(parsed, docLength);
  const deleted: string[] = [];
  let blockHit = false;
  let inserted = '';
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, text) => {
    inserted += text.sliceString(0);
    if (fromA >= toA) return;
    const b = parsed.block;
    if (b && fromA < b.hideTo && toA > b.hideFrom) blockHit = true;
    for (const m of parsed.markers) {
      const [a, z] = F.markerExtent(m, docLength);
      if (fromA < z && toA > a && prot.some(([pa]) => pa === a)) deleted.push(`${m.close ? '/' : ''}${m.id}`);
    }
  });
  // A block with text after it must keep its own lines: nothing typed at its
  // edges, and the line break in front of it stays, or it stops being a block.
  const mid = blockWithTextAfter(parsed.block);
  if (mid && !blockHit) {
    const start = tr.changes.mapPos(mid.from, 1);
    const end = tr.changes.mapPos(mid.hideTo, -1);
    blockHit = (start > 0 && tr.newDoc.sliceString(start - 1, start) !== '\n') ||
      tr.newDoc.sliceString(start, end) !== tr.startState.doc.sliceString(mid.from, mid.hideTo);
  }
  if (!blockHit && !deleted.length) return true;
  if (!blockHit) {
    const again = [...inserted.matchAll(/<!--(\/?)(c\d+)-->/g)].map(x => x[1] + x[2]);
    const reinserted = deleted.every(token => {
      const i = again.indexOf(token);
      if (i < 0) return false;
      again.splice(i, 1);
      return true;
    });
    if (reinserted) return true;
  }
  if (mid && mid.from > 0) return prot.map(([a, z]) => (a === mid.hideFrom ? [mid.from - 1, z] : [a, z])).flat();
  return prot.flat();
});

/** The hidden trailing block's start, past which no caret or selection may go. */
function trailingLimit(state: EditorState): number | null {
  const b = state.field(commentsField).parsed.block;
  return b && b.hideFrom < b.from && b.hideTo >= state.doc.length ? b.hideFrom : null;
}

function inlineHidden(state: EditorState): Array<[number, number]> {
  const { parsed } = state.field(commentsField);
  return parsed.markers.filter(m => !m.line).map(m => [m.from, m.to] as [number, number]);
}

/** Moves `pos` one character in `dir`, stepping over hidden markers. */
function stepVisible(state: EditorState, prot: Array<[number, number]>, pos: number, dir: 1 | -1): number | null {
  const line = state.doc.lineAt(pos);
  let next: number;
  if (dir > 0) next = pos >= line.to ? (line.number < state.doc.lines ? pos + 1 : -1) : line.from + findClusterBreak(line.text, pos - line.from, true);
  else next = pos <= line.from ? (line.number > 1 ? pos - 1 : -1) : line.from + findClusterBreak(line.text, pos - line.from, false);
  if (next < 0) return null;
  for (const [a, b] of prot) if (next > a && next < b) next = dir > 0 ? b : a;
  return next;
}

/**
 * Arrow keys that only crossed a hidden marker would leave the caret where it
 * was on screen; take one more step so every press moves it. Nothing may sit
 * past the hidden comment block at the end.
 */
const caretFilter = EditorState.transactionFilter.of(tr => {
  if (!tr.selection) return tr;
  const limit = trailingLimit(tr.state);
  let sel = tr.selection;
  if (limit !== null && sel.ranges.some(r => r.from > limit || r.to > limit)) {
    sel = EditorSelection.create(sel.ranges.map(r =>
      EditorSelection.range(Math.min(r.anchor, limit), Math.min(r.head, limit))), sel.mainIndex);
  }
  // A block with text after it: no caret rests on its hidden lines, where
  // typing would be dropped; it goes on to the visible line beyond.
  const b = blockWithTextAfter(tr.state.field(commentsField).parsed.block);
  if (b && sel.ranges.some(r => r.head >= b.from && r.head <= b.to)) {
    const forward = tr.changes.mapPos(tr.startState.selection.main.head) < b.from || b.from === 0;
    const out = (pos: number) => pos < b.from || pos > b.to ? pos : forward ? b.hideTo : b.from - 1;
    sel = EditorSelection.create(sel.ranges.map(r => EditorSelection.range(out(r.anchor), out(r.head))), sel.mainIndex);
  }
  if (!tr.docChanged && tr.isUserEvent('select') && !tr.isUserEvent('select.pointer') && sel.ranges.length === 1) {
    const before = tr.startState.selection.main.head;
    const r = sel.main;
    if (r.head !== before) {
      const prot = inlineHidden(tr.startState);
      const lo = Math.min(before, r.head), hi = Math.max(before, r.head);
      const onlyHidden = prot.length > 0 && coveredBy(prot, lo, hi);
      if (onlyHidden) {
        const step = stepVisible(tr.startState, prot, r.head, r.head > before ? 1 : -1);
        if (step !== null && (limit === null || step <= limit)) {
          sel = EditorSelection.create([EditorSelection.range(r.empty ? step : r.anchor, step)]);
        }
      }
    }
  }
  // A selection of nothing but hidden markers (a click at a line's end can
  // leave one) looks like a caret, but Enter or Backspace would replace the
  // markers and protectMarkers would drop the edit: make it that caret.
  const hidden = inlineHidden(tr.state);
  const onlyHidden = (r: SelectionRange) => !r.empty && coveredBy(hidden, r.from, r.to);
  if (hidden.length && sel.ranges.some(onlyHidden)) {
    sel = EditorSelection.create(sel.ranges.map(r => onlyHidden(r) ? EditorSelection.cursor(r.head) : r), sel.mainIndex);
  }
  return sel === tr.selection ? tr : [tr, { selection: sel, sequential: true }];
});

function coveredBy(ranges: Array<[number, number]>, from: number, to: number): boolean {
  let pos = from;
  for (const [a, b] of ranges) {
    if (b <= pos) continue;
    if (a > pos) return false;
    pos = b;
    if (pos >= to) return true;
  }
  return pos >= to;
}

/** Steps `pos` over the hidden ranges beside it in `dir`; `markerLine` when a hidden marker line was among them. */
function crossHidden(
  parsed: F.ParsedComments, prot: Array<[number, number]>, pos: number, dir: 1 | -1,
): { pos: number; crossed: boolean; markerLine: boolean } {
  let crossed = false;
  let markerLine = false;
  for (let again = true; again;) {
    again = false;
    for (const [a, b] of prot) {
      if (dir < 0 ? b === pos : a === pos) {
        if (parsed.markers.some(m => m.line && m.lineFrom === a)) markerLine = true;
        pos = dir < 0 ? a : b; crossed = again = true;
      }
    }
  }
  return { pos, crossed, markerLine };
}

/**
 * Deletes the visible line break before hidden marker lines (`start` to `end`),
 * joining the lines either side and keeping the markers at the join. Nothing
 * happens beside a code block, table or display maths, which the join would break.
 */
function joinAcrossMarkerLines(view: EditorView, start: number, end: number, dir: 1 | -1): boolean {
  const { state } = view;
  const { parsed } = state.field(commentsField);
  // Never into the hidden comment block (text after it joins as anywhere else).
  if (start === 0 || (parsed.block && end > parsed.block.hideFrom && start - 1 < parsed.block.hideTo)) return true;
  if (blockAround(state, state.doc.lineAt(start - 1).from) || blockAround(state, state.doc.lineAt(end).from)) return true;
  const insert = parsed.markers.filter(m => m.from >= start && m.to <= end).map(m => state.sliceDoc(m.from, m.to)).join('');
  view.dispatch({
    changes: { from: start - 1, to: end, insert },
    selection: { anchor: dir < 0 ? start - 1 + insert.length : state.selection.main.head },
    userEvent: dir < 0 ? 'delete.backward' : 'delete.forward',
    scrollIntoView: true,
  });
  return true;
}

/** Backspace or Delete next to a hidden marker deletes the visible character beyond it. */
function deleteAcrossHidden(dir: 1 | -1) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const sel = state.selection;
    if (sel.ranges.length !== 1 || !sel.main.empty || state.readOnly) return false;
    const { parsed } = state.field(commentsField);
    if (!parsed.markers.length) return false;
    const prot = F.protectedRanges(parsed, state.doc.length);
    const { pos: p, crossed, markerLine } = crossHidden(parsed, prot, sel.main.head, dir);
    if (dir < 0 && markerLine) return joinAcrossMarkerLines(view, p, sel.main.head, dir);
    if (markerLine) return true;
    if (dir > 0 && state.sliceDoc(p, p + 1) === '\n') {
      const next = crossHidden(parsed, prot, p + 1, 1);
      if (next.markerLine) return joinAcrossMarkerLines(view, p + 1, next.pos, dir);
    }
    if (!crossed) return false;
    if (dir < 0) {
      // At the start of a commented list item, quote or heading: remove its
      // markup, as Backspace there does without a comment.
      const line = state.doc.lineAt(p);
      const prefix = LINE_PREFIX.exec(line.text)?.[0].length ?? 0;
      if (prefix > 0 && p === line.from + prefix && line.text.slice(0, prefix).trim()) {
        view.dispatch({ changes: { from: line.from, to: p }, userEvent: 'delete.backward', scrollIntoView: true });
        return true;
      }
    }
    const other = stepVisible(state, [], p, dir);
    if (other === null) return true;
    const [from, to] = dir < 0 ? [other, p] : [p, other];
    view.dispatch({ changes: { from, to }, userEvent: dir < 0 ? 'delete.backward' : 'delete.forward', scrollIntoView: true });
    return true;
  };
}

/**
 * Enter at the visible end of a line first steps past the hidden markers there,
 * so a comment ending the line keeps its closing marker (a marker pushed onto a
 * line of its own hides that line) and the new line starts outside it. Returns
 * false so the usual Enter commands then run.
 */
function enterPastHidden(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty || state.readOnly) return false;
  const head = sel.main.head;
  const end = state.doc.lineAt(head).to;
  if (head < end && coveredBy(inlineHidden(state), head, end)) view.dispatch({ selection: { anchor: end } });
  return false;
}

/* ---------- clipboard ---------- */

export const stripComments = F.stripComments;

const CODE_NODES = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'CodeText']);

export function inCode(state: EditorState, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (CODE_NODES.has(node.name)) return true;
  }
  return false;
}

/**
 * The plain-text clipboard format carries no hidden comments. Complete
 * selected threads travel separately through commentClipboard's private format.
 * A copy drops exactly the markers and block the document hides (not the same
 * syntax shown inside code); a paste into code is left alone.
 */
const clipboard = [
  EditorView.clipboardOutputFilter.of((text, state) => {
    const { parsed } = state.field(commentsField);
    if (!parsed.markers.length && !parsed.block) return text;
    const sel = state.selection;
    if (sel.ranges.length !== 1 || state.sliceDoc(sel.main.from, sel.main.to) !== text) return F.stripComments(text);
    const { from, to } = sel.main;
    const cut = F.hiddenRanges(parsed).map(r => {
      const m = r.lines ? parsed.markers.find(x => x.lineFrom === r.from) : null;
      return m ? F.markerExtent(m, state.doc.length) : [r.from, r.to] as [number, number];
    });
    let out = '';
    let pos = from;
    for (const [a, z] of cut) {
      if (z <= pos || a >= to) continue;
      if (a > pos) out += state.sliceDoc(pos, a);
      pos = Math.max(pos, z);
    }
    return out + (pos < to ? state.sliceDoc(pos, to) : '');
  }),
  EditorView.clipboardInputFilter.of((text, state) => inCode(state, state.selection.main.from) ? text : F.stripComments(text)),
];

/* ---------- where a new comment's markers go ---------- */

const BLOCK_NODES = new Set(['FencedCode', 'CodeBlock', 'Table', 'HTMLBlock', 'CommentBlock']);
const ATOMIC_INLINE = new Set(['InlineCode', 'Image', 'Autolink', 'URL', 'HTMLTag', 'Comment', 'Escape', 'Entity']);
const WRAPPING = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough', 'Highlight', 'Link']);
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?/;

function blockAround(state: EditorState, pos: number): { from: number; to: number } | null {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 50) ?? syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (BLOCK_NODES.has(node.name)) return { from: node.from, to: node.to };
  }
  for (const span of findMathSpans(state)) {
    if (span.display && pos >= span.from && pos < span.to) return { from: span.from, to: span.to };
  }
  return null;
}

const MARK_CHILD: Record<string, string> = {
  Emphasis: 'EmphasisMark', StrongEmphasis: 'EmphasisMark', Strikethrough: 'StrikethroughMark',
  Highlight: 'HighlightMark', Link: 'LinkMark',
};

/**
 * Moves one end of a new comment out of syntax a marker would break: from
 * inside code spans, images and addresses to their edge, and from the edge of
 * emphasised or linked text to outside its marks (`**<!--c1-->x` can stop
 * being bold when a letter precedes it).
 */
function widen(start: SyntaxNode | null, pos: number, side: -1 | 1): number {
  for (let node = start; node; node = node.parent) {
    if (ATOMIC_INLINE.has(node.name) && node.from < pos && pos < node.to) {
      pos = side > 0 ? node.from : node.to;
    } else if (WRAPPING.has(node.name)) {
      const marks = node.getChildren(MARK_CHILD[node.name]);
      if (marks.length < 2) continue;
      // For a link, the text ends at `]`; what follows is its address.
      const textEnd = node.name === 'Link' ? marks[1].from : marks[marks.length - 1].from;
      if (pos <= marks[0].to) pos = node.from;
      else if (pos >= textEnd) pos = node.to;
    }
  }
  return pos;
}

/**
 * Where the markers for a comment on `from`..`to` go: never inside syntax
 * they would break (code, a link's address, a heading or list marker), and
 * around whole lines for code blocks, tables, maths and diagrams.
 */
export function commentRange(state: EditorState, from: number, to: number): DraftRange | null {
  const doc = state.doc;
  const fm = getFrontmatterRange(state);
  if (fm) from = Math.max(from, Math.min(doc.length, fm.to + 1));
  const limit = trailingLimit(state);
  if (limit !== null) to = Math.min(to, limit);
  const text = (a: number, b: number) => doc.sliceString(a, b);
  while (from < to && /\s/.test(text(from, from + 1))) from++;
  while (to > from && /\s/.test(text(to - 1, to))) to--;
  if (to <= from) return null;

  const startBlock = blockAround(state, from);
  const endBlock = blockAround(state, to - 1);
  if (startBlock || endBlock) {
    const a = doc.lineAt(startBlock ? startBlock.from : from).from;
    const b = doc.lineAt(endBlock ? Math.max(endBlock.from, endBlock.to - 1) : to).to;
    return { from: a, to: b, block: true };
  }

  // Line prefixes: a marker before `# `, `- ` or `> ` would unmake the heading, item or quote.
  const startLine = doc.lineAt(from);
  const prefix = LINE_PREFIX.exec(startLine.text)?.[0].length ?? 0;
  if (from < startLine.from + prefix) from = startLine.from + prefix;
  const endLine = doc.lineAt(to);
  const endPrefix = LINE_PREFIX.exec(endLine.text)?.[0].length ?? 0;
  if (to > endLine.from && to <= endLine.from + endPrefix && endLine.from > from) to = endLine.from - 1;

  const tree = ensureSyntaxTree(state, Math.min(doc.length, to + 1), 50) ?? syntaxTree(state);
  from = widen(tree.resolveInner(from, 1), from, 1);
  to = widen(tree.resolveInner(to, -1), to, -1);
  // Inline maths ($…$) is not in the syntax tree; a marker inside it breaks the formula.
  for (const span of findMathSpans(state)) {
    if (span.display) continue;
    if (from > span.from && from < span.to) from = span.from;
    if (to > span.from && to < span.to) to = span.to;
  }
  while (to > from && /\s/.test(text(to - 1, to))) to--;
  return to > from ? { from, to, block: false } : null;
}

/* ---------- commands ---------- */

function now(): string {
  return F.formatTime(new Date());
}

/**
 * Comment writes stay out of the undo history, as in Google Docs: Cmd+Z undoes
 * typing, never a comment. Undoing one after an agent had replied into the
 * block would otherwise strand the reply as body text. Resolve and delete
 * offer Undo in the toast instead.
 */
function op(view: EditorView, changes: F.Change[], effects: StateEffect<unknown>[], event: string): Transaction {
  const tr = view.state.update({
    changes,
    effects,
    annotations: [commentOp.of(true), Transaction.userEvent.of(`comment.${event}`), Transaction.addToHistory.of(false)],
  });
  view.dispatch(tr);
  return tr;
}

/** Selects the main selection for a new comment; the margin opens a composer for it. */
export function startComment(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const sel = view.state.selection.main;
  const range = sel.empty ? null : commentRange(view.state, sel.from, sel.to);
  if (!range) return false;
  // The draft wash now shows what is being commented on; the selection goes.
  view.dispatch({
    selection: { anchor: Math.min(sel.to, range.to) },
    effects: [setDraft.of(range), setActiveComment.of({ id: null, explicit: false })],
  });
  return true;
}

export function cancelDraft(view: EditorView): void {
  if (view.state.field(commentsField).draft) view.dispatch({ effects: setDraft.of(null) });
}

/** Writes the waiting selection's first comment; null when there is nothing to write. */
export function submitDraft(view: EditorView, text: string): Transaction | null {
  const { draft, parsed } = view.state.field(commentsField);
  if (!draft || !text.trim() || view.state.readOnly) return null;
  const doc = view.state.doc.toString();
  const id = F.nextThreadId(parsed);
  const quote = F.plainQuote(doc.slice(draft.from, draft.to));
  const author = view.state.facet(commentsConfig).author;
  return op(view, F.addThreadChanges(doc, parsed, draft, id, quote, { author, time: now(), text }),
    [setDraft.of(null), setActiveComment.of({ id, explicit: true })], 'add');
}

/** The thread's current text as a quote, when its markers still hold any. */
function currentQuote(state: EditorState, thread: F.CommentThread): string {
  const a = state.field(commentsField).parsed.anchors.get(thread.id);
  const q = a && a.to > a.from ? F.plainQuote(state.doc.sliceString(a.from, a.to)) : '';
  return q || thread.quote;
}

function withThread(
  view: EditorView, id: string, fn: (t: F.CommentThread, parsed: F.ParsedComments) => Transaction,
): Transaction | null {
  const parsed = view.state.field(commentsField).parsed;
  const t = F.findThread(parsed, id);
  return t && !view.state.readOnly ? fn(t, parsed) : null;
}

export function replyTo(view: EditorView, id: string, text: string): Transaction | null {
  if (!text.trim()) return null;
  return withThread(view, id, t => {
    const author = view.state.facet(commentsConfig).author;
    const quote = currentQuote(view.state, t);
    const changes = F.replyChanges(t, { author, time: now(), text });
    if (quote !== t.quote) changes.unshift(...F.resolveChanges(t, t.resolved, quote));
    return op(view, changes, [setActiveComment.of({ id, explicit: true })], 'reply');
  });
}

export function setResolved(view: EditorView, id: string, resolved: boolean): Transaction | null {
  return withThread(view, id, t => op(view, F.resolveChanges(t, resolved, currentQuote(view.state, t)),
    [setActiveComment.of({ id: resolved ? null : id, explicit: !resolved })], resolved ? 'resolve' : 'reopen'));
}

export function editComment(view: EditorView, id: string, index: number, text: string): Transaction | null {
  if (!text.trim()) return null;
  return withThread(view, id, t => op(view, F.editChanges(t, index, text), [], 'edit'));
}

export function deleteComment(view: EditorView, id: string, index: number): Transaction | null {
  return withThread(view, id, (t, parsed) => {
    const effects = index === 0 ? [setActiveComment.of({ id: null, explicit: false })] : [];
    return op(view, F.deleteCommentChanges(view.state.doc.toString(), parsed, t, index), effects, 'delete');
  });
}

/** Opens a thread from its card (or by stepping) and scrolls its text into view. */
export function openThread(view: EditorView, id: string | null, scroll = false): void {
  const cs = view.state.field(commentsField);
  const effects: StateEffect<unknown>[] = [setActiveComment.of({ id, explicit: id !== null })];
  const anchor = id ? cs.parsed.anchors.get(id) : undefined;
  if (scroll && anchor) effects.push(EditorView.scrollIntoView(anchor.from, { y: 'center' }));
  if (cs.draft && id) effects.push(setDraft.of(null));
  view.dispatch({ effects });
}

/** Threads shown in the margin, in document order; ones without text in the document last. */
export function visibleThreads(state: EditorState): F.CommentThread[] {
  const cs = state.field(commentsField);
  const threads = cs.parsed.block?.threads ?? [];
  const pos = (t: F.CommentThread) => cs.parsed.anchors.get(t.id)?.from ?? Number.MAX_SAFE_INTEGER;
  return threads.filter(t => !t.resolved || cs.showResolved).sort((a, b) => pos(a) - pos(b));
}

export function stepThread(view: EditorView, dir: 1 | -1): boolean {
  const cs = view.state.field(commentsField);
  const ids = visibleThreads(view.state).filter(t => !t.resolved).map(t => t.id);
  if (!ids.length) return false;
  let i = cs.active ? ids.indexOf(cs.active) : -1;
  if (i < 0) {
    // From the caret: forward to the first thread after it, back to the last
    // before it, wrapping round.
    const head = view.state.selection.main.head;
    const anchors = ids.map(id => cs.parsed.anchors.get(id)?.from ?? Number.MAX_SAFE_INTEGER);
    if (dir > 0) {
      const after = anchors.findIndex(p => p > head);
      i = (after < 0 ? 0 : after) - 1;
    } else {
      const atOrAfter = anchors.findIndex(p => p >= head);
      i = atOrAfter < 0 ? ids.length : atOrAfter;
    }
  }
  openThread(view, ids[(i + dir + ids.length) % ids.length], true);
  return true;
}

function escape(view: EditorView): boolean {
  const cs = view.state.field(commentsField);
  if (cs.draft) {
    // A composer with words in it is never thrown away by Escape: go back to it.
    const composer = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-comment-card-draft textarea');
    if (composer?.value.trim()) composer.focus();
    else cancelDraft(view);
    return true;
  }
  if (cs.active && cs.explicit) { openThread(view, null); return true; }
  return false;
}

// Prec.high: Cmd-Alt-ArrowDown/Up step through comments ahead of
// defaultKeymap's add-cursor-below/above (Duncan's call, 2026-10-31), which
// still runs in a document without comments.
const commentKeymap = Prec.high(keymap.of([
  { key: 'Mod-Shift-c', run: view => {
    const cs = view.state.field(commentsField);
    view.dispatch({ effects: setCardsHidden.of(!cs.cardsHidden) });
    return true;
  } },
  { key: 'Mod-Alt-m', run: startComment },
  { key: 'Mod-Alt-ArrowDown', run: v => stepThread(v, 1) },
  { key: 'Mod-Alt-ArrowUp', run: v => stepThread(v, -1) },
  { key: 'Escape', run: escape },
]));

const hiddenKeymap = Prec.highest(keymap.of([
  { key: 'Backspace', run: deleteAcrossHidden(-1) },
  { key: 'Delete', run: deleteAcrossHidden(1) },
  { key: 'Enter', run: enterPastHidden },
]));

/**
 * Everything except the margin UI. `rendered` wraps what only matters while
 * the markers and the block are hidden (Source view shows them as text).
 */
export function commentsState(options: CommentsOptions, rendered: (ext: Extension) => Extension = ext => ext): Extension {
  return [
    commentsConfig.of(options),
    commentsField,
    rendered([commentDecorations, protectMarkers, caretFilter]),
    clipboard,
    commentClipboard(),
    rendered(hiddenKeymap),
    commentKeymap,
  ];
}
