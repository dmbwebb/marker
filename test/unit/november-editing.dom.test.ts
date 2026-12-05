import { afterEach, describe, expect, it } from 'vitest';
import { insertNewlineAndIndent, undo, redo } from '@codemirror/commands';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { commentsField } from '../../src/webview/comments/state';
import { getRail } from '../../src/webview/rail-api';
import { toggleBold } from '../../src/webview/commands';
import { syntaxTree } from '@codemirror/language';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
const BLOCK = '\n\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan: Check this.\n-->\n';
let editor: EditorHandle;
function setup(doc: string, rail = false) {
  const parent = document.createElement('div'); document.body.append(parent);
  editor = createEditor({ parent, content: doc, comments: { author: 'Duncan' },
    rail: rail ? { peek: false } : false, onEdit() {}, onOpenLink() {} });
  return editor.view;
}
afterEach(() => { editor?.destroy(); document.body.replaceChildren(); });
function key(key: string, shiftKey = false) {
  const e = new KeyboardEvent('keydown', { key, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: true, shiftKey, bubbles: true, cancelable: true });
  editor.view.contentDOM.dispatchEvent(e); return e;
}
function clipboard(type: string, data = new Map<string, string>()) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: {
    getData: (type: string) => data.get(type) ?? '',
    setData: (type: string, text: string) => data.set(type, text),
    clearData: () => data.clear(), files: [],
  } });
  editor.view.contentDOM.dispatchEvent(event);
  return data;
}

