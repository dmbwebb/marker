/**
 * Read-only editors for the changes view: an older text rendered as Marker
 * renders it, or any text as raw Markdown (Source), and the alignment that
 * keeps the two halves of side by side level block for block.
 */
import { EditorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { forceParsing, syntaxHighlighting } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import { createEditor } from '../core';
import { commentsState } from '../comments/state';
import { sourceFrontmatter, sourceHighlight } from '../source-view';
import { paneExtension } from './pane';
import type { Edit } from './diff';

/* ---------- spacers ---------- */

interface Spacer {
  pos: number;
  height: number;
  /** A placeholder for a block only the other side has: hatched. */
  hatch: boolean;
  /** -1: before the line at pos; 1: after the end of the document. */
  side: -1 | 1;
}

const setSpacers = StateEffect.define<Spacer[]>();

class SpacerWidget extends WidgetType {
  constructor(readonly height: number, readonly hatch: boolean) { super(); }
  eq(other: SpacerWidget): boolean { return other.height === this.height && other.hatch === this.hatch; }
  toDOM(): HTMLElement {
    const el = document.createElement('div');
    el.className = `cm-md-chg-spacer${this.hatch ? ' cm-md-chg-spacer-hatch' : ''}`;
    el.style.height = `${this.height}px`;
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
  get estimatedHeight(): number { return this.height; }
  ignoreEvent(): boolean { return true; }
}

const spacerField = StateField.define<{ list: Spacer[]; deco: DecorationSet }>({
  create: () => ({ list: [], deco: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSpacers)) {
        const len = tr.state.doc.length;
        const deco = Decoration.set(e.value.map(s =>
          Decoration.widget({ widget: new SpacerWidget(s.height, s.hatch), block: true, side: s.side }).range(Math.min(s.pos, len))), true);
        return { list: e.value, deco };
      }
    }
    return value;
  },
  provide: f => EditorView.decorations.from(f, v => v.deco),
});

/* ---------- panes ---------- */

export interface PaneOptions {
  parent: HTMLElement;
  text: string;
  /** Raw Markdown instead of Marker's rendering. */
  source: boolean;
  extensions?: Extension;
}

/**
 * Parses the whole text now (bounded): a pane that does not scroll itself
 * (side by side scrolls them together) can otherwise show raw Markdown far
 * down while the background parser waits.
 */
export function parseAll(view: EditorView): void {
  forceParsing(view, view.state.doc.length, 300);
  // Marker's decorations rebuild on selection changes, not when the tree
  // grows: re-set the selection so they read the finished tree.
  view.dispatch({ selection: view.state.selection });
}

/** A read-only editor showing `text`, ready for setPane and the spacers. */
export function createPane(options: PaneOptions): EditorView {
  const common: Extension = [paneExtension, spacerField, EditorView.editable.of(false), options.extensions ?? []];
  if (options.source) {
    const view = new EditorView({
      parent: options.parent,
      state: EditorState.create({
        doc: options.text,
        extensions: [
          markdown({ extensions: [GFM] }),
          syntaxHighlighting(sourceHighlight),
          sourceFrontmatter,
          EditorView.lineWrapping,
          EditorState.readOnly.of(true),
          EditorView.editorAttributes.of({ class: 'cm-md-chg-source' }),
          common,
        ],
      }),
    });
    return view;
  }
  const handle = createEditor({
    parent: options.parent,
    content: options.text,
    onEdit: () => {},
    onOpenLink: () => {},
    readOnly: true,
    contents: false,
    wordCount: false,
    comments: false,
    revealSyntax: 'focused',
    // Comment markers and the comment block stay hidden, without the margin.
    extensions: [commentsState({ author: 'Marker' }), common],
  });
  return handle.view;
}

/* ---------- side by side alignment ---------- */

export interface Anchor {
  /** Line starts that show the same text on both sides. */
  a: number;
  b: number;
  /** Only the other side has the text just above: the gap is a placeholder. */
  hatchA: boolean;
  hatchB: boolean;
}

export interface Row {
  /** Comparison indices of the changes between two anchors. */
  indices: number[];
  /** Where the row starts (a line start on each side) and the anchor it ends at. */
  a: number;
  b: number;
  end: number;
}

export interface Alignment {
  anchors: Anchor[];
  rows: Row[];
  /** Hatch the end padding of a side whose text is missing at the very end. */
  endHatchA: boolean;
  endHatchB: boolean;
}

const lineStartAtOrAfter = (text: string, from: number, to: number): number | null => {
  for (let p = from; p <= to; p++) if (p === 0 || text[p - 1] === '\n') return p;
  return null;
};

const lineStartBefore = (text: string, pos: number): number => {
  const i = text.lastIndexOf('\n', pos - 1);
  return i < 0 ? 0 : i + 1;
};

