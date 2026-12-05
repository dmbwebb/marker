import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { history, undo } from '@codemirror/commands';
import { GFM } from '@lezer/markdown';
import { getArrowDecorations } from '../../../src/webview/decorations/arrows';
import { wysiwygDecorations } from '../../../src/webview/decorations';

function createState(doc: string, selection?: { anchor: number; head?: number }) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: GFM })],
    selection,
  });
}

function arrowRanges(state: EditorState) {
  const ranges: { from: number; to: number; widgetType: string }[] = [];
  const iter = getArrowDecorations(state).iter();
  while (iter.value) {
    ranges.push({
      from: iter.from,
      to: iter.to,
      widgetType: iter.value.spec.widget?.constructor?.name || '',
    });
    iter.next();
  }
  return ranges;
}

describe('right-arrow shorthand decorations', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('replaces plain --> source with the arrow widget without changing the document', () => {
    const state = createState('before --> after', { anchor: 0 });

    expect(arrowRanges(state)).toEqual([
      { from: 7, to: 10, widgetType: 'RightArrowWidget' },
    ]);
    expect(state.doc.toString()).toBe('before --> after');
  });

  it('handles repeated arrows and Unicode-adjacent prose independently', () => {
    const doc = 'α-->β -->--> 🧪-->終';
    const state = createState(doc, { anchor: doc.length });

    expect(arrowRanges(state).map(({ from, to }) => [from, to])).toEqual([
      [1, 4],
      [6, 9],
      [9, 12],
      [15, 18],
    ]);
  });

  it('reveals both repeated arrows when the caret is on their shared boundary', () => {
    expect(arrowRanges(createState('-->-->', { anchor: 3 }))).toEqual([]);
  });

  it('reveals raw source at the caret and for a touching range selection', () => {
    const doc = 'one --> two --> three';

    expect(arrowRanges(createState(doc, { anchor: 5 })).map((r) => [r.from, r.to])).toEqual([
      [12, 15],
    ]);
    expect(
      arrowRanges(createState(doc, { anchor: 3, head: 8 })).map((r) => [r.from, r.to])
    ).toEqual([[12, 15]]);
  });

  it('does not decorate code, URLs, raw HTML, escaped text, or frontmatter', () => {
    const doc = [
      '---',
      'flow: -->',
      '---',
      '',
      'Plain --> prose.',
      '`inline --> code`',
      '',
      '    indented --> code',
      '```text',
      'fenced --> code',
      '```',
      'https://example.com/a-->b',
      '[label](https://example.com/a-->b)',
      '<span data-flow="-->">raw</span>',
      '<!-- closing -->',
      '',
      'marker -->',
      String.raw`escaped \--> text`,
    ].join('\n');
    const plainArrow = doc.indexOf('Plain -->') + 'Plain '.length;
    const trailingPlainArrow = doc.indexOf('marker -->') + 'marker '.length;
    const state = createState(doc, { anchor: doc.length });

    expect(arrowRanges(state).map(({ from, to }) => [from, to])).toEqual([
      [plainArrow, plainArrow + 3],
      [trailingPlainArrow, trailingPlainArrow + 3],
    ]);
  });

  it('keeps selection, edits, and undo mapped to the original source bytes', () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const doc = 'before --> after';
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ extensions: GFM }), history(), wysiwygDecorations],
      }),
      parent,
    });

    expect(parent.querySelector('.cm-md-arrow')?.textContent).toBe('→');

    view.dispatch({ selection: { anchor: 8 } });
    expect(view.state.selection.main.from).toBe(8);
    expect(parent.querySelector('.cm-md-arrow')).toBeNull();
    expect(parent.textContent).toContain('-->');

    view.dispatch({ changes: { from: 8, to: 9, insert: '=' } });
    expect(view.state.doc.toString()).toBe('before -=> after');
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);

    view.destroy();
  });
});
