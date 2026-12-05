import { afterEach, describe, expect, it } from 'vitest';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { toggleBold } from '../../src/webview/commands';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
let editor: EditorHandle;
function setup(doc = '') {
  const parent = document.createElement('div');
  document.body.append(parent);
  editor = createEditor({ parent, content: doc, onEdit() {}, onOpenLink() {} });
  return editor.view;
}
function type(text: string) {
  const view = editor.view;
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    view.dispatch({ changes: { from, to, insert: character },
      selection: { anchor: from + character.length }, userEvent: 'input.type' });
  }
}
afterEach(() => { editor?.destroy(); document.body.replaceChildren(); });

describe('bold typing', () => {
  it('keeps the whole phrase bold after every typed letter and space', () => {
    const view = setup();
    toggleBold(view);
    let typed = '';
    for (const character of 'Hello my name is ') {
      type(character);
      typed += character;
      expect(view.contentDOM.querySelector('.cm-md-bold')?.textContent, JSON.stringify(typed)).toBe(typed);
      expect(view.state.doc.toString()).toBe(`**${typed}**`);
    }
  });

  it('keeps bold while adding consecutive spaces to an existing span', () => {
    const view = setup('Before **hello** after');
    view.dispatch({ selection: { anchor: 14 } });
    type('  ');
    expect(view.contentDOM.querySelector('.cm-md-bold')?.textContent).toBe('hello  ');
    type('world');
    expect(view.contentDOM.querySelector('.cm-md-bold')?.textContent).toBe('hello  world');
  });

  it('drops a temporary preview on leaving the span and does not change saved Markdown', () => {
    const view = setup('Before **hello** after');
    view.dispatch({ selection: { anchor: 14 } });
    type(' ');
    view.dispatch({ selection: { anchor: 0 } });
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
    expect(view.state.doc.toString()).toBe('Before **hello ** after');
    view.dispatch({ selection: { anchor: 15 } });
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
  });

  it('does not reinterpret malformed Markdown loaded from disk', () => {
    const view = setup('**hello **');
    view.dispatch({ selection: { anchor: 8 } });
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
  });

  it('ends the editing preview when the file is updated externally', () => {
    const view = setup('**hello**');
    view.dispatch({ selection: { anchor: 7 } });
    type(' ');
    expect(view.contentDOM.querySelector('.cm-md-bold')?.textContent).toBe('hello ');
    editor.updateContent('**hello ** changed elsewhere');
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
  });

  it('preserves underscore bold without mistaking inline code for bold', () => {
    const view = setup('__hello__');
    view.dispatch({ selection: { anchor: 7 } });
    type(' ');
    expect(view.contentDOM.querySelector('.cm-md-bold')?.textContent).toBe('hello ');
    editor.updateContent('`**hello**`');
    view.dispatch({ selection: { anchor: 8 } });
    type(' ');
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
  });

  it('does not retain bold after removing a delimiter or inserting a newline', () => {
    const view = setup('**hello**');
    view.dispatch({ selection: { anchor: 7 } });
    type(' ');
    view.dispatch({ changes: { from: 0, to: 1 }, selection: { anchor: 7 }, userEvent: 'delete.backward' });
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
    editor.updateContent('**hello**');
    view.dispatch({ selection: { anchor: 7 } });
    type(' \n');
    expect(view.contentDOM.querySelector('.cm-md-bold')).toBeNull();
  });
});