/** Anchors (one per stretch of equal text) and rows (the changes between anchors). */
export function alignment(a: string, b: string, changes: readonly (Edit & { index: number })[]): Alignment {
  const sorted = [...changes].sort((x, y) => x.aFrom - y.aFrom || x.bFrom - y.bFrom);
  const anchors: Anchor[] = [];
  const rows: Row[] = [];
  let pending: Array<Edit & { index: number }> = [];
  let prevA = 0;
  let prevB = 0;
  const flush = (anchorA: number, anchorB: number): void => {
    if (!pending.length) return;
    const first = pending[0];
    rows.push({
      indices: pending.map(c => c.index),
      a: lineStartBefore(a, first.aFrom),
      b: lineStartBefore(b, first.bFrom),
      end: anchors.length,
    });
    anchors.push({
      a: anchorA,
      b: anchorB,
      hatchA: pending.every(c => c.aTo === c.aFrom),
      hatchB: pending.every(c => c.bTo === c.bFrom),
    });
    pending = [];
  };
  const region = (aFrom: number, aTo: number, bFrom: number): void => {
    const p = lineStartAtOrAfter(a, aFrom, aTo);
    if (p === null) return;
    // A line start inside equal text is a line start on the other side too.
    const q = bFrom + (p - aFrom);
    if (pending.length) flush(p, q);
    else anchors.push({ a: p, b: q, hatchA: false, hatchB: false });
  };
  for (const c of sorted) {
    region(prevA, c.aFrom, prevB);
    pending.push(c);
    prevA = Math.max(prevA, c.aTo);
    prevB = Math.max(prevB, c.bTo);
  }
  region(prevA, a.length, prevB);
  const tail = pending;
  if (tail.length) {
    rows.push({ indices: tail.map(c => c.index), a: lineStartBefore(a, tail[0].aFrom), b: lineStartBefore(b, tail[0].bFrom), end: -1 });
  }
  return {
    anchors,
    rows,
    endHatchA: tail.length > 0 && tail.every(c => c.aTo === c.aFrom),
    endHatchB: tail.length > 0 && tail.every(c => c.bTo === c.bFrom),
  };
}

function spacersBefore(list: readonly Spacer[], pos: number): number {
  let sum = 0;
  for (const s of list) if (s.side === -1 && s.pos < pos) sum += s.height;
  return sum;
}

const same = (x: readonly Spacer[], y: readonly Spacer[]): boolean =>
  x.length === y.length && x.every((s, i) => s.pos === y[i].pos && s.side === y[i].side && s.hatch === y[i].hatch && Math.abs(s.height - y[i].height) < 1);

/**
 * Pads the shorter side before each anchor so both sides' anchors sit at the
 * same height, and pads the end so they finish together. Returns whether
 * anything changed (heights then change, and alignment runs again).
 */
export function alignPanes(left: EditorView, right: EditorView, al: Alignment): boolean {
  const oldL = left.state.field(spacerField).list;
  const oldR = right.state.field(spacerField).list;
  const newL: Spacer[] = [];
  const newR: Spacer[] = [];
  let shiftL = 0;
  let shiftR = 0;
  const lenL = left.state.doc.length;
  const lenR = right.state.doc.length;
  for (const anchor of al.anchors) {
    if (anchor.a > lenL || anchor.b > lenR) continue;
    const yl = left.lineBlockAt(anchor.a).top - spacersBefore(oldL, anchor.a) + shiftL;
    const yr = right.lineBlockAt(anchor.b).top - spacersBefore(oldR, anchor.b) + shiftR;
    const d = Math.round(yr - yl);
    if (d > 0) {
      newL.push({ pos: anchor.a, height: d, hatch: anchor.hatchA, side: -1 });
      shiftL += d;
    } else if (d < 0) {
      newR.push({ pos: anchor.b, height: -d, hatch: anchor.hatchB, side: -1 });
      shiftR -= d;
    }
  }
  const total = (v: EditorView, list: readonly Spacer[]): number =>
    v.lineBlockAt(v.state.doc.length).bottom - list.reduce((s, x) => s + x.height, 0);
  const endL = total(left, oldL) + shiftL;
  const endR = total(right, oldR) + shiftR;
  const d = Math.round(endR - endL);
  if (d > 0) newL.push({ pos: lenL, height: d, hatch: al.endHatchA, side: 1 });
  else if (d < 0) newR.push({ pos: lenR, height: -d, hatch: al.endHatchB, side: 1 });
  let changed = false;
  if (!same(oldL, newL)) {
    left.dispatch({ effects: setSpacers.of(newL) });
    changed = true;
  }
  if (!same(oldR, newR)) {
    right.dispatch({ effects: setSpacers.of(newR) });
    changed = true;
  }
  return changed;
}
