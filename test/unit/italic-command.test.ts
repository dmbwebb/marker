import { describe, it, expect } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import type { EditorView } from '@codemirror/view';
import { formattingKeyBindings, toggleItalic } from '../../src/webview/commands';

function createView(doc: string, from: number, to = from): EditorView {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: { anchor: from, head: to },
  });

  return {
    get state(): EditorState {
      return state;
    },
    dispatch(...specs: TransactionSpec[]): void {
      state = state.update(...specs).state;
    },
  } as unknown as EditorView;
}

describe('italic command', () => {
  it('wraps the selected text in single asterisks', () => {
    const view = createView('make italic', 5, 11);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make *italic*');
    expect(view.state.selection.main.from).toBe(6);
    expect(view.state.selection.main.to).toBe(12);
  });

  it('removes existing single-asterisk italic markers', () => {
    const view = createView('make *italic*', 6, 12);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make italic');
    expect(view.state.selection.main.from).toBe(5);
    expect(view.state.selection.main.to).toBe(11);
  });

  it('adds italic markers inside existing bold markers', () => {
    const view = createView('make **bold**', 7, 11);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make ***bold***');
  });

  it('removes italic from bold italic text, keeping it bold', () => {
    const view = createView('make ***both***', 8, 12);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make **both**');
    expect(view.state.selection.main.from).toBe(7);
    expect(view.state.selection.main.to).toBe(11);
  });

  it('removes italic when the selection includes its asterisks', () => {
    const view = createView('make *italic* now', 5, 13);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make italic now');
    expect(view.state.selection.main.from).toBe(5);
    expect(view.state.selection.main.to).toBe(11);
  });

  it('does not unwrap a selection that merely starts and ends with separate italics', () => {
    const view = createView('*a* and *b*', 0, 11);

    expect(toggleItalic(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('**a* and *b**');
  });

  it('binds Command-I through the shared formatting keymap', () => {
    const view = createView('make italic', 5, 11);
    const binding = formattingKeyBindings.find((item) => item.key === 'Mod-i');

    expect(binding).toBeDefined();
    expect(binding?.run?.(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make *italic*');
  });
});
