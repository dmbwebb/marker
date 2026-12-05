import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorHandle } from '../../src/webview/core';

// jsdom lacks Range.getClientRects, which drawSelection's measure phase calls.
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

const DOC = '# Notes\n\nOne **two** three four five.\n\nSix [seven](https://x.org) eight.';
const editors: EditorHandle[] = [];

// Node's own (file-less) web storage global hides jsdom's, so supply one.
const store = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  clear: () => store.clear(),
};
vi.stubGlobal('localStorage', localStorage);

function create(
  options: { content?: string; wordCount?: boolean; onWordCountChange?: (visible: boolean) => void } = {}
) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const editor = createEditor({
    parent,
    content: options.content ?? DOC,
    onEdit: () => {},
    onOpenLink: () => {},
    contents: false,
    wordCount: options.wordCount,
    onWordCountChange: options.onWordCountChange,
  });
  editors.push(editor);
  return editor;
}

function pill(editor: EditorHandle) {
  return editor.view.dom.querySelector<HTMLElement>('.cm-md-wordcount');
}

function shown(editor: EditorHandle) {
  return pill(editor)!.classList.contains('cm-md-wordcount-shown');
}

function shortcut(target: EventTarget) {
  const event = new KeyboardEvent('keydown', {
    key: '„', code: 'KeyW', altKey: true, shiftKey: true, bubbles: true, cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function escape(editor: EditorHandle) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true });
  editor.view.contentDOM.dispatchEvent(event);
  return event;
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const parent = editor.view.dom.parentElement;
    editor.destroy();
    parent?.remove();
  }
  store.clear();
  vi.useRealTimers();
});

