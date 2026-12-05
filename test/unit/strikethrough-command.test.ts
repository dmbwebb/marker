import { describe, it, expect } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import type { EditorView } from '@codemirror/view';
import { formattingKeyBindings, toggleStrikethrough } from '../../src/webview/commands';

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

describe('strikethrough command', () => {
  it('wraps the selected text in double tildes', () => {
    const view = createView('make strike', 5, 11);

    expect(toggleStrikethrough(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make ~~strike~~');
    expect(view.state.selection.main.from).toBe(7);
    expect(view.state.selection.main.to).toBe(13);
  });

  it('removes existing double-tilde strikethrough markers', () => {
    const view = createView('make ~~strike~~', 7, 13);

    expect(toggleStrikethrough(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make strike');
    expect(view.state.selection.main.from).toBe(5);
    expect(view.state.selection.main.to).toBe(11);
  });

  it('binds Command-Shift-X through the shared formatting keymap', () => {
    const view = createView('make strike', 5, 11);
    const binding = formattingKeyBindings.find((item) => item.key === 'Mod-Shift-x');

    expect(binding).toBeDefined();
    expect(binding?.run?.(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('make ~~strike~~');
  });
});
