import { afterEach, describe, expect, it } from 'vitest';
import { ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { createEditor, type EditorHandle } from '../../src/webview/core';

// jsdom has no layout, so the scroller's position is a plain value here, and a
// plugin stands in for WebKit moving it while CodeMirror redraws (the real
// case is in test/visual/select-scroll-jump-webkit.py).
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
let editor: EditorHandle;
let browserMovesTo: number | null = null;
const browserScroll = ViewPlugin.fromClass(class {
  update(update: ViewUpdate) {
    if (browserMovesTo !== null) update.view.scrollDOM.scrollTop = browserMovesTo;
  }
});
function setup() {
  const parent = document.createElement('div');
  document.body.append(parent);
  editor = createEditor({
    parent, content: 'one two\n\nthree two four\n', onEdit() {}, onOpenLink() {}, extensions: [browserScroll],
  });
  let top = 0;
  Object.defineProperty(editor.view.scrollDOM, 'scrollTop', { get: () => top, set: (value: number) => { top = value; } });
  return editor.view;
}
afterEach(() => { browserMovesTo = null; editor?.destroy(); document.body.replaceChildren(); });

describe('holding the scroller during updates', () => {
  it('puts back a movement made while a selection update redraws', () => {
    const view = setup();
    view.scrollDOM.scrollTop = 400;
    browserMovesTo = 50;
    view.dispatch({ selection: { anchor: 4, head: 7 }, userEvent: 'select.pointer' });
    expect(view.scrollDOM.scrollTop).toBe(400);
  });

  it('puts back a movement made while an edit redraws', () => {
    const view = setup();
    view.scrollDOM.scrollTop = 300;
    browserMovesTo = 0;
    view.dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
    expect(view.scrollDOM.scrollTop).toBe(300);
  });

  it('does not highlight other occurrences of the selection (they redrew the document on every drag step)', () => {
    const view = setup();
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    expect(view.contentDOM.querySelector('.cm-selectionMatch')).toBeNull();
  });

  it('leaves scrolling outside updates alone, including CodeMirror’s own measure-phase scrolling', () => {
    const view = setup();
    view.scrollDOM.scrollTop = 250;
    view.dispatch({ selection: { anchor: 2 } });
    expect(view.scrollDOM.scrollTop).toBe(250);
    view.requestMeasure({ read: () => null, write: () => { view.scrollDOM.scrollTop = 120; } });
    view.measure();
    expect(view.scrollDOM.scrollTop).toBe(120);
  });
});
