import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import {
  buildFootnoteDecorations,
  findFootnoteDefinitionPosition,
  findFootnoteReferencePosition,
  FootnoteDefinitionWidget,
  footnoteDecorationField,
  footnoteNavigation,
  FootnoteReferenceWidget,
} from '../../../src/webview/decorations/footnotes';

type FootnoteWidget = FootnoteDefinitionWidget | FootnoteReferenceWidget;

interface DecorationSpec {
  widget?: FootnoteWidget;
  block?: boolean;
}

interface DecorationRange<TWidget extends FootnoteWidget = FootnoteWidget> {
  from: number;
  to: number;
  widget: TWidget;
  block: boolean;
}

function createState(doc: string, cursorPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getDecorationRanges(state: EditorState): DecorationRange[] {
  const decorations = buildFootnoteDecorations(state);
  const ranges: DecorationRange[] = [];
  const iter = decorations.iter();

  while (iter.value) {
    const spec = iter.value.spec as DecorationSpec;
    if (!spec.widget) {
      iter.next();
      continue;
    }

    ranges.push({
      from: iter.from,
      to: iter.to,
      widget: spec.widget,
      block: Boolean(spec.block),
    });
    iter.next();
  }

  return ranges;
}

function footnoteReferences(
  ranges: DecorationRange[]
): DecorationRange<FootnoteReferenceWidget>[] {
  return ranges.filter(
    (range): range is DecorationRange<FootnoteReferenceWidget> =>
      range.widget instanceof FootnoteReferenceWidget
  );
}

function footnoteDefinitions(
  ranges: DecorationRange[]
): DecorationRange<FootnoteDefinitionWidget>[] {
  return ranges.filter(
    (range): range is DecorationRange<FootnoteDefinitionWidget> =>
      range.widget instanceof FootnoteDefinitionWidget
  );
}

describe('footnote decorations', () => {
  it('renders inline footnote references as numbered widgets', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, 0);
    const ranges = getDecorationRanges(state);

    const refs = footnoteReferences(ranges);

    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ from: 7, to: 15 });
    expect(refs[0].widget.number).toBe(1);
    expect(refs[0].widget.id).toBe('alpha');
  });

  it('annotates rendered reference buttons with jump targets', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, 0);
    const ref = footnoteReferences(getDecorationRanges(state))[0];
    const button = ref.widget.toDOM();

    expect(button.tagName).toBe('BUTTON');
    expect(button.dataset.footnoteAction).toBe('to-definition');
    expect(button.dataset.footnoteId).toBe('alpha');
    expect(button.dataset.referenceFrom).toBe(String(ref.from));
    expect(button.dataset.definitionFrom).toBe(String(doc.indexOf('[^alpha]:')));
  });

  it('renders footnote definitions as block widgets', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, 0);
    const ranges = getDecorationRanges(state);

    const definitions = footnoteDefinitions(ranges);

    expect(definitions).toHaveLength(1);
    expect(definitions[0].from).toBe(doc.indexOf('[^alpha]:'));
    expect(definitions[0].to).toBe(doc.length);
    expect(definitions[0].block).toBe(true);
    expect(definitions[0].widget.number).toBe(1);
    expect(definitions[0].widget.id).toBe('alpha');
    expect(definitions[0].widget.content).toBe('Footnote text');
  });

  it('renders a back control in footnote definitions', () => {
    const widget = new FootnoteDefinitionWidget(1, 'alpha', 'Footnote text', false);
    const dom = widget.toDOM();
    const back = dom.querySelector('.cm-md-footnote-back') as HTMLButtonElement;

    expect(back).toBeTruthy();
    expect(back.disabled).toBe(false);
    expect(back.dataset.footnoteAction).toBe('to-reference');
    expect(back.dataset.footnoteId).toBe('alpha');
    expect(back.querySelector('.cm-md-footnote-back-label')?.textContent).toBe('Back');
  });

  it('finds definition and reference positions for navigation', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, 0);

    expect(findFootnoteReferencePosition(state, 'alpha')).toBe(doc.indexOf('[^alpha]'));
    expect(findFootnoteDefinitionPosition(state, 'alpha')).toBe(doc.indexOf('[^alpha]:'));
    expect(findFootnoteReferencePosition(state, 'missing')).toBeNull();
    expect(findFootnoteDefinitionPosition(state, 'missing')).toBeNull();
  });

  it('intercepts footnote navigation clicks before CodeMirror handles them', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ extensions: [GFM] }), footnoteDecorationField, footnoteNavigation],
      }),
      parent: container,
    });
    const dispatch = vi.spyOn(view, 'dispatch');

    try {
      const ref = container.querySelector('.cm-md-footnote-ref') as HTMLElement;
      const refEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      ref.dispatchEvent(refEvent);

      expect(refEvent.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);

      dispatch.mockClear();
      const back = container.querySelector('.cm-md-footnote-back') as HTMLElement;
      const backEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      back.dispatchEvent(backEvent);

      expect(backEvent.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      dispatch.mockRestore();
      view.destroy();
      container.remove();
    }
  });

  it('numbers definitions by first reference order, not definition order', () => {
    const doc = [
      'Second note first[^b], then first note[^a].',
      '',
      '[^a]: A definition',
      '[^b]: B definition',
    ].join('\n');
    const state = createState(doc, 0);
    const ranges = getDecorationRanges(state);

    const refs = footnoteReferences(ranges);
    const definitions = footnoteDefinitions(ranges);

    expect(refs.map((r) => [r.widget.id, r.widget.number])).toEqual([
      ['b', 1],
      ['a', 2],
    ]);
    expect(definitions.map((r) => [r.widget.id, r.widget.number])).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
  });

  it('uses the same number for repeated references', () => {
    const doc = 'Again[^same] and again[^same].\n\n[^same]: Reused definition';
    const state = createState(doc, 0);
    const refs = footnoteReferences(getDecorationRanges(state));

    expect(refs.map((r) => r.widget.number)).toEqual([1, 1]);
  });

  it('reveals raw reference syntax when the cursor is inside the reference', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, 10);
    const refs = footnoteReferences(getDecorationRanges(state));

    expect(refs).toHaveLength(0);
  });

  it('reveals raw definition syntax when the cursor is inside the definition block', () => {
    const doc = 'A note.[^alpha]\n\n[^alpha]: Footnote text';
    const state = createState(doc, doc.indexOf('Footnote'));
    const definitions = footnoteDefinitions(getDecorationRanges(state));

    expect(definitions).toHaveLength(0);
  });

  it('keeps code spans from becoming footnote references', () => {
    const doc = '`[^code]`\n\n[^code]: Definition only';
    const state = createState(doc, 0);
    const refs = footnoteReferences(getDecorationRanges(state));

    expect(refs).toHaveLength(0);
  });

  it('does not render a footnote definition that lives inside a code fence', () => {
    const doc = ['A ref [^a]', '', '```', '[^a]: inside a code fence', '```'].join('\n');
    const state = createState(doc, 0);
    const definitions = footnoteDefinitions(getDecorationRanges(state));

    expect(definitions).toHaveLength(0);
  });

  it('neutralizes javascript: links inside footnote definition content', () => {
    const widget = new FootnoteDefinitionWidget(
      1,
      'a',
      'see [click](javascript:alert(document.cookie))',
      false
    );
    const a = widget.toDOM().querySelector('a') as HTMLAnchorElement;
    expect(a).toBeTruthy();
    expect(a.getAttribute('href')).not.toMatch(/^javascript:/i);
  });

  it('neutralizes javascript: links written with backslash escapes in footnotes', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'see [x](javascript\\:alert\\(1\\))', false);
    for (const el of widget.toDOM().querySelectorAll('[href]')) {
      expect(el.getAttribute('href')).not.toMatch(/^\s*javascript/i);
    }
  });

  it('never puts code markup into a footnote link destination or title', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'see [x](`u`) and [y](https://ok.test "`t`")', false);
    for (const el of widget.toDOM().querySelectorAll('a')) {
      expect(el.getAttribute('href') ?? '').not.toMatch(/[<\x00]/);
      expect(el.getAttribute('title') ?? '').not.toMatch(/[<\x00]/);
    }
  });

  it('renders a NUL character in footnote content instead of recursing forever', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', '`\u0000FN0\u0000` and \u0000FN0\u0000', false);
    const body = widget.toDOM().querySelector('.cm-md-footnote-body') as HTMLElement;
    expect(body.textContent).toBe('�FN0� and �FN0�');
  });

  it('keeps ordinary links clickable inside footnote content', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'see [ok](https://example.com)', false);
    const a = widget.toDOM().querySelector('a') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('https://example.com');
  });

  it('renders code inside a link label in footnote content instead of dropping it', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'see [`npm test`](https://example.com)', false);
    const a = widget.toDOM().querySelector('a') as HTMLAnchorElement;
    expect(a.innerHTML).toBe('<code>npm test</code>');
  });

  it('renders backslash escapes in footnote content as the plain character', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'costs \\*not\\* much, see \\[1\\]', false);
    const body = widget.toDOM().querySelector('.cm-md-footnote-body') as HTMLElement;
    expect(body.innerHTML).toBe('<p>costs *not* much, see [1]</p>');
  });

  it('leaves dollar amounts in footnote content as text', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'Costs rose from $5 to $10 a day.', false);
    const body = widget.toDOM().querySelector('.cm-md-footnote-body') as HTMLElement;
    expect(body.textContent).toBe('Costs rose from $5 to $10 a day.');
  });

  it('renders ==highlight== inside footnote definition content', () => {
    const doc = 'A note.[^a]\n\n[^a]: a ==hot== note';
    const state = createState(doc, 0);
    const definition = footnoteDefinitions(getDecorationRanges(state))[0];
    const span = definition.widget.toDOM().querySelector('span.cm-md-highlight');

    expect(span).toBeTruthy();
    expect(span!.textContent).toBe('hot');
  });

  it('keeps == literal inside a code span in footnote content', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', 'see `a==b`', false);
    const body = widget.toDOM().querySelector('.cm-md-footnote-body') as HTMLElement;

    expect(body.querySelector('.cm-md-highlight')).toBeNull();
    const code = body.querySelector('code');
    expect(code).toBeTruthy();
    expect(code!.textContent).toBe('a==b');
  });

  it('keeps unmatched == literal in footnote content', () => {
    const widget = new FootnoteDefinitionWidget(1, 'a', '==hot stays raw', false);
    const body = widget.toDOM().querySelector('.cm-md-footnote-body') as HTMLElement;

    expect(body.querySelector('.cm-md-highlight')).toBeNull();
    expect(body.textContent).toContain('==hot');
  });

  it('includes indented continuation lines in a footnote definition', () => {
    const doc = [
      'A note.[^long]',
      '',
      '[^long]: First paragraph.',
      '',
      '    Second paragraph with **formatting**.',
      '',
      'Regular paragraph.',
    ].join('\n');
    const state = createState(doc, 0);
    const definition = footnoteDefinitions(getDecorationRanges(state))[0];

    expect(definition?.to).toBe(doc.indexOf('\n\nRegular paragraph.'));
    expect(definition?.widget.content).toBe(
      'First paragraph.\n\nSecond paragraph with **formatting**.'
    );
  });
});
