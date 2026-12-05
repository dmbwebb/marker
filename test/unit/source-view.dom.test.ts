import { afterEach, describe, expect, it, vi } from 'vitest';
import { undo } from '@codemirror/commands';
import { createEditor, type EditorConfig, type EditorHandle } from '../../src/webview/core';
import { getRail, railItems } from '../../src/webview/rail-api';
import { isSourceView, setSourceView, sourceOverride } from '../../src/webview/source-view';
import { commentsField, openThread } from '../../src/webview/comments/state';
import { changes, changesController } from '../../src/webview/changes/index';
import { fakeHost } from './changes/fixture';

// jsdom lacks Range.getClientRects, which drawSelection's measure phase calls.
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

// Node's own (file-less) web storage global hides jsdom's, so supply one.
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  clear: () => store.clear(),
});

const DOC = [
  '---',
  'title: Notes',
  '---',
  '',
  '# Notes',
  '',
  'The <!--c1-->rate<!--/c1--> held at **82%**.',
  '',
  '- [ ] Recode',
  '',
  '<!-- Comments (Marker)',
  'c1 on "rate"',
  '  Duncan 2026-10-31 14:02: Weighted?',
  '-->',
  '',
].join('\n');

let editor: EditorHandle | null = null;
const edits: string[] = [];

function setup(overrides: Partial<EditorConfig> = {}): EditorHandle {
  const parent = document.createElement('div');
  document.body.append(parent);
  edits.length = 0;
  editor = createEditor({
    parent,
    content: DOC,
    onEdit: c => edits.push(c),
    onOpenLink: () => {},
    comments: { author: 'Duncan' },
    rail: { peek: false },
    ...overrides,
  });
  return editor;
}

const view = () => editor!.view;
const q = <T extends Element = HTMLElement>(sel: string) => view().dom.querySelector<T>(sel);
const button = (id: string) => q<HTMLButtonElement>(`.cm-md-rail-btn[data-id="${id}"]`)!;
const on = () => isSourceView(view().state);
const shown = () => view().contentDOM.textContent ?? '';

function shortcut(init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyU', metaKey: true, altKey: true, bubbles: true, cancelable: true, ...init });
  Object.defineProperty(e, 'keyCode', { value: 85 });
  view().contentDOM.dispatchEvent(e);
  return e;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  store.clear();
});

describe('without the rail (VS Code and the embed)', () => {
  it('has no Source button and nothing to switch', () => {
    setup({ rail: false });
    expect(view().state.facet(railItems).some(i => i.id === 'source')).toBe(false);
    expect(setSourceView(view(), true)).toBe(false);
    expect(on()).toBe(false);
    expect(shown()).not.toContain('<!--c1-->');
  });
});

