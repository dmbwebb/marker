import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { getBlockDecorations } from '../../../src/webview/decorations/blocks';

interface DecorationRange {
  from: number;
  to: number;
  class: string;
  isReplace: boolean;
}

function createState(doc: string, cursorPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown()],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getDecorationRanges(state: EditorState): DecorationRange[] {
  const decorations = getBlockDecorations(state);
  const ranges: DecorationRange[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    const cls = spec.class || spec.attributes?.class || '';
    ranges.push({
      from: iter.from,
      to: iter.to,
      class: cls,
      isReplace: !cls && !spec.widget,
    });
    iter.next();
  }
  return ranges;
}

describe('block decorations', () => {
  describe('an unclosed fence on the last line', () => {
    it('builds decorations with the caret elsewhere instead of throwing', () => {
      // Typing ``` on the last line and clicking back up, or a file that ends
      // with an unclosed fence: the code-block mark and the hidden fence line
      // cover the same range.
      const doc = 'Intro text\n\n```';
      for (const pos of [0, 5, 11]) {
        expect(() => getDecorationRanges(createState(doc, pos))).not.toThrow();
      }
      const ranges = getDecorationRanges(createState(doc, 0));
      expect(ranges.some((r) => r.isReplace && r.from === 12)).toBe(true);
      expect(ranges.some((r) => r.class === 'cm-md-codeblock')).toBe(true);
    });
  });

  describe('fenced code blocks', () => {
    it('should style code block content', () => {
      const doc = '```js\nconsole.log("hi")\n```';
      const state = createState(doc, doc.length); // cursor after the block
      const ranges = getDecorationRanges(state);

      const codeBlock = ranges.filter((r) => r.class.includes('codeblock'));
      expect(codeBlock.length).toBeGreaterThanOrEqual(1);
    });

    it('should hide fence markers when cursor is outside', () => {
      const doc = 'text\n```js\nconsole.log("hi")\n```\nmore text';
      const state = createState(doc, 0); // cursor on "text"
      const ranges = getDecorationRanges(state);

      const hidden = ranges.filter((r) => r.isReplace);
      // Should hide opening ``` and closing ```
      expect(hidden.length).toBeGreaterThanOrEqual(2);
    });

    it('should reveal fence markers when cursor is inside the code block', () => {
      const doc = '```js\nconsole.log("hi")\n```';
      const state = createState(doc, 10); // cursor inside code content
      const ranges = getDecorationRanges(state);

      const hidden = ranges.filter((r) => r.isReplace);
      expect(hidden.length).toBe(0);
    });
  });

  describe('blockquotes', () => {
    it('should style blockquote content', () => {
      const state = createState('> quoted text', 0);
      const ranges = getDecorationRanges(state);

      const quoteRanges = ranges.filter((r) => r.class.includes('blockquote'));
      expect(quoteRanges.length).toBeGreaterThanOrEqual(1);
    });

    it('should hide the > marker when cursor is outside the blockquote', () => {
      const state = createState('text\n> quoted text', 0);
      const ranges = getDecorationRanges(state);

      // `>` plus the space after it, so the first line isn't indented
      const hiddenMarker = ranges.filter((r) => r.isReplace && r.from === 5 && r.to === 7);
      expect(hiddenMarker.length).toBe(1);
    });

    it('hides only the > when no space follows it', () => {
      const state = createState('text\n>quoted', 0);
      const ranges = getDecorationRanges(state);
      expect(ranges.filter((r) => r.isReplace && r.from === 5 && r.to === 6)).toHaveLength(1);
    });

    it('should reveal the > marker when cursor is inside the blockquote', () => {
      const state = createState('text\n> quoted text', 8);
      const ranges = getDecorationRanges(state);

      const hiddenMarker = ranges.filter((r) => r.isReplace && r.from === 5);
      expect(hiddenMarker.length).toBe(0);
    });

    it('styles every quote line as a whole line, not an inline span', () => {
      // A wrapped line needs the bar and indent on every visual row, which an
      // inline mark cannot give (it bars and indents only the first row).
      const state = createState('text\n> one\n>\n> two', 0);
      const quote = getDecorationRanges(state).filter((r) => r.class.includes('blockquote'));
      expect(quote.map((r) => [r.from, r.to])).toEqual([[5, 5], [11, 11], [13, 13]]);
      expect(quote.every((r) => r.class.includes('cm-md-blockquote-line'))).toBe(true);
    });

    it('records the nesting depth on each quote line', () => {
      const state = createState('> outer\n> > inner\n\nafter', 0);
      const decos = getBlockDecorations(state);
      const depths: string[] = [];
      decos.between(0, state.doc.length, (_f, _t, d) => {
        const style = d.spec.attributes?.style;
        if (style) depths.push(style);
      });
      expect(depths).toEqual(['--md-quote-depth: 1', '--md-quote-depth: 2']);
    });
  });

  describe('horizontal rules', () => {
    it('should style horizontal rule', () => {
      const state = createState('text\n\n---\n\nmore text', 0);
      const ranges = getDecorationRanges(state);

      const hrRanges = ranges.filter((r) => r.class.includes('hr'));
      expect(hrRanges.length).toBeGreaterThanOrEqual(1);
    });
  });
});

