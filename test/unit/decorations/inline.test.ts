import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { Strikethrough } from '@lezer/markdown';
import { Highlight } from '../../../src/webview/highlight-extension';
import { getInlineDecorations } from '../../../src/webview/decorations/inline';

function createState(doc: string, cursorPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [Strikethrough, Highlight] })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getDecorationRanges(state: EditorState) {
  const decorations = getInlineDecorations(state);
  const ranges: { from: number; to: number; class: string; isReplace: boolean }[] = [];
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

describe('inline decorations', () => {
  describe('escaped punctuation', () => {
    it('should render escaped dollars as literal dollars when cursor is outside', () => {
      const state = createState('price is \\$5', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 9, to: 10, isReplace: true })
      );
      expect(hiddenMarkers).not.toContainEqual(
        expect.objectContaining({ from: 10, to: 11, isReplace: true })
      );
    });

    it('should reveal escaped dollars when cursor is inside the escape', () => {
      const state = createState('price is \\$5', 10);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers).not.toContainEqual(
        expect.objectContaining({ from: 9, to: 10, isReplace: true })
      );
    });
  });

  describe('bold (**text**)', () => {
    it('should hide ** markers when cursor is outside', () => {
      // "hello **bold** world" — cursor at pos 0 (on "h")
      const state = createState('hello **bold** world', 0);
      const ranges = getDecorationRanges(state);

      // Should have replace decorations hiding the ** markers
      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers.length).toBeGreaterThanOrEqual(2); // opening ** and closing **

      // Opening ** at positions 6-8
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 6, to: 8, isReplace: true })
      );
      // Closing ** at positions 12-14
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 12, to: 14, isReplace: true })
      );
    });

    it('should style bold text content', () => {
      const state = createState('hello **bold** world', 0);
      const ranges = getDecorationRanges(state);

      // Should have a bold style decoration on "bold" text (positions 8-12)
      const boldRanges = ranges.filter((r) => r.class.includes('bold'));
      expect(boldRanges.length).toBeGreaterThanOrEqual(1);
      expect(boldRanges).toContainEqual(
        expect.objectContaining({ from: 8, to: 12, class: expect.stringContaining('bold') })
      );
    });

    it('should reveal ** markers when cursor is inside bold element', () => {
      // Cursor at position 9 (inside "bold")
      const state = createState('hello **bold** world', 9);
      const ranges = getDecorationRanges(state);

      // Should NOT have replace decorations for this bold element
      const hiddenMarkers = ranges.filter(
        (r) => r.isReplace && (r.from === 6 || r.from === 12)
      );
      expect(hiddenMarkers.length).toBe(0);
    });

    it('should reveal ** markers when cursor is on the markers themselves', () => {
      // Cursor at position 7 (on the second *)
      const state = createState('hello **bold** world', 7);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter(
        (r) => r.isReplace && (r.from === 6 || r.from === 12)
      );
      expect(hiddenMarkers.length).toBe(0);
    });
  });

  describe('italic (*text*)', () => {
    it('should hide * markers when cursor is outside', () => {
      const state = createState('hello *italic* world', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers.length).toBeGreaterThanOrEqual(2);

      // Opening * at position 6-7
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 6, to: 7, isReplace: true })
      );
      // Closing * at position 13-14
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 13, to: 14, isReplace: true })
      );
    });

    it('should style italic text content', () => {
      const state = createState('hello *italic* world', 0);
      const ranges = getDecorationRanges(state);

      const italicRanges = ranges.filter((r) => r.class.includes('italic'));
      expect(italicRanges.length).toBeGreaterThanOrEqual(1);
    });

    it('should reveal * markers when cursor is inside italic element', () => {
      const state = createState('hello *italic* world', 9);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter(
        (r) => r.isReplace && (r.from === 6 || r.from === 13)
      );
      expect(hiddenMarkers.length).toBe(0);
    });
  });

  describe('inline code (`code`)', () => {
    it('should hide backtick markers when cursor is outside', () => {
      const state = createState('hello `code` world', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers.length).toBeGreaterThanOrEqual(2);
    });

    it('should style inline code content', () => {
      const state = createState('hello `code` world', 0);
      const ranges = getDecorationRanges(state);

      const codeRanges = ranges.filter((r) => r.class.includes('code'));
      expect(codeRanges.length).toBeGreaterThanOrEqual(1);
    });

    it('hides every backtick of a double-backtick span (used for code containing `)', () => {
      const doc = 'run ``a`b`` now';
      const ranges = getDecorationRanges(createState(doc, 0));
      const hidden = ranges.filter((r) => r.isReplace).map((r) => [r.from, r.to]);
      expect(hidden).toEqual([[4, 6], [9, 11]]);
      expect(ranges.filter((r) => r.class === 'cm-md-code').map((r) => doc.slice(r.from, r.to))).toEqual(['a`b']);
    });

    it('should reveal backticks when cursor is inside code', () => {
      const state = createState('hello `code` world', 8);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter(
        (r) => r.class.includes('hidden') && (r.from === 6 || r.from === 11)
      );
      expect(hiddenMarkers.length).toBe(0);
    });
  });

  describe('strikethrough (~~text~~)', () => {
    it('should hide ~~ markers when cursor is outside', () => {
      const state = createState('hello ~~struck~~ world', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers.length).toBeGreaterThanOrEqual(2);
    });

    it('should style strikethrough text', () => {
      const state = createState('hello ~~struck~~ world', 0);
      const ranges = getDecorationRanges(state);

      const struckRanges = ranges.filter((r) => r.class.includes('strikethrough'));
      expect(struckRanges.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('highlight (==text==)', () => {
    it('should hide == markers when cursor is outside', () => {
      // "hello ==mark== world" — '==' at 6-8 and 12-14
      const state = createState('hello ==mark== world', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 6, to: 8, isReplace: true })
      );
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 12, to: 14, isReplace: true })
      );
    });

    it('should style highlight content with cm-md-highlight', () => {
      const state = createState('hello ==mark== world', 0);
      const ranges = getDecorationRanges(state);

      const highlightRanges = ranges.filter((r) => r.class.includes('cm-md-highlight'));
      expect(highlightRanges).toContainEqual(
        expect.objectContaining({ from: 8, to: 12 })
      );
    });

    it('should reveal == markers when cursor is inside the highlight', () => {
      const state = createState('hello ==mark== world', 9);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter(
        (r) => r.isReplace && (r.from === 6 || r.from === 12)
      );
      expect(hiddenMarkers.length).toBe(0);
    });

    it('should reveal == markers when cursor is on the markers themselves', () => {
      const state = createState('hello ==mark== world', 7);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter(
        (r) => r.isReplace && (r.from === 6 || r.from === 12)
      );
      expect(hiddenMarkers.length).toBe(0);
    });

    it('should reveal == markers when cursor sits at the element boundaries', () => {
      for (const pos of [6, 14]) {
        const state = createState('hello ==mark== world', pos);
        const hiddenMarkers = getDecorationRanges(state).filter(
          (r) => r.isReplace && (r.from === 6 || r.from === 12)
        );
        expect(hiddenMarkers.length).toBe(0);
      }
    });

    it('should handle a highlight at the start of the document', () => {
      const state = createState('==lead== rest', 12);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 0, to: 2, isReplace: true })
      );
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 6, to: 8, isReplace: true })
      );
    });

    it('should handle a highlight at the end of the document', () => {
      // "rest ==last==" — element spans 5-13
      const state = createState('rest ==last==', 0);
      const ranges = getDecorationRanges(state);

      const hiddenMarkers = ranges.filter((r) => r.isReplace);
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 5, to: 7, isReplace: true })
      );
      expect(hiddenMarkers).toContainEqual(
        expect.objectContaining({ from: 11, to: 13, isReplace: true })
      );
    });

    it('should not produce highlight decorations for == inside inline code', () => {
      const state = createState('use `a ==b== c` here', 0);
      const ranges = getDecorationRanges(state);

      const highlightRanges = ranges.filter((r) => r.class.includes('cm-md-highlight'));
      expect(highlightRanges).toHaveLength(0);
    });
  });

  describe('multiple inline elements', () => {
    it('should handle bold and italic on the same line', () => {
      const state = createState('**bold** and *italic*', 0);
      const ranges = getDecorationRanges(state);

      const boldRanges = ranges.filter((r) => r.class.includes('bold'));
      const italicRanges = ranges.filter((r) => r.class.includes('italic'));

      expect(boldRanges.length).toBeGreaterThanOrEqual(1);
      expect(italicRanges.length).toBeGreaterThanOrEqual(1);
    });

    it('should only reveal the element under the cursor', () => {
      // Cursor on the bold part (pos 3, inside "bold")
      const state = createState('**bold** and *italic*', 3);
      const ranges = getDecorationRanges(state);

      // Bold markers should NOT be hidden (cursor is there)
      const boldHidden = ranges.filter(
        (r) => r.isReplace && r.from <= 8
      );
      expect(boldHidden.length).toBe(0);

      // Italic markers SHOULD still be hidden (cursor is not there)
      const italicHidden = ranges.filter(
        (r) => r.isReplace && r.from >= 13
      );
      expect(italicHidden.length).toBeGreaterThanOrEqual(1);
    });

    it('should handle bold and highlight on the same line independently', () => {
      // "**bold** and ==mark==" — bold 0-8, highlight 13-21; cursor in bold
      const state = createState('**bold** and ==mark==', 3);
      const ranges = getDecorationRanges(state);

      // Bold markers revealed (cursor is there)
      const boldHidden = ranges.filter((r) => r.isReplace && r.from <= 8);
      expect(boldHidden.length).toBe(0);

      // Highlight markers still hidden
      const highlightHidden = ranges.filter((r) => r.isReplace && r.from >= 13);
      expect(highlightHidden).toContainEqual(
        expect.objectContaining({ from: 13, to: 15, isReplace: true })
      );
      expect(highlightHidden).toContainEqual(
        expect.objectContaining({ from: 19, to: 21, isReplace: true })
      );

      // Both style marks present regardless of cursor
      expect(ranges.filter((r) => r.class.includes('cm-md-bold'))).toContainEqual(
        expect.objectContaining({ from: 2, to: 6 })
      );
      expect(ranges.filter((r) => r.class.includes('cm-md-highlight'))).toContainEqual(
        expect.objectContaining({ from: 15, to: 19 })
      );
    });
  });
});

