/**
 * Source view (Marker.app's rail, Command+Option+U): the same editor shows the
 * file as it is on disk, raw Markdown in the code font with light highlighting,
 * comment markers and the comment block included, nothing hidden and nothing
 * protected. Switching keeps the document, caret, selection and undo history,
 * and holds the caret's line (or, when the caret is out of view, the top line)
 * where it was on screen.
 *
 * Whatever renders the document is wrapped in `renderedOnly`, which puts it in
 * a compartment that is emptied while Source is on. A view drawn over the
 * document (the changes view) takes the button over while it shows, through
 * `sourceOverride`.
 */
import {
  Compartment,
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { getFrontmatterRange } from './decorations/frontmatter';
import { commitTableCellDraft } from './decorations/tables';
import { setActiveComment, setDraft } from './comments/state';
import { getRail, railItems, type RailItem } from './rail-api';

/** Raw Markdown's highlighting, shared with the changes view's Source layout. */
export const sourceHighlight = HighlightStyle.define([
  { tag: tags.processingInstruction, color: 'rgba(0, 0, 0, 0.35)' },
  { tag: tags.heading, fontWeight: '650' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: [tags.link, tags.url], color: '#0969da' },
  { tag: [tags.comment, tags.meta], color: 'rgba(0, 0, 0, 0.45)' },
  { tag: tags.monospace, color: '#57606a' },
]);

const SOURCE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4"/></svg>';

const setSource = StateEffect.define<boolean>();

const sourceField = StateField.define<boolean>({
  create: () => false,
  update(on, tr) {
    for (const e of tr.effects) if (e.is(setSource)) on = e.value;
    return on;
  },
});

interface Slot {
  compartment: Compartment;
  content: Extension;
}

const slots = Facet.define<Slot>();

/**
 * Rendering that Source view takes away (decorations, widgets, the comment
 * margin). `source`: the editor starts in Source view.
 */
export function renderedOnly(content: Extension, source = false): Extension {
  const compartment = new Compartment();
  return [compartment.of(source ? [] : content), slots.of({ compartment, content })];
}

const frontmatterMark = Decoration.mark({ class: 'cm-md-source-frontmatter' });

/**
 * Front matter is YAML, which the Markdown parser reads as a Setext heading:
 * keep it plain and muted rather than bold.
 */
export const sourceFrontmatter = StateField.define<DecorationSet>({
  create: state => frontmatterDecorations(state),
  update: (deco, tr) => (tr.docChanged ? frontmatterDecorations(tr.state) : deco),
  provide: f => EditorView.decorations.from(f),
});

function frontmatterDecorations(state: EditorState): DecorationSet {
  const range = getFrontmatterRange(state);
  return range && range.to > range.from ? Decoration.set(frontmatterMark.range(range.from, range.to)) : Decoration.none;
}

const sourceLook = new Compartment();
const SOURCE_LOOK: Extension = [
  syntaxHighlighting(sourceHighlight),
  sourceFrontmatter,
  EditorView.editorAttributes.of({ class: 'cm-md-source' }),
];

function switchEffects(state: EditorState, on: boolean): StateEffect<unknown>[] {
  return [
    setSource.of(on),
    sourceLook.reconfigure(on ? SOURCE_LOOK : []),
    ...state.facet(slots).map(s => s.compartment.reconfigure(on ? [] : s.content)),
  ];
}

/** True while the editor shows its source. */
export function isSourceView(state: EditorState): boolean {
  return state.field(sourceField, false) === true;
}

/** Holds the caret's line where it is on screen when it is in view, otherwise the top line. */
function holdScroll(view: EditorView): StateEffect<unknown> {
  const head = view.state.selection.main.head;
  const top = view.scrollDOM.getBoundingClientRect().top;
  let caret: { top: number; bottom: number } | null = null;
  try {
    caret = view.coordsAtPos(head);
  } catch {
    // No layout (jsdom).
  }
  if (caret && caret.top >= top && caret.bottom <= top + view.scrollDOM.clientHeight) {
    return EditorView.scrollIntoView(head, { y: 'start', yMargin: caret.top - top });
  }
  return view.scrollSnapshot();
}

/**
 * Shows the source (`on`) or the rendered document. Returns false when nothing
 * changed, including in an editor without Source view.
 */
export function setSourceView(view: EditorView, on: boolean): boolean {
  if (view.state.field(sourceField, false) === undefined || isSourceView(view.state) === on) return false;
  if (on) commitTableCellDraft(view);
  view.dispatch({ effects: [...switchEffects(view.state, on), holdScroll(view)] });
  if (!on) leaveHiddenText(view);
  return true;
}

/**
 * A caret left inside text the rendered document hides (a comment marker) moves
 * to the nearer edge; the comments' caret filter keeps it before a trailing
 * comment block.
 */
function leaveHiddenText(view: EditorView): void {
  const hidden = view.state.facet(EditorView.atomicRanges).map(ranges => ranges(view));
  const snap = (pos: number): number => {
    let out = pos;
    for (const set of hidden) {
      set.between(pos, pos, (from, to) => {
        if (from < pos && pos < to) {
          out = pos - from <= to - pos ? from : to;
          return false;
        }
      });
      if (out !== pos) break;
    }
    return out;
  };
  const sel = view.state.selection;
  const next = EditorSelection.create(sel.ranges.map(r => EditorSelection.range(snap(r.anchor), snap(r.head))), sel.mainIndex);
  const tr = view.state.update({ selection: next });
  if (!tr.newSelection.eq(sel)) view.dispatch(tr);
}

const sourceListeners = Facet.define<(on: boolean) => void>();

/** Tells the host about every switch, and tidies the caret after one that left Source view. */
const sourceWatcher = ViewPlugin.define(view => ({
  update(u: ViewUpdate) {
    const was = isSourceView(u.startState);
    const now = isSourceView(u.state);
    if (was === now) return;
    for (const listener of u.state.facet(sourceListeners)) listener(now);
    if (was) {
      // Not inside an update: dispatching there is not allowed.
      queueMicrotask(() => { if (view.dom.isConnected && !isSourceView(view.state)) leaveHiddenText(view); });
    }
  },
}));

/**
 * Comment threads show only in the rendered document: opening one (the
 * Comments panel, Command+Option+Down) leaves Source view in the same step.
 */
const leaveForThreads = EditorState.transactionExtender.of(tr => {
  if (!isSourceView(tr.startState) || tr.effects.some(e => e.is(setSource))) return null;
  const opens = tr.effects.some(e =>
    (e.is(setActiveComment) && e.value.explicit && e.value.id !== null) || (e.is(setDraft) && e.value !== null));
  return opens ? { effects: switchEffects(tr.startState, false) } : null;
});

/** A view drawn over the document (the changes view) answers for Source while it shows. */
export interface SourceOverride {
  /** Its own Source switch, or null while it is not showing. */
  source(view: EditorView): boolean | null;
  toggle(view: EditorView): void;
}

export const sourceOverride = Facet.define<SourceOverride>();

function overriding(view: EditorView): SourceOverride | null {
  return view.state.facet(sourceOverride).find(o => o.source(view) !== null) ?? null;
}

const sourceRailItem: RailItem = {
  id: 'source',
  label: 'Source',
  shortcut: '⌘⌥U',
  icon: SOURCE_ICON,
  group: 'style',
  order: 0,
  active: view => overriding(view)?.source(view) ?? isSourceView(view.state),
  run(view) {
    const over = overriding(view);
    if (over) over.toggle(view);
    else setSourceView(view, !isSourceView(view.state));
  },
};

/**
 * Command+Option+U, Safari's View Source. Option+U is a dead key on a Mac, so
 * the letter is matched by key code, not by character; a capture listener runs
 * ahead of the text input. The window listener catches it while nothing has
 * focus (the changes view's read-only layouts).
 */
const sourceShortcut = ViewPlugin.define(view => {
  const onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || !e.metaKey || !e.altKey || e.shiftKey || e.ctrlKey) return;
    if (e.keyCode ? e.keyCode !== 85 : e.code !== 'KeyU') return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) getRail(view)?.run('source');
  };
  const doc = view.dom.ownerDocument;
  const onWindowKey = (e: KeyboardEvent): void => {
    if (e.target === doc.body || e.target === doc.documentElement || e.target === doc) onKey(e);
  };
  view.dom.addEventListener('keydown', onKey, true);
  doc.defaultView?.addEventListener('keydown', onWindowKey);
  return {
    destroy() {
      view.dom.removeEventListener('keydown', onKey, true);
      doc.defaultView?.removeEventListener('keydown', onWindowKey);
    },
  };
});

/**
 * Command+Option+M comments on the selection, which only the rendered document
 * can show: leave Source first (moving a selection end out of any marker), then
 * let the comments' own binding run.
 */
const commentFromSource = Prec.highest(keymap.of([
  { key: 'Mod-Alt-m', run: view => { setSourceView(view, false); return false; } },
]));

export interface SourceViewOptions {
  /** Start in Source view (the host keeping it across a reload); pass the same to `renderedOnly`. */
  source?: boolean;
  /** Hears every switch: the button, the shortcut, a thread opening, the changes view. */
  onChange?(on: boolean): void;
}

/** Source view and its rail button (with the rail only; `renderedOnly` wraps what it takes away). */
export function sourceView(options: SourceViewOptions = {}): Extension {
  const source = options.source === true;
  return [
    source ? sourceField.init(() => true) : sourceField,
    sourceLook.of(source ? SOURCE_LOOK : []),
    options.onChange ? sourceListeners.of(options.onChange) : [],
    sourceWatcher,
    leaveForThreads,
    sourceShortcut,
    commentFromSource,
    railItems.of(sourceRailItem),
  ];
}