describe('callout coordination', () => {
  // Callout blockquotes ("> [!type] ...") are styled by callouts.ts;
  // blocks.ts must skip its blockquoteMark for them but keep QuoteMark
  // hiding/reveal so the two modules compose.

  it('still styles plain blockquotes with blockquoteMark', () => {
    const state = createState('> just a quote', 0);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.class.includes('blockquote'))).toHaveLength(1);
  });

  it('does not apply blockquoteMark to a callout blockquote', () => {
    const state = createState('> [!note] Title\n> body', 0);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.class.includes('blockquote'))).toHaveLength(0);
  });

  it('does not apply blockquoteMark to a title-less callout', () => {
    const state = createState('> [!warning]\n> body', 0);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.class.includes('blockquote'))).toHaveLength(0);
  });

  it('treats a malformed marker ("[!note]extra") as a plain blockquote', () => {
    const state = createState('> [!note]extra', 0);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.class.includes('blockquote'))).toHaveLength(1);
  });

  it('hides callout QuoteMarks when the cursor is outside the callout', () => {
    const doc = 'text\n> [!note] Title\n> body';
    const state = createState(doc, 0); // cursor on "text"
    const ranges = getDecorationRanges(state);
    // Both `> ` (at 5 and 21) hidden, exactly like a plain blockquote
    expect(ranges.filter((r) => r.isReplace && r.from === 5 && r.to === 7)).toHaveLength(1);
    expect(ranges.filter((r) => r.isReplace && r.from === 21 && r.to === 23)).toHaveLength(1);
  });

  it('reveals the QuoteMark on the callout line the cursor is on', () => {
    const doc = 'text\n> [!note] Title\n> body';
    const state = createState(doc, 24); // cursor in "body"
    const ranges = getDecorationRanges(state);
    // Body line `>` (at 21) revealed with quote-marker styling…
    expect(
      ranges.filter((r) => r.class.includes('quote-marker') && r.from === 21)
    ).toHaveLength(1);
    // …while the title line `> ` (at 5) stays hidden
    expect(ranges.filter((r) => r.isReplace && r.from === 5 && r.to === 7)).toHaveLength(1);
  });

  it('styles a nested plain blockquote inside a callout with blockquoteMark', () => {
    const state = createState('> [!note] Title\n> > nested quote', 0);
    const ranges = getDecorationRanges(state);
    // The outer callout contributes none; the inner plain quote contributes one
    expect(ranges.filter((r) => r.class.includes('blockquote'))).toHaveLength(1);
  });
});

describe('selection-based marker reveal', () => {
  function createSelState(doc: string, anchor: number, head: number): EditorState {
    return EditorState.create({ doc, extensions: [markdown()], selection: { anchor, head } });
  }

  it('reveals code fences when a selection spans the whole block from outside', () => {
    const state = createSelState('text\n```js\ncode\n```\nafter', 0, 25);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('reveals code fences for reversed selections reaching into the block', () => {
    const state = createSelState('text\n```js\ncode\n```\nafter', 13, 0);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('shows the quote marker when a selection crosses the blockquote line', () => {
    const state = createSelState('> quote\ntext', 3, 10);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.class.includes('quote-marker'))).toHaveLength(1);
    expect(ranges.filter((r) => r.isReplace)).toHaveLength(0);
  });

  it('keeps fences hidden when the selection does not touch the block', () => {
    const state = createSelState('text\n```js\ncode\n```\nafter', 0, 4);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(2);
  });
});
