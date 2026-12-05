import { describe, it, expect } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import { listPaste, listPastePlan, listPasteTransaction } from '../../src/webview/list-paste';

// List-aware paste: copied list lines merge into the list they land in.
// `|` marks the caret (or `«` and `»` a selection) before the paste and the
// caret after it. Without a plan the paste is CodeMirror's plain one.

function stateOf(doc: string, extra: Parameters<typeof EditorState.create>[0] = {}): EditorState {
  let selection: EditorSelection;
  if (doc.includes('«')) {
    const anchor = doc.indexOf('«');
    doc = doc.replace('«', '');
    const head = doc.indexOf('»');
    doc = doc.replace('»', '');
    selection = EditorSelection.single(anchor, head);
  } else {
    const at = doc.indexOf('|');
    doc = doc.replace('|', '');
    selection = EditorSelection.single(at);
  }
  return EditorState.create({ doc, selection, extensions: [markdown({ extensions: [GFM] }), listPaste()], ...extra });
}

function paste(doc: string, clip: string): string {
  const state = stateOf(doc);
  const spec = listPasteTransaction(state, clip)
    ?? { ...state.replaceSelection(clip), userEvent: 'input.paste' };
  const after = state.update(spec).state;
  const head = after.selection.main.head;
  return after.doc.sliceString(0, head) + '|' + after.doc.sliceString(head);
}

/** Each list item's nesting depth and text, so re-indenting can be checked against the parser. */
function outline(doc: string): string[] {
  const state = EditorState.create({ doc, extensions: [markdown({ extensions: [GFM] })] });
  const out: string[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'ListItem') return;
      let depth = 0;
      for (let p: SyntaxNode | null = node.node.parent; p; p = p.parent) if (p.name === 'ListItem') depth++;
      const line = state.doc.lineAt(node.from).text.trim().replace(/^([-*+]|\d+[.)])\s*/, '');
      out.push(`${depth}:${line}`);
    },
  });
  return out;
}

