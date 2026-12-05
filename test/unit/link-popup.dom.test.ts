import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { undo } from '@codemirror/commands';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { editableLinkAt } from '../../src/webview/link-popup';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

describe('link source ranges', () => {
  it.each([
    ['before [**label**](<https://example.com/a b> "Title") after', 'https://example.com/a b'],
    ['before [label]( https://example.com "Title") after', 'https://example.com'],
    ['before [label]() after', ''],
    ['before <https://example.com> after', 'https://example.com'],
    ['before www.example.com after', 'https://www.example.com'],
    ['before name@example.com after', 'mailto:name@example.com'],
  ])('resolves %s', (doc, url) => {
    const state = EditorState.create({ doc, extensions: markdown({ extensions: GFM }) });
    const link = editableLinkAt(state, 10)!;
    expect(link).not.toBeNull();
    expect(link.url).toBe(url);
    if (link.labelFrom !== undefined) expect(state.sliceDoc(link.labelFrom, link.labelTo)).toMatch(/label/);
  });

  it.each(['before `https://example.com`', 'before ![image](https://example.com)', 'before [reference][id]\n\n[id]: https://example.com'])('does not reinterpret %s', doc => {
    const state = EditorState.create({ doc, extensions: markdown({ extensions: GFM }) });
    expect(editableLinkAt(state, 12)).toBeNull();
  });
});

