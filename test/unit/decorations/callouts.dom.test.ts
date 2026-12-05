// Widget toDOM() / EditorView tests — needs jsdom, hence the .dom.test.ts
// name (vitest environmentMatchGlobs maps that pattern to jsdom).
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import {
  getCalloutDecorations,
  CalloutTitleWidget,
} from '../../../src/webview/decorations/callouts';
import { wysiwygDecorations } from '../../../src/webview/decorations/index';

function createState(doc: string, cursorPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown()],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function widgetFor(doc: string): CalloutTitleWidget {
  const state = createState(doc, doc.length);
  const iter = getCalloutDecorations(state).iter();
  while (iter.value) {
    if (iter.value.spec.widget instanceof CalloutTitleWidget) {
      return iter.value.spec.widget;
    }
    iter.next();
  }
  throw new Error(`No CalloutTitleWidget produced for: ${doc}`);
}

describe('CalloutTitleWidget.toDOM', () => {
  it('renders only the icon when there is an explicit title (title stays in the document)', () => {
    const dom = widgetFor('> [!note] My Title\n> body').toDOM();
    const icon = dom.querySelector('.cm-md-callout-icon');
    expect(icon?.textContent).toBe('ℹ');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(dom.querySelector('.cm-md-callout-title-text')).toBeNull();
  });

  it('renders the icon plus capitalized type when no explicit title is given', () => {
    const dom = widgetFor('> [!warning]\n> body').toDOM();
    expect(dom.querySelector('.cm-md-callout-icon')?.textContent).toBe('⚠');
    expect(dom.querySelector('.cm-md-callout-title-text')?.textContent).toBe('Warning');
  });

  it.each([
    ['note', 'blue', 'ℹ'],
    ['tip', 'green', '✓'],
    ['question', 'purple', '?'],
    ['warning', 'orange', '⚠'],
    ['danger', 'red', '✕'],
    ['quote', 'gray', '❞'],
    ['example', 'violet', '✦'],
  ])('gives [!%s] the %s marker class and "%s" icon', (type, group, glyph) => {
    const dom = widgetFor(`> [!${type}] T\n> body`).toDOM();
    expect(dom.className).toContain('cm-md-callout-marker');
    expect(dom.className).toContain(`cm-md-callout-marker-${group}`);
    expect(dom.querySelector('.cm-md-callout-icon')?.textContent).toBe(glyph);
  });
});

describe('callouts rendered through the real wysiwygDecorations plugin', () => {
  // Mounts an EditorView with the production decoration plugin from
  // decorations/index.ts — the exact merge path the editor ships — rather
  // than a hand-rolled replica of it. Guards against the "decorations may
  // not be specified via plugins" error class and against RangeSet crashes
  // when a Decoration.line and a QuoteMark replace share a `from` position
  // (the `>` is the first char of the line).
  function mount(doc: string, anchor: number): EditorView {
    return new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ extensions: [GFM] }), wysiwygDecorations],
        selection: { anchor },
      }),
      parent: document.body,
    });
  }

  it('renders callout lines, the icon widget, the in-flow title, and hidden quote marks', () => {
    const doc = '> [!warning] Careful\n> body line\n\nafter';
    const view = mount(doc, doc.length);
    try {
      const lines = view.dom.querySelectorAll('.cm-md-callout');
      expect(lines.length).toBe(2);
      expect(lines[0].className).toContain('cm-md-callout-orange');
      expect(lines[0].className).toContain('cm-md-callout-title-line');
      // Icon-only widget; the explicit title is real document text on the
      // title line (styled bold + colored by cm-md-callout-title-line).
      expect(view.dom.querySelector('.cm-md-callout-icon')?.textContent).toBe('⚠');
      expect(view.dom.querySelector('.cm-md-callout-title-text')).toBeNull();
      expect(lines[0].textContent).toContain('Careful');
      // QuoteMark `>` chars hidden by blocks.ts — raw text not visible
      expect(view.dom.textContent).not.toContain('>');
      expect(view.dom.textContent).not.toContain('[!warning]');
    } finally {
      view.destroy();
    }
  });

  it('renders the capitalized type inside the widget when no explicit title is given', () => {
    const doc = '> [!tip]\n> body\n\nafter';
    const view = mount(doc, doc.length);
    try {
      expect(view.dom.querySelector('.cm-md-callout-title-text')?.textContent).toBe('Tip');
      expect(view.dom.querySelector('.cm-md-callout-icon')?.textContent).toBe('✓');
    } finally {
      view.destroy();
    }
  });

  it('renders inline markdown inside an explicit title', () => {
    const doc = '> [!tip] has **bold** inside\n> body\n\nafter';
    const view = mount(doc, doc.length);
    try {
      const bold = view.dom.querySelector('.cm-md-callout-title-line .cm-md-bold');
      expect(bold?.textContent).toBe('bold');
      // The ** markers are hidden (cursor outside) and the raw "[!tip] "
      // marker is replaced by the icon widget.
      expect(view.dom.textContent).not.toContain('**');
      expect(view.dom.textContent).not.toContain('[!tip]');
      expect(view.dom.textContent).toContain('has bold inside');
    } finally {
      view.destroy();
    }
  });

  it('reveals the raw marker when the selection moves onto the title line', () => {
    const doc = '> [!warning] Careful\n> body line\n\nafter';
    const view = mount(doc, doc.length);
    try {
      view.dispatch({ selection: { anchor: 4 } }); // into "[!warning]"
      expect(view.dom.textContent).toContain('[!warning] Careful');
      // Line chrome stays (no flash) and the `>` is revealed-styled
      expect(view.dom.querySelectorAll('.cm-md-callout').length).toBe(2);
      expect(view.dom.querySelectorAll('.cm-md-quote-marker').length).toBe(1);
    } finally {
      view.destroy();
    }
  });
});

describe('CalloutTitleWidget.eq', () => {
  it('treats same group + title as equal (no DOM rebuild on cursor moves)', () => {
    const a = new CalloutTitleWidget('blue', 'Note');
    const b = new CalloutTitleWidget('blue', 'Note');
    expect(a.eq(b)).toBe(true);
  });

  it('treats icon-only widgets (null title) of the same group as equal', () => {
    const a = new CalloutTitleWidget('green', null);
    const b = new CalloutTitleWidget('green', null);
    expect(a.eq(b)).toBe(true);
  });

  it('treats icon-only and titled widgets as not equal', () => {
    const a = new CalloutTitleWidget('blue', null);
    const b = new CalloutTitleWidget('blue', 'Note');
    expect(a.eq(b)).toBe(false);
  });

  it('treats different titles as not equal', () => {
    const a = new CalloutTitleWidget('blue', 'Note');
    const b = new CalloutTitleWidget('blue', 'Other');
    expect(a.eq(b)).toBe(false);
  });

  it('treats different groups as not equal', () => {
    const a = new CalloutTitleWidget('blue', 'Note');
    const b = new CalloutTitleWidget('red', 'Note');
    expect(a.eq(b)).toBe(false);
  });
});
