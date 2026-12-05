import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { tableOfContents } from '../../src/webview/toc';

const DOC = '# Research notebook\n\nBody\n\n## Evidence\n\nMore text\n\n## Next steps';
const views: EditorView[] = [];

function create(width = 1280, doc = DOC) {
  vi.stubGlobal('innerWidth', width);
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [markdown(), tableOfContents] }) });
  views.push(view);
  return view;
}

function toggle(view: EditorView) {
  return view.dom.querySelector<HTMLButtonElement>('.cm-md-toc-toggle')!;
}

function items(view: EditorView) {
  return Array.from(view.dom.querySelectorAll<HTMLButtonElement>('.cm-md-toc-item'));
}

function resize(width: number) {
  vi.stubGlobal('innerWidth', width);
  window.dispatchEvent(new Event('resize'));
}

function key(target: HTMLElement, value: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
}

afterEach(() => {
  for (const view of views.splice(0)) {
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
  vi.unstubAllGlobals();
});

describe('contents navigation', () => {
  it('belongs to its editor and opens automatically only with ample room', () => {
    const view = create();
    const nav = view.dom.querySelector('nav')!;
    expect(nav.getAttribute('aria-label')).toBe('Table of contents');
    expect(toggle(view).getAttribute('aria-controls')).toBe(nav.id);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('true');
    expect(view.dom.querySelector('.cm-md-toc-open')).not.toBeNull();
    items(view)[1].focus();
    resize(960);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('false');
    expect(nav.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle(view));
    resize(600);
    expect(view.dom.querySelector('.cm-md-toc-compact')).not.toBeNull();
    toggle(view).click();
    expect(nav.hidden).toBe(false);
  });

  it('does not open on hover or override an explicit choice on resize', () => {
    const view = create(960);
    document.dispatchEvent(new MouseEvent('mousemove', {clientX: 10, bubbles: true}));
    expect(toggle(view).getAttribute('aria-expanded')).toBe('false');
    toggle(view).click();
    resize(600);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('true');
    toggle(view).click();
    resize(1600);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('false');
  });

  it('supports arrow navigation and Escape restores focus to the toggle', () => {
    const view = create();
    const links = items(view);
    links[0].focus();
    key(links[0], 'ArrowDown');
    expect(document.activeElement).toBe(links[1]);
    key(links[1], 'End');
    expect(document.activeElement).toBe(links[2]);
    key(links[2], 'Home');
    expect(document.activeElement).toBe(links[0]);
    key(links[0], 'Escape');
    expect(toggle(view).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle(view));
  });

  it('keeps keyboard focus in the outline when the document changes under it', () => {
    const view = create();
    items(view)[1].focus();
    // An agent writes the file while the outline is being browsed.
    view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\nMore at the end' } });
    expect(document.activeElement).toBe(items(view)[1]);
    key(items(view)[1], 'ArrowDown');
    expect(document.activeElement).toBe(items(view)[2]);
  });

  it('navigates without moving the editing caret or changing text, then closes compact contents', () => {
    const view = create(600);
    toggle(view).click();
    view.dispatch({ selection: { anchor: 5 } });
    const dispatch = vi.spyOn(view, 'dispatch');
    const target = items(view)[2];
    target.focus();
    target.click();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      effects: expect.objectContaining({ value: expect.objectContaining({
        range: expect.objectContaining({ from: DOC.indexOf('## Next steps') }),
      }) }),
    }));
    expect(view.state.selection.main.anchor).toBe(5);
    expect(view.state.doc.toString()).toBe(DOC);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle(view));
  });

  it('tracks current section and clears hidden navigation space as headings are removed', () => {
    const view = create();
    vi.spyOn(view, 'lineBlockAt').mockImplementation(pos => ({ top: pos * 20 }) as ReturnType<EditorView['lineBlockAt']>);
    view.scrollDOM.scrollTop = 600;
    view.scrollDOM.dispatchEvent(new Event('scroll'));
    expect(items(view).filter(i => i.hasAttribute('aria-current'))).toHaveLength(1);
    expect(items(view)[1].getAttribute('aria-current')).toBe('location');
    view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: '# Only one heading'}});
    expect(view.dom.querySelector<HTMLElement>('.cm-md-toc-host')!.hidden).toBe(true);
    expect(view.dom.querySelector('.cm-md-toc-open')).toBeNull();
    view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: DOC}});
    expect(items(view)).toHaveLength(3);
    expect(toggle(view).getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps multiple editors independent and removes navigation on destruction', () => {
    const first = create();
    const second = create();
    expect(toggle(first).getAttribute('aria-controls')).not.toBe(toggle(second).getAttribute('aria-controls'));
    toggle(first).click();
    expect(toggle(second).getAttribute('aria-expanded')).toBe('true');
    first.destroy();
    expect(first.dom.querySelector('.cm-md-toc-host')).toBeNull();
    expect(first.dom.querySelector('.cm-md-toc-open')).toBeNull();
    views.splice(views.indexOf(first), 1);
    first.dom.parentElement?.remove();
  });
});
