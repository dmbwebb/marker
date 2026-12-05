/**
 * Keeps the scroller still while CodeMirror redraws.
 *
 * WebKit (Marker.app's and Portal's WKWebView) can move the editor's scroller
 * while CodeMirror rewrites its lines, with no script asking for it:
 *
 * - In a document scrolled to its end, by up to 400px when a drag selection
 *   reached two characters (selection-match highlights, since removed, redrew
 *   every line holding a match) or a click ends a selection (revealed syntax
 *   refreshes), at the layout that writing the DOM selection back forces.
 * - In a long document, to the top when it is scrolled far in one go (a
 *   reading position restored, the scrollbar dragged), while CodeMirror draws
 *   the newly visible lines.
 *
 * CodeMirror reads the scroll position before it redraws and only scrolls on
 * purpose afterwards (following the caret, keeping the text above steady), so
 * any movement during the redraw is the browser's: the position read before is
 * put back as soon as the redraw is done, before the next paint.
 */
import { EditorView, ViewPlugin } from '@codemirror/view';
import type { Extension } from '@codemirror/state';

const scrollGuard = ViewPlugin.fromClass(class {
  private top: number | null = null;
  constructor(private view: EditorView) {}
  // Plugins update just before CodeMirror redraws, both when it applies
  // transactions and when it measures. The position is only good for this
  // synchronous redraw, never a later one.
  update() {
    const top = this.view.scrollDOM.scrollTop;
    this.top = top;
    queueMicrotask(() => { if (this.top === top) this.top = null; });
  }
  // Right after a redraw; when applying transactions, also after the DOM
  // selection is written back.
  docViewUpdate() {
    this.restore();
  }
  restore() {
    const top = this.top;
    this.top = null;
    const scroller = this.view.scrollDOM;
    if (top !== null && Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top;
  }
});

export const holdScrollDuringUpdates: Extension = [
  scrollGuard,
  // A transaction that redraws nothing still writes the DOM selection back.
  EditorView.updateListener.of(update => {
    if (update.transactions.length) update.view.plugin(scrollGuard)?.restore();
  }),
];