describe('pasting list lines onto an empty list item', () => {
  it('takes the empty item\'s place instead of doubling the marker', () => {
    expect(paste('- x\n- |', '- a\n- b')).toBe('- x\n- a\n- b|');
    expect(paste('- x\n- |', '- a')).toBe('- x\n- a|');
    expect(paste('1. x\n2. |', '1. a')).toBe('1. x\n2. a|');
  });

  it('continues a partial first line (copied from the middle of an item)', () => {
    expect(paste('- x\n- |', 'pha one\n- b')).toBe('- x\n- pha one\n- b|');
  });

  it('drops the line break of whole copied lines (a triple-click)', () => {
    expect(paste('- x\n- |\n- z', '- a\n')).toBe('- x\n- a|\n- z');
    expect(paste('- x\n- |\n- z', '- a\n- b\n')).toBe('- x\n- a\n- b|\n- z');
  });

  it('renumbers the ordered list it lands in', () => {
    expect(paste('1. x\n2. |', '1. a\n2. b')).toBe('1. x\n2. a\n3. b|');
    expect(paste('1. x\n2. |\n3. z', '1. a\n2. b')).toBe('1. x\n2. a\n3. b|\n4. z');
    expect(paste('1) x\n2) |', '1. a\n2. b')).toBe('1) x\n2) a\n3) b|');
  });

  it('keeps a list numbered 1. 1. 1. that way', () => {
    expect(paste('1. x\n1. |\n1. z', '1. a\n2. b')).toBe('1. x\n1. a\n1. b|\n1. z');
  });

  it('numbers from a lone empty numbered item', () => {
    expect(paste('1. |', '- a\n- b')).toBe('1. a\n2. b|');
    expect(paste('5. |', '1. a\n2. b')).toBe('5. a\n6. b|');
    expect(paste('Intro\n\n3) |', '- a\n- b\n- c')).toBe('Intro\n\n3) a\n4) b\n5) c|');
  });

  it('re-indents to the destination level by structure', () => {
    expect(paste('- x\n- |', '  - g\n  - h')).toBe('- x\n- g\n- h|');
    expect(paste('- x\n  - |', '- a\n  - b')).toBe('- x\n  - a\n    - b|');
    expect(paste('- x\n- |', '    - deep\n      - deeper\n  - up')).toBe('- x\n- deep\n  - deeper\n- up|');
  });

  it('gives top-level items the destination list\'s marker, children their own', () => {
    // A child goes to its new parent's content column: 3 under "2. ", 2 under "- ".
    expect(paste('1. x\n2. |', '- a\n  - c\n- b')).toBe('1. x\n2. a\n   - c\n3. b|');
    expect(paste('- x\n- |', '1. a\n   1. c\n2. b')).toBe('- x\n- a\n  1. c\n- b|');
    expect(paste('* x\n* |', '- a\n- b')).toBe('* x\n* a\n* b|');
    expect(paste('9. x\n10. |', '- a\n  - c')).toBe('9. x\n10. a\n    - c|');
  });

  it('keeps pasted task boxes, and boxes items pasted into a task list', () => {
    expect(paste('- [ ] x\n- [ ] |', '- a\n- [x] b')).toBe('- [ ] x\n- [ ] a\n- [x] b|');
    expect(paste('- x\n- |', '- [x] a\n- [ ] b')).toBe('- x\n- [x] a\n- [ ] b|');
  });

  it('follows a tab-indented list', () => {
    expect(paste('- x\n\t- |', '- a\n  - b')).toBe('- x\n\t- a\n\t\t- b|');
  });

  it('moves continuation lines and code with their item', () => {
    expect(paste('1. x\n2. |', '- a\n\n  more about a\n\n  ```\n  - not a list\n  ```\n- b'))
      .toBe('1. x\n2. a\n\n   more about a\n\n   ```\n   - not a list\n   ```\n3. b|');
  });

  it('keeps the nesting the clipboard had, whatever the destination marker', () => {
    // Depth of each pasted item relative to the first, as the parser sees it.
    const relative = (entries: string[]) => {
      const picked = entries.map(e => e.replace('[ ] ', '')).filter(e => /:[a-e]$/.test(e));
      const base = Number(picked[0].split(':')[0]);
      return picked.map(e => `${Number(e.split(':')[0]) - base}:${e.split(':')[1]}`);
    };
    for (const clip of ['- a\n  - b\n    - c\n  - d\n- e', '1. a\n   1. b\n      - c\n   2. d\n2. e', '10. a\n    - b\n      - c\n    - d\n11. e']) {
      for (const dest of ['1. x\n2. |', '- x\n  - |', '10. x\n11. |', '- [ ] x\n- [ ] |', '* x\n* |']) {
        expect(relative(outline(paste(dest, clip).replace('|', ''))), `${clip} onto ${dest}`).toEqual(relative(outline(clip)));
      }
    }
  });
});

describe('pasting list lines next to existing text', () => {
  it('inserts complete items before an item when the caret is at its start', () => {
    expect(paste('- |existing', '- a\n- b')).toBe('- a\n- b|\n- existing');
    expect(paste('1. |existing', '- a')).toBe('1. a|\n2. existing');
  });

  it('adds complete items after an item (and its children) when the caret is at its end', () => {
    expect(paste('- foo|\n  - child\n- z', '- a\n- b')).toBe('- foo\n  - child\n- a\n- b|\n- z');
    expect(paste('1. foo|\n2. z', '- a')).toBe('1. foo\n2. a|\n3. z');
  });

  it('drops the first marker in the middle of an item\'s text', () => {
    expect(paste('- foo |bar', '- a')).toBe('- foo a|bar');
    expect(paste('- foo |bar', '- a\n- b')).toBe('- foo a\n- b|bar');
    expect(paste('- foo|bar', '- a\n')).toBe('- fooa|\n- bar');
    expect(paste('- «foo» bar', '- a')).toBe('- a| bar');
  });

  it('drops the marker of an item pasted into a paragraph', () => {
    expect(paste('Some |text', '- a')).toBe('Some a|text');
    expect(paste('Some |text', '1. a')).toBe('Some a|text');
  });

  it('starts a list on the next line at the end of a paragraph line', () => {
    expect(paste('Intro:|', '- a\n- b')).toBe('Intro:\n- a\n- b|');
  });

  it('puts the list before a paragraph, with a blank line, at its start', () => {
    expect(paste('|Para text', '- a\n')).toBe('- a|\n\nPara text');
  });

  it('brings nested items out to the left edge on a blank line', () => {
    expect(paste('Para\n\n|', '  - a\n    - b')).toBe('Para\n\n- a\n  - b|');
  });
});

