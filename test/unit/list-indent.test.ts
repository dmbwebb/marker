import { describe, it, expect } from 'vitest';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import type { EditorView } from '@codemirror/view';
import { indentListItem, outdentListItem } from '../../src/webview/commands';
import { caretOnEmptyListItem } from '../../src/webview/list-indent';

// Tab / Shift-Tab list nesting. A list item only nests in CommonMark when its
// marker reaches the parent's content column (3 under "1. ", 4 under
// "10. "), so these cases pin the exact source text each key produces.

function createView(doc: string, anchor: number, head = anchor): EditorView {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: { anchor, head },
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

// Cursor at the end of the line containing `needle`.
function atEndOf(doc: string, needle: string): number {
  const index = doc.indexOf(needle);
  expect(index).toBeGreaterThanOrEqual(0);
  const lineEnd = doc.indexOf('\n', index);
  return lineEnd === -1 ? doc.length : lineEnd;
}

function tab(doc: string, needle: string): string {
  const view = createView(doc, atEndOf(doc, needle));
  expect(indentListItem(view)).toBe(true);
  return view.state.doc.toString();
}

function shiftTab(doc: string, needle: string): string {
  const view = createView(doc, atEndOf(doc, needle));
  expect(outdentListItem(view)).toBe(true);
  return view.state.doc.toString();
}

// Nesting depth of the list item on `line` (1-based), as the renderer sees it.
function depthOfLine(doc: string, line: number): number {
  const state = EditorState.create({ doc, extensions: [markdown({ extensions: [GFM] })] });
  const pos = state.doc.line(line).from + /^[ \t]*/.exec(state.doc.line(line).text)![0].length;
  let depth = 0;
  for (let node = syntaxTree(state).resolveInner(pos, 1).parent; node; node = node.parent) {
    if (node.name === 'BulletList' || node.name === 'OrderedList') depth++;
  }
  return depth - 1;
}

describe('Tab nests numbered list items', () => {
  it('nests a fresh item typed after Enter under the item above, numbered from 1', () => {
    const doc = '1. first\n2. ';
    const view = createView(doc, doc.length);

    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('1. first\n   1. ');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(depthOfLine(view.state.doc.toString(), 2)).toBe(1);
  });

  it('renumbers the siblings left behind', () => {
    expect(tab('1. A\n2. B\n3. C\n4. D', 'B')).toBe('1. A\n   1. B\n2. C\n3. D');
  });

  it('keeps a custom list start for the items left behind', () => {
    expect(tab('5. A\n6. B\n7. C', 'B')).toBe('5. A\n   1. B\n6. C');
  });

  it('indents to the content column of wide markers', () => {
    expect(tab('9. A\n10. B\n11. C', 'C')).toBe('9. A\n10. B\n    1. C');
    const nested = tab('10. A\n11. B', 'B');
    expect(nested).toBe('10. A\n    1. B');
    expect(depthOfLine(nested, 2)).toBe(1);
  });

  it('joins an existing child list and continues its numbering', () => {
    expect(tab('1. A\n   1. x\n2. B\n3. C', 'B')).toBe('1. A\n   1. x\n   2. B\n2. C');
  });

  it('carries the item\'s own children along', () => {
    expect(tab('1. A\n2. B\n   1. b1\n   2. b2\n3. C', '2. B')).toBe(
      '1. A\n   1. B\n      1. b1\n      2. b2\n2. C'
    );
  });

  it('nests a multi-line selection of siblings together', () => {
    const doc = '1. A\n2. B\n3. C\n4. D';
    const view = createView(doc, doc.indexOf('2.'), atEndOf(doc, '3. C'));

    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('1. A\n   1. B\n   2. C\n2. D');
  });

  it('keeps the caret inside the item text', () => {
    const doc = '1. A\n2. Bxyz';
    const caret = doc.indexOf('xyz');
    const view = createView(doc, caret);

    indentListItem(view);
    expect(view.state.doc.toString()).toBe('1. A\n   1. Bxyz');
    expect(view.state.sliceDoc(view.state.selection.main.head)).toBe('xyz');
  });

  it('supports ")" delimiters', () => {
    expect(tab('1) A\n2) B', 'B')).toBe('1) A\n   1) B');
  });

  it('nests under a bullet parent at its content column', () => {
    expect(tab('- A\n- B\n  1. x\n  2. y', 'y')).toBe('- A\n- B\n  1. x\n     1. y');
  });

  it('is a single transaction (one undo step)', () => {
    const doc = '1. A\n2. B\n3. C';
    const start = EditorState.create({
      doc,
      extensions: [markdown({ extensions: [GFM] })],
      selection: { anchor: atEndOf(doc, 'B') },
    });
    let transactions = 0;
    let state = start;
    const view = {
      get state() {
        return state;
      },
      dispatch(...specs: TransactionSpec[]) {
        transactions++;
        state = state.update(...specs).state;
      },
    } as unknown as EditorView;

    indentListItem(view);
    expect(transactions).toBe(1);
    expect(state.doc.toString()).toBe('1. A\n   1. B\n2. C');
  });
});

describe('Shift-Tab lifts numbered list items', () => {
  it('reverses Tab exactly', () => {
    const doc = '1. A\n2. B\n3. C';
    const nested = tab(doc, 'B');
    expect(shiftTab(nested, 'B')).toBe(doc);
  });

  it('adopts the following siblings as children and renumbers both lists', () => {
    expect(shiftTab('1. A\n   1. B\n   2. C\n2. D', 'B')).toBe('1. A\n2. B\n   1. C\n3. D');
  });

  it('lifts a multi-line selection together', () => {
    const doc = '1. A\n   1. B\n   2. C\n2. D';
    const view = createView(doc, doc.indexOf('1. B'), atEndOf(doc, '2. C'));

    expect(outdentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('1. A\n2. B\n3. C\n4. D');
  });

  it('carries children out with the item', () => {
    expect(shiftTab('1. A\n   1. B\n      1. b1\n2. C', 'B')).toBe('1. A\n2. B\n   1. b1\n3. C');
  });

  it('does not renumber when a top-level item only loses stray indentation', () => {
    expect(shiftTab('  3. A\n  4. B', 'A')).toBe('3. A\n  4. B');
  });

  it('returns false when a flush top-level item has nowhere to go', () => {
    const view = createView('1. A', 4);
    expect(outdentListItem(view)).toBe(false);
    expect(view.state.doc.toString()).toBe('1. A');
  });
});

describe('Tab on bullets and edge cases', () => {
  it('moves only an empty marker on Tab and Shift-Tab, keeping following children in place', () => {
    const doc = '- A\n- \n  - child\n    - grandchild';
    const view = createView(doc, 6);
    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('- A\n  - \n  - child\n    - grandchild');
    expect(outdentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('carries explicitly selected descendants with an empty parent', () => {
    const doc = '- A\n- \n  - child\n    - grandchild';
    const view = createView(doc, 6, atEndOf(doc, 'child'));
    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('- A\n  - \n    - child\n      - grandchild');
  });

  it('carries continuation content even when the marker line is blank', () => {
    expect(tab('- A\n- \n  paragraph\n  - child', '- \n')).toBe(
      '- A\n  - \n    paragraph\n    - child'
    );
  });

  it('nests bullets two columns in, as before', () => {
    expect(tab('- parent\n- child', 'child')).toBe('- parent\n  - child');
    expect(tab('- a\n  - b\n  - c', 'c')).toBe('- a\n  - b\n    - c');
  });

  it('nests task items under the item text, not the checkbox', () => {
    expect(tab('- [ ] A\n- [ ] B', 'B')).toBe('- [ ] A\n  - [ ] B');
  });

  it('first item: keeps the small indent but never pushes it out of the list', () => {
    const view = createView('- foo', 5);
    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('  - foo');
    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('   - foo');
    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('   - foo');
    expect(depthOfLine(view.state.doc.toString(), 1)).toBe(0);
  });

  it('first item of a numbered list keeps its start number', () => {
    expect(tab('3. A\n4. B', 'A')).toBe('  3. A\n4. B');
  });

  it('uses tabs in lists that already indent with tabs', () => {
    expect(tab('1. A\n\t1. x\n2. B', 'B')).toBe('1. A\n\t1. x\n\t2. B');
    expect(tab('- A\n\t- x\n- B\n- C', 'C')).toBe('- A\n\t- x\n- B\n\t- C');
    expect(shiftTab('- A\n\t- x\n- B\n\t- C', 'C')).toBe('- A\n\t- x\n- B\n- C');
  });

  it('ignores non-list lines', () => {
    const view = createView('plain text', 3);
    expect(indentListItem(view)).toBe(false);
    expect(outdentListItem(view)).toBe(false);
  });

  it('leaves list-looking lines outside the list tree on the old fixed shift', () => {
    expect(tab('```\n- x\n```', '- x')).toBe('```\n  - x\n```');
  });

  it('handles emoji and CJK item text', () => {
    expect(tab('1. 🎯 目標\n2. 😀 テスト', 'テスト')).toBe('1. 🎯 目標\n   1. 😀 テスト');
  });

  it('renumbers a 2,000-item list quickly and correctly', () => {
    const doc = Array.from({ length: 2000 }, (_, i) => `${i + 1}. item ${i + 1}`).join('\n');
    const view = createView(doc, atEndOf(doc, '1000. item 1000'));
    const started = performance.now();

    expect(indentListItem(view)).toBe(true);
    const elapsed = performance.now() - started;
    const lines = view.state.doc.toString().split('\n');
    // Nested under "999. ", whose text starts at column 5.
    expect(lines[999]).toBe('     1. item 1000');
    expect(lines[1000]).toBe('1000. item 1001');
    expect(lines[1999]).toBe('1999. item 2000');
    expect(elapsed).toBeLessThan(500);
  });

  it('nests correctly when the list sits after more text than a quick parse reaches', () => {
    const filler = Array.from({ length: 40000 }, (_, i) => `Paragraph ${i} with *some* text and a [link](https://example.com/${i}).\n`).join('\n');
    const doc = `${filler}\n1. first\n2. second\n3. third`;
    const view = createView(doc, atEndOf(doc, '2. second'));

    expect(indentListItem(view)).toBe(true);
    expect(view.state.doc.toString().slice(filler.length + 1)).toBe('1. first\n   1. second\n2. third');
  });

  it('leaves unrelated lists in the document untouched', () => {
    const doc = '1. A\n1. A2\n\ntext\n\n1. A\n2. B\n3. C';
    expect(tab(doc, '2. B')).toBe('1. A\n1. A2\n\ntext\n\n1. A\n   1. B\n2. C');
  });
});

describe('caretOnEmptyListItem', () => {
  const at = (doc: string, anchor: number, head = anchor) => caretOnEmptyListItem(createView(doc, anchor, head).state);

  it('is true for a caret anywhere on a line holding only a marker', () => {
    for (const line of ['- ', '* ', '+ ', '-', '2. ', '10) ', '  - ', '\t1. ', '- [ ] ', '- [x]', '1.  ']) {
      const doc = `- above\n${line}`;
      expect(at(doc, doc.length), JSON.stringify(line)).toBe(true);
      expect(at(doc, doc.indexOf('\n') + 1), JSON.stringify(line)).toBe(true);
    }
  });

  it('is false on items with text, other lines, selections and multiple cursors', () => {
    expect(at('- item', 6)).toBe(false);
    expect(at('- [ ] task', 10)).toBe(false);
    expect(at('plain', 5)).toBe(false);
    expect(at('', 0)).toBe(false);
    expect(at('> - ', 4)).toBe(false);
    expect(at('---', 3)).toBe(false);
    expect(at('- a\n- ', 0, 6)).toBe(false);
    const multi = EditorState.create({
      doc: '- \n- ',
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(5)]),
    });
    expect(caretOnEmptyListItem(multi)).toBe(false);
  });
});
