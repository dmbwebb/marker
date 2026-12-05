import { afterEach, describe, expect, it } from 'vitest';
import { createEditor, type EditorHandle } from '../../../src/webview/core';
import { undo } from '@codemirror/commands';
import { displayTime } from '../../../src/webview/comments/ui';
import { replyTo, startComment, submitDraft } from '../../../src/webview/comments/state';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

const DOC = [
  'The <!--c1-->rate<!--/c1--> held. More text.',
  '',
  '<!-- Comments (Marker)',
  'c1 on "rate"',
  '  Duncan 2026-10-31 14:02: Weighted?',
  '  Claude 2026-10-31 14:05: No.',
  'c2 on "gone" (resolved)',
  '  Duncan 2026-10-30 09:00: Old.',
  '-->',
  '',
].join('\n');

let editor: EditorHandle | null = null;
const edits: string[] = [];

function setup(doc = DOC, comments: false | { author: string } = { author: 'Duncan' }): EditorHandle {
  const parent = document.createElement('div');
  document.body.append(parent);
  edits.length = 0;
  editor = createEditor({ parent, content: doc, onEdit: c => edits.push(c), onOpenLink: () => {}, comments });
  editor.view.measure();
  return editor;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
});

const q = <T extends Element>(sel: string) => editor!.view.dom.querySelector<T>(sel);
const qa = (sel: string) => editor!.view.dom.querySelectorAll(sel);

