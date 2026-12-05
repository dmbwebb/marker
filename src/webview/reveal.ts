/**
 * When Markdown syntax is revealed. Decorations hide markers (`#`, `**`,
 * link destinations, fences…) and reveal them where the selection is. With
 * `revealSyntax: 'focused'` an editor without focus reveals nothing, so a
 * document someone is reading renders fully; focusing it brings the reveal
 * back at the caret. Every decoration module asks `revealSelection`,
 * `revealLines` or `revealRanges` instead of reading `state.selection` itself.
 */
import {
  Facet,
  EditorSelection,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type SelectionRange,
  type Transaction,
} from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

export type RevealSyntax = 'always' | 'focused';

const revealSyntax = Facet.define<RevealSyntax, RevealSyntax>({
  combine: values => values[0] ?? 'always',
});

const setEditorFocused = StateEffect.define<boolean>();
const setPointerSelecting = StateEffect.define<boolean>();

// Freeze the reveal selection before CodeMirror handles mouse-down. The real
// selection still follows the pointer, but expanding syntax cannot move its
// target until the gesture ends (including a release outside the editor).
const pointerSelection = StateField.define<{ selection: EditorSelection | null } | null>({
  create: () => null,
  update(value, tr) {
    if (value?.selection && tr.docChanged) value = { selection: value.selection.map(tr.changes) };
    for (const effect of tr.effects) {
      if (!effect.is(setPointerSelecting)) continue;
      if (!effect.value) {
        value = null;
        continue;
      }
      value = { selection: revealing(tr.startState) ? tr.startState.selection : null };
    }
    return value;
  },
});

const pointerReveal = ViewPlugin.fromClass(class {
  private scroll: ReturnType<EditorView['scrollSnapshot']> | null = null;
  constructor(private view: EditorView) {
    view.contentDOM.addEventListener('mousedown', this.down, true);
    view.dom.ownerDocument.addEventListener('mousedown', this.afterDown);
    view.dom.ownerDocument.addEventListener('mouseup', this.up);
    view.dom.ownerDocument.defaultView?.addEventListener('blur', this.up);
  }
  down = (e: MouseEvent) => {
    if (e.button !== 0) return;
    this.scroll = this.view.scrollSnapshot();
    this.view.dispatch({ effects: setPointerSelecting.of(true) });
  };
  afterDown = () => {
    if (!this.scroll) return;
    // Restore after CodeMirror installs the pointer selection. Doing this in
    // the capture listener lets a layout read consume it before the selection.
    const scroll = this.scroll;
    this.scroll = null;
    this.view.dispatch({ effects: scroll });
  };
  up = () => {
    this.scroll = null;
    if (this.view.state.field(pointerSelection)) this.view.dispatch({ effects: setPointerSelecting.of(false) });
  };
  destroy() {
    this.view.contentDOM.removeEventListener('mousedown', this.down, true);
    this.view.dom.ownerDocument.removeEventListener('mousedown', this.afterDown);
    this.view.dom.ownerDocument.removeEventListener('mouseup', this.up);
    this.view.dom.ownerDocument.defaultView?.removeEventListener('blur', this.up);
  }
});

/** Whether the editor has focus, kept in the state so decorations can read it. */
const editorFocused = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setEditorFocused)) return effect.value;
    return value;
  },
});

/** The reveal mode plus the focus tracking it needs. */
export function revealSyntaxMode(mode: RevealSyntax): Extension {
  return [
    revealSyntax.of(mode),
    editorFocused,
    pointerSelection,
    pointerReveal,
    EditorView.focusChangeEffect.of((_state, focusing) => setEditorFocused.of(focusing)),
  ];
}

function revealing(state: EditorState): boolean {
  return state.facet(revealSyntax) === 'always' || state.field(editorFocused, false) === true;
}

const NO_RANGES: readonly SelectionRange[] = [];

/** The main selection range for reveal checks, or null when nothing is revealed. */
export function revealSelection(state: EditorState): SelectionRange | null {
  const frozen = state.field(pointerSelection, false);
  if (frozen) return frozen.selection?.main ?? null;
  return revealing(state) ? state.selection.main : null;
}

/**
 * The line numbers the main selection covers, for line-based reveals (both
 * ends inclusive). When nothing is revealed, `to` < `from`, so no line is in it.
 */
export function revealLines(state: EditorState): { from: number; to: number } {
  const sel = revealSelection(state);
  if (!sel) return { from: 0, to: -1 };
  return { from: state.doc.lineAt(sel.from).number, to: state.doc.lineAt(sel.to).number };
}

/** Every selection range for reveal checks; empty when nothing is revealed. */
export function revealRanges(state: EditorState): readonly SelectionRange[] {
  const frozen = state.field(pointerSelection, false);
  if (frozen) return frozen.selection?.ranges ?? NO_RANGES;
  return revealing(state) ? state.selection.ranges : NO_RANGES;
}

/**
 * Whether a transaction changes what is revealed other than through its
 * selection: gaining or losing focus in 'focused' mode. ('always' editors
 * never rebuild on focus.)
 */
export function revealChanged(tr: Transaction): boolean {
  if (tr.effects.some(effect => effect.is(setPointerSelecting))) return true;
  if (tr.startState.facet(revealSyntax) !== 'focused') return false;
  const before = tr.startState.field(editorFocused, false) === true;
  return tr.effects.some(effect => effect.is(setEditorFocused) && effect.value !== before);
}

/** Whether a view update may change what is revealed (selection or focus). */
export function revealUpdate(update: ViewUpdate): boolean {
  return update.selectionSet || update.transactions.some(revealChanged);
}