describe('November editing regressions', () => {
  it('can insert and revisit a new final line before the hidden comments block', () => {
    const body = 'Some <!--c1-->words<!--/c1-->.';
    const v = setup(body + BLOCK);
    v.dispatch({ selection: { anchor: body.length } });
    insertNewlineAndIndent(v);
    expect(v.state.selection.main.head).toBe(body.length + 1);
    expect(v.state.field(commentsField).parsed.block!.hideFrom).toBe(body.length + 1);
    editor.updateContent(v.state.doc.toString());
    expect(v.state.field(commentsField).parsed.block!.hideFrom).toBe(body.length + 1);
  });

  it('keeps bold parsing when a comment begins at the start of a paragraph', () => {
    const v = setup('<!--c1-->Some **bold words** here.<!--/c1-->' + BLOCK);
    expect(syntaxTree(v.state).toString()).toContain('StrongEmphasis');
    expect(v.contentDOM.querySelector('.cm-md-bold')).not.toBeNull();
  });

  it('keeps multiline bold and ordinary HTML blocks distinct from Marker anchors', () => {
    const v = setup('<!--c1-->Some **bold\nwords** here.<!--/c1-->' + BLOCK);
    expect(syntaxTree(v.state).toString()).toContain('StrongEmphasis');
    editor.updateContent('<!-- ordinary --> **not markdown**\n\n<div>\n**not markdown**\n</div>');
    expect(syntaxTree(v.state).toString()).not.toContain('StrongEmphasis');
  });

  it('does not render an empty bold insertion as a horizontal rule', () => {
    const v = setup(''); toggleBold(v);
    expect(v.state.doc.toString()).toBe('****');
    expect(v.contentDOM.querySelector('.cm-md-hr')).toBeNull();
  });

  it('keeps an ordered marker in the same slot before and after typing its text', () => {
    const v = setup('1. ');
    v.dispatch({ selection: { anchor: 3 } });
    const before = v.contentDOM.querySelector('.cm-md-list-line')!.getAttribute('style');
    v.dispatch({ changes: { from: 3, insert: 'x' }, selection: { anchor: 4 }, userEvent: 'input.type' });
    expect(v.contentDOM.querySelector('.cm-md-list-line')!.getAttribute('style')).toBe(before);
  });

  it('CmdShiftC toggles comment cards without editing the document', () => {
    const v = setup('Some <!--c1-->words<!--/c1-->.' + BLOCK);
    key('C', true); expect(v.state.field(commentsField).cardsHidden).toBe(true);
    key('C', true); expect(v.state.field(commentsField).cardsHidden).toBe(false);
  });

  it('Cmd/ closes and restores the last sidebar without numbering the text', () => {
    const doc = '# Title\n\n## Next\n\nText';
    const v = setup(doc, true); const rail = getRail(v)!;
    rail.openPanel('comments'); key('/'); expect(rail.panelOpen()).toBeNull();
    key('/'); expect(rail.panelOpen()).toBe('comments'); expect(v.state.doc.toString()).toBe(doc);
    rail.closePanel(); key('/'); expect(rail.panelOpen()).toBe('comments');
  });

  it('freezes reveal during a mouse selection, then reveals the final range on release', () => {
    const v = setup('Start\n\nSome **bold** text.');
    v.dispatch({ selection: { anchor: 0 } });
    v.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    v.dispatch({ selection: { anchor: 0, head: 18 }, userEvent: 'select.pointer' });
    expect(v.contentDOM.textContent).not.toContain('**');
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
    expect(v.contentDOM.textContent).toContain('**');
  });

  it('copies clean text externally and carries complete threads into another document with undo', () => {
    const body = 'Some <!--c1-->words<!--/c1-->.';
    const v = setup(body + BLOCK);
    v.dispatch({ selection: { anchor: body.indexOf('words'), head: body.indexOf('words') + 5 } });
    const data = clipboard('copy');
    expect(data.get('text/plain')).toBe('words');
    expect(data.has('application/x-marker-comments+json')).toBe(true);
    editor.destroy(); setup(''); clipboard('paste', data);
    const pasted = editor.view.state.doc.toString();
    expect(pasted).toBe('<!--c1-->words<!--/c1-->' + BLOCK.trimEnd() + '\n');
    expect(editor.view.state.field(commentsField).parsed.block?.threads).toHaveLength(1);
    undo(editor.view); expect(editor.view.state.doc.toString()).toBe('');
    redo(editor.view); expect(editor.view.state.doc.toString()).toBe(pasted);
    clipboard('paste', data);
    expect(editor.view.state.field(commentsField).parsed.block?.threads.map(t => t.id)).toEqual(['c1', 'c2']);
  });

  it('moves complete commented text with cut/paste and restores the original on undo', () => {
    const body = 'Some <!--c1-->words<!--/c1-->.';
    const doc = body + BLOCK; const v = setup(doc);
    v.dispatch({ selection: { anchor: body.indexOf('words'), head: body.indexOf('words') + 5 } });
    const data = clipboard('cut');
    expect(v.state.doc.toString()).toBe('Some .');
    expect(v.state.field(commentsField).parsed.block).toBeNull();
    undo(v); expect(v.state.doc.toString()).toBe(doc);
    redo(v); expect(v.state.doc.toString()).toBe('Some .');
    v.dispatch({ selection: { anchor: 0 } }); clipboard('paste', data);
    expect(v.state.doc.toString()).toContain('<!--c1-->words<!--/c1-->Some .');
    expect(v.state.field(commentsField).parsed.block?.threads).toHaveLength(1);
  });

  it('merges a commented list item pasted onto an empty bullet, thread and all', () => {
    const body = '- <!--c1-->words<!--/c1-->';
    const v = setup(body + BLOCK);
    v.dispatch({ selection: { anchor: 0, head: body.length } });
    const data = clipboard('copy');
    expect(data.get('text/plain')).toBe('- words');
    editor.destroy(); const w = setup('- x\n- ');
    w.dispatch({ selection: { anchor: w.state.doc.length } });
    clipboard('paste', data);
    expect(w.state.doc.toString()).toBe('- x\n- <!--c1-->words<!--/c1-->' + BLOCK.trimEnd() + '\n');
    expect(w.state.field(commentsField).parsed.block?.threads).toHaveLength(1);
    undo(w); expect(w.state.doc.toString()).toBe('- x\n- ');
  });

  it('does not copy a thread when only part of its text is selected', () => {
    const v = setup('Some <!--c1-->words<!--/c1-->.' + BLOCK);
    v.dispatch({ selection: { anchor: 15, head: 17 } });
    const data = clipboard('copy');
    expect(data.has('application/x-marker-comments+json')).toBe(false);
  });

  it('pastes plain text over commented text without losing the replacement or thread', () => {
    const body = 'Some <!--c1-->words<!--/c1-->.';
    const v = setup(body + BLOCK);
    v.dispatch({ selection: { anchor: 0, head: body.length } });
    clipboard('paste', new Map([['text/plain', 'Replacement']]));
    expect(v.state.doc.toString()).toContain('Replacement');
    expect(v.state.field(commentsField).parsed.block?.threads).toHaveLength(1);
    expect(v.state.field(commentsField).parsed.markers).toHaveLength(2);
  });

  it('cutting one whole thread and part of another preserves the other thread and undo', () => {
    const doc = '<!--c1-->one<!--/c1--> and <!--c2-->two words<!--/c2-->\n\n<!-- Comments (Marker)\nc1 on "one"\n  Duncan: First.\nc2 on "two words"\n  Duncan: Second.\n-->\n';
    const v = setup(doc);
    v.dispatch({ selection: { anchor: doc.indexOf('one'), head: doc.indexOf('two') + 3 } });
    const data = clipboard('cut');
    expect(v.state.field(commentsField).parsed.block?.threads.map(t => t.id)).toEqual(['c2']);
    expect(v.state.doc.toString()).toContain('<!--c2--> words<!--/c2-->');
    expect(data.get('text/plain')).toBe('one and two');
    undo(v); expect(v.state.doc.toString()).toBe(doc);
  });
});