describe('comments UI', () => {
  it('lets a written comment be selected without cancelling the press or stealing its selection', () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    const text = q<HTMLElement>('.cm-md-comment-text')!;
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    text.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(text);
    selection.removeAllRanges();
    selection.addRange(range);
    text.click();
    expect(selection.toString()).toBe('Weighted?');
    expect(editor!.view.state.doc.toString()).toBe(DOC);
  });

  it('stays out of documents when comments are off', () => {
    setup(DOC, false);
    expect(qa('.cm-md-comments-host').length).toBe(0);
    expect(editor!.view.contentDOM.textContent).toContain('<!--c1-->');
  });

  it('hides markers and the block, and counts open threads', () => {
    setup();
    const text = editor!.view.contentDOM.textContent!;
    expect(text).not.toContain('<!--');
    expect(text).not.toContain('Comments (Marker)');
    expect(q('.cm-md-comment')?.textContent).toBe('rate');
    expect(q('.cm-md-comments-pill')!.textContent).toBe('1');
  });

  it('narrow editors show a mark that opens the thread, and replies are written to the file', () => {
    setup();
    const mark = q<HTMLButtonElement>('.cm-md-comment-mark');
    expect(mark).not.toBeNull();
    mark!.click();
    editor!.view.measure();
    const card = q<HTMLElement>('.cm-md-comment-card-on');
    expect(card?.dataset.id).toBe('c1');
    expect(card!.textContent).toContain('No.');
    const ta = card!.querySelector<HTMLTextAreaElement>('textarea[data-role="reply"]')!;
    ta.value = 'Then report both.';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    card!.querySelector<HTMLButtonElement>('[data-act="reply"]')!.click();
    const doc = editor!.view.state.doc.toString();
    expect(doc).toMatch(/ {2}Claude 2026-10-31 14:05: No\.\n {2}Duncan \d{4}-\d{2}-\d{2} \d{2}:\d{2}: Then report both\.\nc2 on/);
    expect(edits.at(-1)).toBe(doc);
  });

  it('Edit on a reply written in the same minute as the comment above edits that reply', () => {
    setup(DOC.replace('  Claude 2026-10-31 14:05: No.', '  Duncan 2026-10-31 14:02: Also unweighted?'));
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    qa('.cm-md-comment-card-on [data-act="more"]')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...qa('.cm-md-comments-menu button')].find(b => b.textContent === 'Edit')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const ta = q<HTMLTextAreaElement>('textarea[data-role="edit"]')!;
    expect(ta.value).toBe('Also unweighted?');
    ta.value = 'Also weighted?';
    q<HTMLButtonElement>('[data-act="edit-save"]')!.click();
    expect(editor!.view.state.doc.toString()).toContain('  Duncan 2026-10-31 14:02: Weighted?\n  Duncan 2026-10-31 14:02: Also weighted?\n');
  });

  it('sending or cancelling a reply empties the reply box', () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    const type = (text: string) => {
      const ta = q<HTMLTextAreaElement>('.cm-md-comment-card-on textarea[data-role="reply"]')!;
      ta.focus();
      ta.value = text;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const box = () => q<HTMLTextAreaElement>('.cm-md-comment-card-on textarea[data-role="reply"]')!;
    type('Sent');
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="reply"]')!.click();
    expect(editor!.view.state.doc.toString()).toContain(': Sent\n');
    expect(box().value).toBe('');
    expect(q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="reply"]')!.disabled).toBe(true);
    type('Never mind');
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="reply-cancel"]')!.click();
    expect(box().value).toBe('');
  });

  it('an open comment menu stops taking keys once the editor is destroyed', async () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="more"]')!.click();
    expect(q('.cm-md-comments-menu')).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    editor!.destroy();
    editor = null;
    for (const key of ['ArrowDown', 'Escape']) {
      const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.body.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(false);
    }
  });

  it('a menu closed at once never starts listening to the page', async () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="more"]')!.click();
    [...qa('.cm-md-comments-menu button')].find(b => b.textContent === 'Copy text')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(q('.cm-md-comments-menu')).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    const press = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    document.body.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });

  it('resolving offers Undo, which restores the thread exactly', () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="resolve"]')!.click();
    expect(editor!.view.state.doc.toString()).toContain('c1 on "rate" (resolved)');
    expect(q('.cm-md-comments-toast-shown')).not.toBeNull();
    q<HTMLButtonElement>('.cm-md-comments-toast button')!.click();
    expect(editor!.view.state.doc.toString()).toBe(DOC);
  });

  it('Backspace just after a hidden marker deletes the visible character before it', () => {
    setup();
    const view = editor!.view;
    const after = DOC.indexOf('<!--c1-->') + '<!--c1-->'.length;
    view.dispatch({ selection: { anchor: after } });
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }));
    expect(view.state.doc.toString().startsWith('The<!--c1-->rate')).toBe(true);
  });

  it('an agent reply from disk is not a change mark and marks its thread new', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    editor = createEditor({ parent, content: DOC, onEdit: () => {}, onOpenLink: () => {}, comments: { author: 'Duncan' }, changeMarks: true });
    const next = DOC.replace('No.\n', 'No.\n  Claude 2026-10-31 15:00: Added both.\n');
    expect(editor.updateContent(next, undefined, { mark: true })).toBe(0);
    expect(editor.changeMarkCount()).toBe(0);
    editor.view.measure();
    expect(q('.cm-md-comment-mark-new')).not.toBeNull();
  });

  it('Cmd+Z never undoes a comment, so an agent reply cannot spill into the text', () => {
    setup('The rate held above 91% across all of them.\n');
    const view = editor!.view;
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    expect(startComment(view)).toBe(true);
    expect(submitDraft(view, 'Weighted?')).not.toBeNull();
    const withReply = view.state.doc.toString().replace('Weighted?\n', 'Weighted?\n  Claude 2026-10-31 14:05: Unweighted.\n');
    editor!.updateContent(withReply);
    undo(view);
    expect(view.state.doc.toString()).toBe(withReply);
  });

  it('Undo of a deleted reply puts it back before a reply written since', () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    qa('.cm-md-comment-card-on [data-act="more"]')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    [...qa('.cm-md-comments-menu button')].find(b => b.textContent === 'Delete reply')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(editor!.view.state.doc.toString()).not.toContain('No.');
    expect(replyTo(editor!.view, 'c1', 'Later.')).not.toBeNull();
    q<HTMLButtonElement>('.cm-md-comments-toast button')!.click();
    expect(editor!.view.state.doc.toString()).toMatch(/Weighted\?\n {2}Claude 2026-10-31 14:05: No\.\n {2}Duncan [\d-]+ [\d:]+: Later\.\nc2 on/);
  });

  it('the toast Undo still restores a resolve after Cmd+Z', () => {
    setup();
    const view = editor!.view;
    view.dispatch({ changes: { from: DOC.indexOf('held'), insert: 'X' }, userEvent: 'input.type' });
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    view.measure();
    q<HTMLButtonElement>('.cm-md-comment-card-on [data-act="resolve"]')!.click();
    undo(view);
    q<HTMLButtonElement>('.cm-md-comments-toast button')!.click();
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it('an agent write while Duncan types a reply keeps his words and caret', () => {
    setup();
    q<HTMLButtonElement>('.cm-md-comment-mark')!.click();
    editor!.view.measure();
    let ta = q<HTMLTextAreaElement>('.cm-md-comment-card-on textarea[data-role="reply"]')!;
    ta.focus();
    ta.value = 'I think we should';
    ta.setSelectionRange(17, 17);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    editor!.updateContent(DOC.replace('No.\n', 'No.\n  Claude 2026-10-31 15:00: Both now.\n'));
    ta = q<HTMLTextAreaElement>('.cm-md-comment-card-on textarea[data-role="reply"]')!;
    expect(ta.value).toBe('I think we should');
    expect(ta.selectionStart).toBe(17);
    expect(document.activeElement).toBe(ta);
    expect(q('.cm-md-comment-card-on')!.textContent).toContain('Both now.');
  });

  it('a reply keeps the change marks an agent edit left', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    editor = createEditor({ parent, content: DOC, onEdit: () => {}, onOpenLink: () => {}, comments: { author: 'Duncan' }, changeMarks: true });
    expect(editor.updateContent(DOC.replace('More text.', 'More text, edited.'), undefined, { mark: true })).toBe(1);
    expect(replyTo(editor.view, 'c1', 'Thanks')).not.toBeNull();
    expect(editor.changeMarkCount()).toBe(1);
  });

  it('Backspace at the start of a commented list item removes its bullet', () => {
    setup('- <!--c1-->item<!--/c1--> one\n\n<!-- Comments (Marker)\nc1 on "item"\n  D: x\n-->\n');
    const view = editor!.view;
    view.dispatch({ selection: { anchor: '- <!--c1-->'.length } });
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }));
    expect(view.state.doc.toString().startsWith('<!--c1-->item<!--/c1--> one\n')).toBe(true);
  });

  describe('a comment ending on a line of its own', () => {
    const BLOCK = '\n\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan 2026-10-31 14:02: Hm.\n-->\n';
    const press = (key: string, keyCode: number) =>
      editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true }));
    const body = () => editor!.view.state.doc.toString().replace(BLOCK, '');

    it('Backspace at the next paragraph joins it to the commented one', () => {
      setup('Some <!--c1-->words here.\n<!--/c1-->\nNext para.' + BLOCK);
      editor!.view.dispatch({ selection: { anchor: editor!.view.state.doc.toString().indexOf('Next') } });
      press('Backspace', 8);
      expect(body()).toBe('Some <!--c1-->words here.<!--/c1-->Next para.');
      expect(editor!.view.state.selection.main.head).toBe(body().indexOf('Next'));
    });

    it('Backspace removes a blank line first, then joins', () => {
      setup('Some <!--c1-->words here.\n<!--/c1-->\n\nNext para.' + BLOCK);
      editor!.view.dispatch({ selection: { anchor: editor!.view.state.doc.toString().indexOf('Next') } });
      press('Backspace', 8);
      expect(body()).toBe('Some <!--c1-->words here.\n<!--/c1-->\nNext para.');
      press('Backspace', 8);
      expect(body()).toBe('Some <!--c1-->words here.<!--/c1-->Next para.');
    });

    it('Backspace below a blank line holding the comment removes that line', () => {
      setup('First para.<!--c1-->\n\n<!--/c1-->\nNext para.' + BLOCK);
      editor!.view.dispatch({ selection: { anchor: editor!.view.state.doc.toString().indexOf('Next') } });
      press('Backspace', 8);
      expect(body()).toBe('First para.<!--c1-->\n<!--/c1-->Next para.');
    });

    it('Delete at the end of the commented paragraph joins the next one', () => {
      setup('Some <!--c1-->words here.\n<!--/c1-->\nNext para.' + BLOCK);
      editor!.view.dispatch({ selection: { anchor: editor!.view.state.doc.toString().indexOf('here.') + 'here.'.length } });
      press('Delete', 46);
      expect(body()).toBe('Some <!--c1-->words here.<!--/c1-->Next para.');
    });

    it('Enter at the end of a commented sentence starts the new line after its marker', () => {
      setup('Some words here.\n\nNext para.\n');
      editor!.view.dispatch({ selection: { anchor: 'Some words here.'.length } });
      press('Enter', 13);
      editor!.view.dispatch(editor!.view.state.replaceSelection('Typed'));
      const plain = editor!.view.state.doc.toString();
      editor!.destroy();
      setup('Some <!--c1-->words here.<!--/c1-->\n\nNext para.' + BLOCK);
      const doc = editor!.view.state.doc.toString();
      editor!.view.dispatch({ selection: { anchor: doc.indexOf('<!--/c1-->') } });
      press('Enter', 13);
      editor!.view.dispatch(editor!.view.state.replaceSelection('Typed'));
      expect(body() + '\n').toBe(plain.replace('words here.', '<!--c1-->words here.<!--/c1-->'));
    });

    it('a click that selects only a hidden marker leaves a caret, so Enter still works', () => {
      setup('Some <!--c1-->words here.<!--/c1-->\n\nNext para.' + BLOCK);
      const close = editor!.view.state.doc.toString().indexOf('<!--/c1-->');
      editor!.view.dispatch({ selection: { anchor: close + '<!--/c1-->'.length, head: close }, userEvent: 'select.pointer' });
      expect(editor!.view.state.selection.main.empty).toBe(true);
      press('Enter', 13);
      editor!.view.dispatch(editor!.view.state.replaceSelection('Typed'));
      expect(body()).toBe('Some <!--c1-->words here.<!--/c1-->\nTyped\n\nNext para.');
    });

    it('Shift+Left across a hidden marker still extends the selection', () => {
      setup('Some <!--c1-->words here.<!--/c1-->\n\nNext para.' + BLOCK);
      const end = editor!.view.state.doc.toString().indexOf('\n');
      editor!.view.dispatch({ selection: { anchor: end } });
      editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', keyCode: 37, shiftKey: true, bubbles: true, cancelable: true }));
      const sel = editor!.view.state.selection.main;
      expect([sel.anchor, editor!.view.state.sliceDoc(sel.from, sel.to)]).toEqual([end, '.<!--/c1-->']);
    });

    it('Backspace joins across a marker line in text after a comment block too', () => {
      const doc = 'Body.\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan 2026-10-31 14:02: Hm.\n-->\nSome <!--c1-->words here.\n<!--/c1-->\nNext para.\n';
      setup(doc);
      editor!.view.dispatch({ selection: { anchor: doc.indexOf('Next') } });
      press('Backspace', 8);
      expect(editor!.view.state.doc.toString()).toBe(doc.replace('here.\n<!--/c1-->\nNext', 'here.<!--/c1-->Next'));
    });

    it('the caret steps over a comment block with text after it, so typing lands outside it', () => {
      const doc = 'Body.\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan 2026-10-31 14:02: Hm.\n-->\nAppended <!--c1-->words<!--/c1-->.\n';
      setup(doc);
      const view = editor!.view;
      view.dispatch({ selection: { anchor: 'Body.'.length } });
      press('ArrowRight', 39);
      expect(view.state.selection.main.head).toBe(doc.indexOf('Appended'));
      press('ArrowLeft', 37);
      expect(view.state.selection.main.head).toBe('Body.'.length);
    });

    it('leaves a commented code block whole', () => {
      const doc = '<!--c1-->\n```\nwords\n```\n<!--/c1-->\nNext para.' + BLOCK;
      setup(doc);
      editor!.view.dispatch({ selection: { anchor: doc.indexOf('Next') } });
      press('Backspace', 8);
      expect(editor!.view.state.doc.toString()).toBe(doc);
    });
  });

  it('Escape in the document never throws away a composer with words in it', () => {
    setup('Some words here.\n');
    const view = editor!.view;
    view.dispatch({ selection: { anchor: 5, head: 10 } });
    startComment(view);
    view.measure();
    const ta = q<HTMLTextAreaElement>('.cm-md-comment-card-draft textarea')!;
    ta.value = 'Keep me';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    view.focus();
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
    expect(q('.cm-md-comment-card-draft')).not.toBeNull();
    expect(q<HTMLTextAreaElement>('.cm-md-comment-card-draft textarea')!.value).toBe('Keep me');
  });

  it('copying commented text leaves the markers behind', () => {
    setup();
    const filters = editor!.view.state.facet((editor!.view.constructor as typeof import('@codemirror/view').EditorView).clipboardOutputFilter);
    const out = filters.reduce((text, f) => f(text, editor!.view.state), 'The <!--c1-->rate<!--/c1--> held.');
    expect(out).toBe('The rate held.');
  });
});

describe('displayTime', () => {
  const now = new Date(2026, 9, 31, 16, 0);
  it('reads like Docs: time today, Yesterday, then dates', () => {
    expect(displayTime('2026-10-31 14:02', now)).toBe('14:02');
    expect(displayTime('2026-10-30 09:00', now)).toBe('Yesterday');
    expect(displayTime('2026-10-02 09:00', now)).toBe('2 Oct');
    expect(displayTime('2025-12-24 09:00', now)).toBe('24 Dec 2025');
    expect(displayTime('', now)).toBe('');
  });
});