describe('when list paste stays out of the way', () => {
  it('leaves text that holds no list line to the plain paste', () => {
    expect(listPastePlan(stateOf('- x\n- |'), 'plain words')).toBeNull();
    expect(listPastePlan(stateOf('- x\n- |'), '- - -')).toBeNull();
    expect(listPastePlan(stateOf('- x\n- |'), '-dash')).toBeNull();
  });

  it('leaves a paste the plain paste already gets right', () => {
    expect(listPastePlan(stateOf('Para\n\n|'), '- a\n- b')).toBeNull();
    expect(paste('Para\n\n|', '- a\n- b')).toBe('Para\n\n- a\n- b|');
  });

  it('pastes into code, quotes, front matter, read-only editors and several cursors as plain text', () => {
    expect(paste('```\n- |\n```', '- a\n- b')).toBe('```\n- - a\n- b|\n```');
    expect(listPastePlan(stateOf('> - x\n> - |'), '- a')).toBeNull();
    expect(listPastePlan(stateOf('> [!note] Title\n> - |'), '- a')).toBeNull();
    expect(listPastePlan(stateOf('---\ntags: |\n---\n\nText'), '- a')).toBeNull();
    expect(listPasteTransaction(stateOf('- |', { extensions: [markdown(), EditorState.readOnly.of(true)] }), '- a')).toBeNull();
    const multi = EditorState.create({
      doc: '- \n- ',
      extensions: [markdown(), EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(5)]),
    });
    expect(listPastePlan(multi, '- a')).toBeNull();
  });

  it('is one undoable step, renumbering included', async () => {
    const { history, undo } = await import('@codemirror/commands');
    let state = EditorState.create({
      doc: '1. x\n2. \n3. z',
      selection: { anchor: 8 },
      extensions: [markdown({ extensions: [GFM] }), listPaste(), history()],
    });
    state = state.update(listPasteTransaction(state, '1. a\n2. b')!).state;
    expect(state.doc.toString()).toBe('1. x\n2. a\n3. b\n4. z');
    undo({ state, dispatch: tr => { state = tr.state; } });
    expect(state.doc.toString()).toBe('1. x\n2. \n3. z');
  });
});

describe('renumbering after any paste or cut', () => {
  it('renumbers after a plain paste of whole lines into an ordered list', () => {
    // CodeMirror's linewise paste (a caret-only copy) inserts the line above.
    const state = stateOf('1. a\n|2. b');
    const after = state.update({ changes: { from: 5, insert: '1. new\n' }, userEvent: 'input.paste' }).state;
    expect(after.doc.toString()).toBe('1. a\n2. new\n3. b');
  });

  it('closes the gap a cut leaves in an ordered list', () => {
    const state = stateOf('1. a\n2. b\n3. c|');
    const after = state.update({ changes: { from: 5, to: 10 }, userEvent: 'delete.cut' }).state;
    expect(after.doc.toString()).toBe('1. a\n2. c');
  });

  it('leaves ordinary typing, and text pasted within a line, alone', () => {
    const state = stateOf('1. a\n5. b|');
    expect(state.update({ changes: { from: 9, insert: 'c' }, userEvent: 'input.type' }).state.doc.toString()).toBe('1. a\n5. bc');
    expect(paste('1. a\n5. b|', 'c')).toBe('1. a\n5. bc|');
    expect(paste('1. a\n5. «b»', 'https://example.com')).toBe('1. a\n5. https://example.com|');
  });
});
