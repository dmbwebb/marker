import { describe, it, expect } from 'vitest';
import { EditorState, EditorSelection, type StateCommand } from '@codemirror/state';
import {
  markdown,
  markdownKeymap,
  insertNewlineContinueMarkup,
  deleteMarkupBackward,
} from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';

// These are the StateCommands core.ts wires onto Enter/Backspace (via
// markdownKeymap at Prec.high). They're tested here without an EditorView by
// running them against a dispatch-capturing target. Expected outputs were
// established with discovery runs against @codemirror/lang-markdown 6.5.0.

function createState(doc: string, cursorPos: number): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursorPos),
    extensions: [markdown({ extensions: [GFM] })],
  });
}

interface CommandResult {
  handled: boolean;
  doc: string | null;
  head: number | null;
}

function runCommand(command: StateCommand, doc: string, cursorPos: number): CommandResult {
  const state = createState(doc, cursorPos);
  let result: EditorState | null = null;
  const handled = command({
    state,
    dispatch: (tr) => {
      result = tr.state;
    },
  });
  return {
    handled,
    doc: result ? (result as EditorState).doc.toString() : null,
    head: result ? (result as EditorState).selection.main.head : null,
  };
}

describe('markdownKeymap export', () => {
  it('binds Enter to insertNewlineContinueMarkup and Backspace to deleteMarkupBackward', () => {
    const byKey = Object.fromEntries(markdownKeymap.map((binding) => [binding.key, binding.run]));
    expect(byKey['Enter']).toBe(insertNewlineContinueMarkup);
    expect(byKey['Backspace']).toBe(deleteMarkupBackward);
  });
});

describe('insertNewlineContinueMarkup (Enter)', () => {
  it('continues a bullet list', () => {
    const result = runCommand(insertNewlineContinueMarkup, '- foo', 5);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- foo\n- ');
    expect(result.head).toBe(8);
  });

  it('continues an ordered list with an incremented number', () => {
    const result = runCommand(insertNewlineContinueMarkup, '1. foo', 6);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('1. foo\n2. ');
    expect(result.head).toBe(10);
  });

  it('continues a task list with a fresh unchecked box', () => {
    const result = runCommand(insertNewlineContinueMarkup, '- [ ] foo', 9);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- [ ] foo\n- [ ] ');
    expect(result.head).toBe(16);
  });

  it('continues a checked task item with a fresh unchecked box', () => {
    const result = runCommand(insertNewlineContinueMarkup, '- [x] foo', 9);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- [x] foo\n- [ ] ');
    expect(result.head).toBe(16);
  });

  it('continues a blockquote', () => {
    const result = runCommand(insertNewlineContinueMarkup, '> foo', 5);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('> foo\n> ');
    expect(result.head).toBe(8);
  });

  it('continues a nested list at the nested depth', () => {
    const result = runCommand(insertNewlineContinueMarkup, '- foo\n  - bar', 13);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- foo\n  - bar\n  - ');
    expect(result.head).toBe(18);
  });

  it('removes the marker when Enter is pressed on an empty trailing list item', () => {
    const result = runCommand(insertNewlineContinueMarkup, '- a\n- b\n- ', 10);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- a\n- b\n');
    expect(result.head).toBe(8);
  });

  it('splits a tight two-item list on empty-item Enter, then removes the marker on the next Enter', () => {
    // Upstream nuance: with only one item above, the first Enter makes the
    // tight list non-tight (blank line above the empty item)...
    const first = runCommand(insertNewlineContinueMarkup, '- foo\n- ', 8);
    expect(first.handled).toBe(true);
    expect(first.doc).toBe('- foo\n\n- ');
    expect(first.head).toBe(9);

    // ...and the second Enter (blank line now precedes) removes the marker.
    const second = runCommand(insertNewlineContinueMarkup, '- foo\n\n- ', 9);
    expect(second.handled).toBe(true);
    expect(second.doc).toBe('- foo\n\n');
    expect(second.head).toBe(7);
  });

  it('returns false in a plain paragraph (defaultKeymap handles Enter)', () => {
    const result = runCommand(insertNewlineContinueMarkup, 'foo', 3);
    expect(result.handled).toBe(false);
  });

  it('returns false inside a fenced code block (plain newline)', () => {
    // Cursor at end of "code" inside the fence.
    const result = runCommand(insertNewlineContinueMarkup, '```\ncode\n```', 8);
    expect(result.handled).toBe(false);
  });

  it('returns false in an empty document', () => {
    const result = runCommand(insertNewlineContinueMarkup, '', 0);
    expect(result.handled).toBe(false);
  });
});

describe('deleteMarkupBackward (Backspace)', () => {
  it('deletes a bullet marker just after it', () => {
    const result = runCommand(deleteMarkupBackward, '- foo', 2);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('foo');
    expect(result.head).toBe(0);
  });

  it('deletes a task-list marker just after it', () => {
    const result = runCommand(deleteMarkupBackward, '- [ ] foo', 6);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('foo');
    expect(result.head).toBe(0);
  });

  it('dedents a nested item by one level', () => {
    const result = runCommand(deleteMarkupBackward, '- foo\n  - bar', 10);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('- foo\n  bar');
    expect(result.head).toBe(8);
  });

  it('deletes a blockquote marker just after it', () => {
    const result = runCommand(deleteMarkupBackward, '> foo', 2);
    expect(result.handled).toBe(true);
    expect(result.doc).toBe('foo');
    expect(result.head).toBe(0);
  });

  it('returns false in the middle of item text (defaultKeymap handles Backspace)', () => {
    const result = runCommand(deleteMarkupBackward, '- foo', 4);
    expect(result.handled).toBe(false);
  });

  it('returns false at the start of a plain line', () => {
    const result = runCommand(deleteMarkupBackward, 'foo', 0);
    expect(result.handled).toBe(false);
  });
});