describe('word count pill', () => {
  it('starts hidden and toggles with Option+Shift+W, without typing a character', () => {
    const editor = create();
    expect(shown(editor)).toBe(false);
    expect(pill(editor)!.getAttribute('aria-hidden')).toBe('true');

    const event = shortcut(editor.view.contentDOM);
    expect(event.defaultPrevented).toBe(true);
    expect(shown(editor)).toBe(true);
    expect(pill(editor)!.querySelector('.cm-md-wordcount-count')!.textContent).toBe('9');
    expect(pill(editor)!.querySelector('.cm-md-wordcount-unit')!.textContent).toBe('words');
    expect(pill(editor)!.querySelector('.cm-md-wordcount-time')!.textContent).toBe('1 min read');
    expect(pill(editor)!.getAttribute('aria-label')).toBe('9 words');
    expect(localStorage.getItem('marker.wordCount')).toBe('on');

    shortcut(editor.view.contentDOM);
    expect(shown(editor)).toBe(false);
    expect(localStorage.getItem('marker.wordCount')).toBe('off');
  });

  it('remembers being shown for the next document', () => {
    localStorage.setItem('marker.wordCount', 'on');
    const editor = create();
    expect(shown(editor)).toBe(true);
    expect(pill(editor)!.getAttribute('aria-label')).toBe('9 words');
  });

  it('shows the selected words out of the total, with the share as a ring', () => {
    localStorage.setItem('marker.wordCount', 'on');
    vi.useFakeTimers();
    const editor = create();
    const from = DOC.indexOf('One');
    editor.view.dispatch({ selection: { anchor: from, head: from + 'One **two** three'.length } });
    vi.runAllTimers();

    const el = pill(editor)!;
    expect(el.classList.contains('cm-md-wordcount-selection')).toBe(true);
    expect(el.querySelector('.cm-md-wordcount-count')!.textContent).toBe('3');
    expect(el.querySelector('.cm-md-wordcount-total')!.textContent).toBe('of 9');
    expect(el.querySelector('.cm-md-wordcount-time')!.textContent).toBe('');
    expect(el.getAttribute('aria-label')).toBe('3 of 9 words selected');
    expect(el.querySelector('.cm-md-wordcount-ring-fill')!.getAttribute('stroke-dasharray')).toBe(`${(3 / 9) * 100} 100`);

    editor.view.dispatch({ selection: { anchor: from } });
    vi.runAllTimers();
    expect(el.classList.contains('cm-md-wordcount-selection')).toBe(false);
    expect(el.querySelector('.cm-md-wordcount-count')!.textContent).toBe('9');
  });

  it('recounts while typing, throttled', () => {
    localStorage.setItem('marker.wordCount', 'on');
    vi.useFakeTimers();
    const editor = create();
    const end = editor.view.state.doc.length;
    editor.view.dispatch({ changes: { from: end, insert: ' Nine ten' } });
    expect(pill(editor)!.querySelector('.cm-md-wordcount-count')!.textContent).toBe('9');
    vi.advanceTimersByTime(200);
    expect(pill(editor)!.querySelector('.cm-md-wordcount-count')!.textContent).toBe('11');
  });

  it('hides on Escape only when nothing else wanted Escape', () => {
    const editor = create();
    expect(escape(editor).defaultPrevented).toBe(false);

    shortcut(editor.view.contentDOM);
    expect(escape(editor).defaultPrevented).toBe(true);
    expect(shown(editor)).toBe(false);
    expect(localStorage.getItem('marker.wordCount')).toBe('off');
  });

  it('follows a change made in another tab', () => {
    const editor = create();
    window.dispatchEvent(new StorageEvent('storage', { key: 'marker.wordCount', newValue: 'on' }));
    expect(shown(editor)).toBe(true);
    window.dispatchEvent(new StorageEvent('storage', { key: 'marker.wordCount', newValue: 'off' }));
    expect(shown(editor)).toBe(false);

    localStorage.setItem('marker.wordCount', 'on');
    window.dispatchEvent(new Event('focus'));
    expect(shown(editor)).toBe(true);
  });

  it('toggles from a host command and reports every change, including another tab\'s', () => {
    const heard: boolean[] = [];
    const editor = create({ onWordCountChange: visible => heard.push(visible) });
    expect(heard).toEqual([]);

    editor.toggleWordCount();
    expect(shown(editor)).toBe(true);
    shortcut(editor.view.contentDOM);
    window.dispatchEvent(new StorageEvent('storage', { key: 'marker.wordCount', newValue: 'on' }));
    expect(heard).toEqual([true, false, true]);
    expect(localStorage.getItem('marker.wordCount')).toBe('off');
  });

  it('reports a remembered pill as shown when the document opens', () => {
    localStorage.setItem('marker.wordCount', 'on');
    const heard: boolean[] = [];
    create({ onWordCountChange: visible => heard.push(visible) });
    expect(heard).toEqual([true]);
  });

  it('still answers the shortcut when nothing has focus', () => {
    const editor = create();
    shortcut(document.body);
    expect(shown(editor)).toBe(true);
  });

  it('says "word" for a one-word document and hides reading time when empty', () => {
    localStorage.setItem('marker.wordCount', 'on');
    const one = create({ content: 'Hello' });
    expect(pill(one)!.querySelector('.cm-md-wordcount-unit')!.textContent).toBe('word');
    const empty = create({ content: '' });
    expect(pill(empty)!.getAttribute('aria-label')).toBe('0 words');
    expect(pill(empty)!.querySelector('.cm-md-wordcount-time')!.textContent).toBe('');
  });

  it('is absent when a host turns it off, and the shortcut passes through', () => {
    const editor = create({ wordCount: false });
    expect(pill(editor)).toBeNull();
    expect(shortcut(editor.view.contentDOM).defaultPrevented).toBe(false);
  });

  it('removes itself and its listeners with the editor', () => {
    const editor = create();
    const dom = editor.view.dom;
    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    expect(dom.querySelector('.cm-md-wordcount')).toBeNull();
    expect(() => window.dispatchEvent(new StorageEvent('storage', { key: 'marker.wordCount', newValue: 'on' }))).not.toThrow();
    dom.parentElement?.remove();
  });
});