describe('selection-based marker reveal', () => {
  function createSelState(doc: string, anchor: number, head: number) {
    return EditorState.create({
      doc,
      extensions: [markdown({ extensions: [Strikethrough, Highlight] })],
      selection: { anchor, head },
    });
  }

  it('reveals markers when a selection extends past the bold span', () => {
    const state = createSelState('hello **bold** world', 0, 20);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('reveals markers when a selection partially overlaps the bold span', () => {
    const state = createSelState('hello **bold** world', 0, 10);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('treats reversed selections identically to forward ones', () => {
    const fwd = createSelState('hello **bold** world', 0, 20);
    const rev = createSelState('hello **bold** world', 20, 0);
    expect(getDecorationRanges(rev)).toEqual(getDecorationRanges(fwd));
    expect(getDecorationRanges(rev).filter((r) => r.isReplace)).toHaveLength(0);
  });

  it('keeps markers hidden when a selection does not touch the span', () => {
    const state = createSelState('hello **bold** world', 0, 5);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(2);
  });

  it('reveals == markers when a selection extends past the highlight span', () => {
    const state = createSelState('hello ==mark== world', 0, 20);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('reveals == markers when a selection partially overlaps the highlight span', () => {
    const state = createSelState('hello ==mark== world', 0, 10);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('treats reversed selections over a highlight identically to forward ones', () => {
    const fwd = createSelState('hello ==mark== world', 0, 20);
    const rev = createSelState('hello ==mark== world', 20, 0);
    expect(getDecorationRanges(rev)).toEqual(getDecorationRanges(fwd));
    expect(getDecorationRanges(rev).filter((r) => r.isReplace)).toHaveLength(0);
  });

  it('keeps == markers hidden when a selection does not touch the highlight span', () => {
    const state = createSelState('hello ==mark== world', 0, 5);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(2);
  });
});