describe('link popup gestures and editing', () => {
  let editor: EditorHandle;
  let parent: HTMLElement;
  let open: ReturnType<typeof vi.fn>;
  function setup(doc = 'Read [the site](https://example.com) today.') {
    parent = document.createElement('div');
    document.body.append(parent);
    open = vi.fn();
    editor = createEditor({ parent, content: doc, onEdit: vi.fn(), onOpenLink: open });
    return editor.view;
  }
  afterEach(() => { editor?.destroy(); parent?.remove(); vi.restoreAllMocks(); });
  const popup = () => parent.querySelector<HTMLElement>('.cm-link-popup');
  function button(label: string) {
    return [...popup()!.querySelectorAll('button')].find(button => button.textContent === label)!;
  }
  function clickLink(options: MouseEventInit = {}) {
    const element = parent.querySelector('.cm-md-link-text')!;
    expect(element).not.toBeNull();
    for (const type of ['mousedown', 'mouseup', 'click']) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20, ...options }));
    }
  }
  function edit(url: string) {
    button('Edit link').click();
    const input = popup()!.querySelector('input')!;
    input.value = url;
    popup()!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }

  it('opens actions without navigating, moving the caret or revealing source', () => {
    const view = setup();
    const before = view.state.selection;
    clickLink();
    expect(popup()?.getAttribute('role')).toBe('dialog');
    expect(popup()?.textContent).toContain('https://example.com');
    expect(view.contentDOM.textContent).toBe('Read the site today.');
    expect(view.state.selection.eq(before)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    button('Open ↗').click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://example.com', { metaKey: false, altKey: false, shiftKey: false });
    expect(popup()).toBeNull();
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])('retains direct modified-click opening exactly once: %o', options => {
    setup();
    clickLink(options);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://example.com',
      { metaKey: 'metaKey' in options, altKey: false, shiftKey: false });
    expect(popup()).toBeNull();
  });

  it('updates only the destination and undoes in one step', () => {
    const doc = 'Read [**the site**](https://example.com "A title") today.';
    const view = setup(doc);
    clickLink();
    edit('https://new.example.com/path');
    expect(view.state.doc.toString()).toBe('Read [**the site**](https://new.example.com/path "A title") today.');
    expect(popup()).toBeNull();
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('encodes spaces and unmatched parentheses without corrupting the link', () => {
    const view = setup();
    clickLink();
    edit('https://example.com/a b)');
    expect(view.state.doc.toString()).toBe('Read [the site](https://example.com/a%20b%29) today.');
    expect(editableLinkAt(view.state, 8)?.url).toBe('https://example.com/a%20b%29');
  });

  it('removes only the link, retaining label formatting', () => {
    const view = setup('Read [**the site**](https://example.com) today.');
    clickLink();
    button('Remove link').click();
    expect(view.state.doc.toString()).toBe('Read **the site** today.');
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toContain('[**the site**]');
  });

  it.each(['Cancel', 'Escape', 'outside'])('discards a draft on %s', action => {
    const view = setup();
    const before = view.state.doc;
    clickLink();
    button('Edit link').click();
    const input = popup()!.querySelector('input')!;
    input.value = 'https://not-saved.example';
    if (action === 'Cancel') button('Cancel').click();
    else if (action === 'Escape') input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(view.state.doc).toBe(before);
    expect(popup()).toBeNull();
  });

  it.each(['', 'javascript:alert(1)', 'data:text/html,hi', 'java\tscript:alert(1)'])('rejects invalid address %s without changing the document', url => {
    const view = setup();
    const before = view.state.doc;
    clickLink();
    edit(url);
    expect(popup()?.querySelector('[role="alert"]')?.textContent).not.toBe('');
    expect(view.state.doc).toBe(before);
    expect(open).not.toHaveBeenCalled();
  });

  it('converts an edited bare URL into a labeled link, retaining the visible text', () => {
    const view = setup('Read https://example.com today.');
    clickLink();
    edit('https://new.example.com');
    expect(view.state.doc.toString()).toBe('Read [https://example.com](https://new.example.com) today.');
  });

  it('edits a reference definition destination without turning it into an inline link', () => {
    const view = setup('Read [the site][site].\n\n[site]: https://example.com "Title"');
    clickLink();
    edit('https://new.example.com');
    expect(view.state.doc.toString()).toBe('Read [the site][site].\n\n[site]: https://new.example.com "Title"');
  });

  it('closes on external edits so stale ranges cannot overwrite newer content', () => {
    setup();
    clickLink();
    button('Edit link').click();
    editor.updateContent('New document');
    expect(popup()).toBeNull();
    expect(editor.view.state.doc.toString()).toBe('New document');
  });

  it('closes on scroll', () => {
    const view = setup();
    clickLink();
    view.scrollDOM.dispatchEvent(new Event('scroll'));
    expect(popup()).toBeNull();
  });

  it('edits a link in a rendered table without exposing cell Markdown', () => {
    const view = setup('Table\n\n| Link | Other |\n|---|---|\n| [first](https://one.example) and [second](https://two.example) | unchanged |');
    const links = parent.querySelectorAll('a.cm-md-table-link');
    links[1].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(popup()?.textContent).toContain('https://two.example');
    expect(parent.querySelector('.cm-md-cell-editing')).toBeNull();
    edit('https://new.example');
    expect(view.state.doc.toString()).toContain('| [first](https://one.example) and [second](https://new.example) | unchanged |');
  });

  it('targets a table link inside bold formatting, not a later link', () => {
    const view = setup('Table\n\n| Link |\n|---|\n| **[first](https://one.example)** and [second](https://two.example) |');
    parent.querySelector('a.cm-md-table-link')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(popup()?.textContent).toContain('https://one.example');
    edit('https://new.example');
    expect(view.state.doc.toString()).toContain('| **[first](https://new.example)** and [second](https://two.example) |');
  });

  it('retains an earlier table draft before editing a later table link', () => {
    const view = setup('Tables\n\n| Draft |\n|---|\n| old |\n\n| Link |\n|---|\n| [site](https://example.com) |');
    parent.querySelector('td')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    parent.querySelector('.cm-md-cell-editing')!.textContent = 'A longer unsaved draft in the earlier table';
    parent.querySelector('a.cm-md-table-link')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(popup()?.textContent).toContain('https://example.com');
    edit('https://new.example.com');
    expect(view.state.doc.toString()).toContain('A longer unsaved draft in the earlier table');
    expect(view.state.doc.toString()).toContain('[site](https://new.example.com)');
  });

  it('allows a drag beginning on a link without opening it', () => {
    const view = setup();
    const element = parent.querySelector('.cm-md-link-text')!;
    vi.spyOn(view, 'posAtCoords').mockReturnValue(view.state.doc.length);
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 100, clientY: 20 }));
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 100, clientY: 20 }));
    expect(view.state.selection.main.empty).toBe(false);
    expect(popup()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
});
