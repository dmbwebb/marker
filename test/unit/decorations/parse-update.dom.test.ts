import { expect, it } from 'vitest';
import { EditorState, RangeSet } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { forceParsing, syntaxTree } from '@codemirror/language';
import { wysiwygDecorations } from '../../../src/webview/decorations';
import { revealSyntaxMode } from '../../../src/webview/reveal';

it('renders newly parsed Markdown before the first pointer selection', () => {
  const doc = ('A paragraph with **important evidence** and observations.\n\n').repeat(4000);
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, extensions: [
      markdown(), revealSyntaxMode('focused'), wysiwygDecorations,
    ] }),
  });
  try {
    const originalSelection = view.state.selection;
    const initialTree = syntaxTree(view.state);
    expect(initialTree.length).toBeLessThan(doc.length);
    expect(forceParsing(view, doc.length, 5000)).toBe(true);
    expect(syntaxTree(view.state)).not.toBe(initialTree);
    expect(view.state.selection.eq(originalSelection)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    const beforePointer = view.plugin(wysiwygDecorations)!.decorations;
    const lastBold = doc.lastIndexOf('important evidence');
    let rendered = false;
    beforePointer.between(lastBold, lastBold + 18, (from, to, value) => {
      if (from === lastBold && value.spec.class === 'cm-md-bold') rendered = true;
    });
    expect(rendered).toBe(true);
    // Entering pointer-selection mode must not suddenly catch up on stale
    // syntax and rewrap the word before CodeMirror resolves the click.
    view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    expect(RangeSet.eq([view.plugin(wysiwygDecorations)!.decorations], [beforePointer])).toBe(true);
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
  } finally {
    view.destroy();
    view.dom.remove();
  }
});