describe('Source view', () => {
  it('sits in the style group before Font, labelled with its shortcut', () => {
    setup();
    const ids = [...view().dom.querySelectorAll<HTMLElement>('.cm-md-rail-btn')].map(b => b.dataset.id);
    expect(ids.slice(-2)).toEqual(['source', 'font']);
    const item = view().state.facet(railItems).find(i => i.id === 'source')!;
    expect(item.label).toBe('Source');
    expect(item.shortcut).toBe('⌘⌥U');
  });

  it('shows the raw file and back, keeping the document and the selection', () => {
    setup();
    view().dispatch({ selection: { anchor: DOC.indexOf('held'), head: DOC.indexOf('held') + 4 } });
    const sel = view().state.selection;
    expect(shown()).not.toContain('**');
    expect(q('.cm-md-checkbox-widget')).not.toBeNull();

    getRail(view())!.run('source');
    expect(on()).toBe(true);
    expect(view().dom.classList.contains('cm-md-source')).toBe(true);
    expect(shown()).toContain('**82%**');
    expect(shown()).toContain('<!--c1-->rate<!--/c1-->');
    expect(shown()).toContain('<!-- Comments (Marker)');
    expect(q('.cm-md-checkbox-widget')).toBeNull();
    expect([...view().dom.querySelectorAll('.cm-md-source-frontmatter')].map(el => el.textContent)).toEqual(['---', 'title: Notes', '---']);
    expect(view().state.doc.toString()).toBe(DOC);
    expect(view().state.selection.eq(sel)).toBe(true);
    expect(button('source').getAttribute('aria-pressed')).toBe('true');
    expect(edits).toEqual([]);

    getRail(view())!.run('source');
    expect(on()).toBe(false);
    expect(view().dom.classList.contains('cm-md-source')).toBe(false);
    expect(shown()).not.toContain('<!--c1-->');
    expect(q('.cm-md-checkbox-widget')).not.toBeNull();
    expect(q('.cm-md-source-frontmatter')).toBeNull();
    expect(view().state.selection.eq(sel)).toBe(true);
    expect(button('source').getAttribute('aria-pressed')).toBe('false');
  });

  it('takes the comment margin away and brings it back, keeping the threads', () => {
    setup();
    openThread(view(), 'c1');
    expect(q('.cm-md-comments-host')).not.toBeNull();
    setSourceView(view(), true);
    expect(q('.cm-md-comments-host')).toBeNull();
    expect(q('.cm-md-comment')).toBeNull();
    // The thread state survives the round trip.
    expect(view().state.field(commentsField).parsed.block?.threads.length).toBe(1);
    setSourceView(view(), false);
    expect(q('.cm-md-comments-host')).not.toBeNull();
    expect(q('.cm-md-comment')).not.toBeNull();
  });

  it('saves edits made in Source, and undo takes them back after switching', () => {
    setup();
    setSourceView(view(), true);
    const at = DOC.indexOf('**82%**');
    view().dispatch({ changes: { from: at, to: at + 7, insert: '__82%__' }, userEvent: 'input.type' });
    expect(edits.at(-1)).toContain('__82%__');
    setSourceView(view(), false);
    undo(view());
    expect(view().state.doc.toString()).toBe(DOC);
  });

  it('lets the markers and the comment block be edited as text', () => {
    setup();
    const marker = DOC.indexOf('<!--c1-->');
    const tryDelete = () => view().state.update({ changes: { from: marker, to: marker + 9 }, userEvent: 'delete' }).newDoc.toString();
    expect(tryDelete()).toBe(DOC);
    setSourceView(view(), true);
    expect(tryDelete()).toBe(DOC.slice(0, marker) + DOC.slice(marker + 9));
  });

  it('moves a caret left inside a marker out of it on the way back', () => {
    setup();
    setSourceView(view(), true);
    const marker = DOC.indexOf('<!--c1-->');
    view().dispatch({ selection: { anchor: marker + 3 } });
    setSourceView(view(), false);
    const head = view().state.selection.main.head;
    expect([marker, marker + 9]).toContain(head);
  });

  it('keeps a caret off the hidden trailing comment block on the way back', () => {
    setup();
    setSourceView(view(), true);
    view().dispatch({ selection: { anchor: DOC.indexOf('Weighted') } });
    setSourceView(view(), false);
    expect(view().state.selection.main.head).toBeLessThan(DOC.indexOf('<!-- Comments'));
  });

  it('goes back to rendered when a thread opens (the Comments panel, Command+Option+Down)', () => {
    setup();
    setSourceView(view(), true);
    openThread(view(), 'c1', true);
    expect(on()).toBe(false);
    expect(view().state.field(commentsField).active).toBe('c1');
    expect(q('.cm-md-comments-host')).not.toBeNull();
  });

  it('Command+Option+M comments on a Source selection from the rendered document', () => {
    setup();
    setSourceView(view(), true);
    const at = DOC.indexOf('held');
    view().dispatch({ selection: { anchor: at, head: at + 4 } });
    // jsdom is not a Mac, so CodeMirror's Mod is Ctrl here (source-view-webkit.py presses the real chord).
    view().contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', keyCode: 77, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(on()).toBe(false);
    expect(view().state.field(commentsField).draft).toMatchObject({ from: at, to: at + 4 });
  });

  it('toggles with Command+Option+U by key code (Option+U is a dead key), not with Shift', () => {
    setup();
    expect(shortcut({ shiftKey: true }).defaultPrevented).toBe(false);
    expect(on()).toBe(false);
    expect(shortcut().defaultPrevented).toBe(true);
    expect(on()).toBe(true);
    expect(shortcut({ repeat: true }).defaultPrevented).toBe(true);
    expect(on()).toBe(true);
    shortcut();
    expect(on()).toBe(false);
  });

  it('dims Font, with the reason, while it shows', () => {
    setup();
    expect(button('font').getAttribute('aria-disabled')).toBeNull();
    setSourceView(view(), true);
    expect(button('font').getAttribute('aria-disabled')).toBe('true');
    const font = view().state.facet(railItems).find(i => i.id === 'font')!;
    expect(font.disabled!(view())).toBe('Source view uses the code font');
  });

  it('commits a table cell being typed in before showing the source', () => {
    setup({ content: '| A | B |\n| --- | --- |\n| 1 | 2 |\n' });
    const cell = document.createElement('td');
    cell.className = 'cm-md-cell-editing';
    const escape = vi.fn();
    cell.addEventListener('keydown', e => escape((e as KeyboardEvent).key));
    view().contentDOM.append(cell);
    setSourceView(view(), true);
    expect(escape).toHaveBeenCalledWith('Escape');
  });

  it('reports every switch to the host, however it happened', () => {
    const changes = vi.fn();
    setup({ rail: { peek: false, onSourceViewChange: changes } });
    getRail(view())!.run('source');
    openThread(view(), 'c1');
    shortcut();
    expect(changes.mock.calls).toEqual([[true], [false], [true]]);
  });

  it('opens straight in Source view when the host asks (a reload)', () => {
    const changes = vi.fn();
    setup({ rail: { peek: false, source: true, onSourceViewChange: changes } });
    expect(on()).toBe(true);
    expect(shown()).toContain('<!--c1-->');
    expect(q('.cm-md-comments-host')).toBeNull();
    expect(button('source').getAttribute('aria-pressed')).toBe('true');
    expect(changes).not.toHaveBeenCalled();
    setSourceView(view(), false);
    expect(shown()).not.toContain('<!--c1-->');
    expect(q('.cm-md-comments-host')).not.toBeNull();
    expect(q('.cm-md-checkbox-widget')).not.toBeNull();
  });

  it('hands the button to a view drawn over the document while it shows', () => {
    let showing: boolean | null = false;
    const toggle = vi.fn(() => { showing = !showing; });
    setup({ extensions: sourceOverride.of({ source: () => showing, toggle }) });
    getRail(view())!.run('source');
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(on()).toBe(false);
    expect(button('source').getAttribute('aria-pressed')).toBe('true');
    showing = null;
    getRail(view())!.run('source');
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(on()).toBe(true);
  });
});

describe('with the changes view', () => {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
  };

  it('opens from Source in its own Source layout, flips it with the button, and returns to Source on Done', async () => {
    setup({ extensions: changes(fakeHost()) });
    await settle();
    const ctrl = changesController(view())!;
    setSourceView(view(), true);
    ctrl.open();
    await settle();
    expect(on()).toBe(false);
    expect(ctrl.source).toBe(true);
    expect(button('source').getAttribute('aria-pressed')).toBe('true');
    getRail(view())!.run('source');
    expect(ctrl.source).toBe(false);
    expect(on()).toBe(false);
    expect(button('source').getAttribute('aria-pressed')).toBe('false');
    ctrl.close();
    expect(on()).toBe(true);
  });

  it('leaves the editable layout for Source, and opens rendered from the rendered document', async () => {
    setup({ extensions: changes(fakeHost()) });
    await settle();
    const ctrl = changesController(view())!;
    ctrl.open();
    await settle();
    expect(ctrl.source).toBe(false);
    ctrl.setLayout('editor');
    ctrl.toggleSource();
    expect(ctrl.layout).toBe('inline');
    expect(ctrl.source).toBe(true);
    ctrl.close();
    expect(on()).toBe(false);
  });
});
