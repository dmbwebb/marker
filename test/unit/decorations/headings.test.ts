import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { getHeadingDecorations } from '../../../src/webview/decorations/headings';

function createState(doc: string, cursorPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown()],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getDecorationRanges(state: EditorState) {
  const decorations = getHeadingDecorations(state);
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

describe('heading decorations', () => {
  it('should hide # marker and space for h1 when cursor is outside', () => {
    const state = createState('# Hello\nsome text', 10); // cursor on "some text"
    const ranges = getDecorationRanges(state);

    // Should replace "# " (positions 0-2)
    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden).toContainEqual(
      expect.objectContaining({ from: 0, to: 2 })
    );
  });

  it('should apply h1 line decoration', () => {
    const state = createState('# Hello\nsome text', 10);
    const ranges = getDecorationRanges(state);

    // Should have an h1 style on the heading content
    const h1 = ranges.filter((r) => r.class.includes('h1'));
    expect(h1.length).toBeGreaterThanOrEqual(1);
  });

  it('should hide ## marker for h2', () => {
    const state = createState('## Subheading\ntext', 15);
    const ranges = getDecorationRanges(state);

    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden).toContainEqual(
      expect.objectContaining({ from: 0, to: 3 }) // "## "
    );
  });

  it('should apply correct heading level class', () => {
    const state = createState('### Third Level', 0); // cursor ON the heading
    const ranges = getDecorationRanges(state);

    const h3 = ranges.filter((r) => r.class.includes('h3'));
    expect(h3.length).toBeGreaterThanOrEqual(1);
  });

  it('should reveal # markers when cursor is on the heading line', () => {
    const state = createState('# Hello\nsome text', 4); // cursor on "llo"
    const ranges = getDecorationRanges(state);

    // Should NOT hide # marker when cursor is on the heading line
    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden.length).toBe(0);
  });

  it('should handle multiple headings', () => {
    const doc = '# First\n## Second\n### Third';
    const state = createState(doc, 0); // cursor on first heading

    const ranges = getDecorationRanges(state);

    // First heading markers should be visible (cursor there)
    // Second and third heading markers should be hidden
    const hidden = ranges.filter((r) => r.isReplace);

    // ## (positions 8-11) and ### (positions 18-22) should be hidden
    expect(hidden.length).toBeGreaterThanOrEqual(2);
  });

  it('should support h1 through h6', () => {
    for (let level = 1; level <= 6; level++) {
      const prefix = '#'.repeat(level) + ' ';
      const doc = `${prefix}Heading ${level}`;
      const state = createState(doc, doc.length); // cursor at end
      const ranges = getDecorationRanges(state);

      const headingClass = ranges.filter((r) => r.class.includes(`h${level}`));
      expect(headingClass.length, `h${level} should have decoration`).toBeGreaterThanOrEqual(1);
    }
  });

  it('should not hide the newline after a hash-only heading (empty heading)', () => {
    // "#" alone is a valid empty ATX H1. The marker hide range must be [0,1],
    // NOT [0,2] which would eat the line break and merge with the next line.
    const state = createState('#\nbody', 3); // cursor on "body"
    const ranges = getDecorationRanges(state);

    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden).toContainEqual(expect.objectContaining({ from: 0, to: 1 }));
    // Must never extend across the newline at position 1.
    expect(hidden.every((r) => r.to <= 1)).toBe(true);
  });

  it('should hide all spaces between the hashes and the heading text', () => {
    // Two spaces after "##" — the rendered heading should not show leading
    // spaces, so "##  " (positions 0-4) is hidden, leaving "Title".
    const state = createState('##  Title\nbody', 12); // cursor on "body"
    const ranges = getDecorationRanges(state);

    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden).toContainEqual(expect.objectContaining({ from: 0, to: 4 }));
  });
});

describe('selection-based marker reveal', () => {
  function createSelState(doc: string, anchor: number, head: number) {
    return EditorState.create({ doc, extensions: [markdown()], selection: { anchor, head } });
  }

  it('reveals # when a forward selection starting on the heading line ends elsewhere', () => {
    const state = createSelState('# Title\nbody line', 2, 12);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('treats forward and reversed selections identically', () => {
    const fwd = createSelState('# Title\nbody line', 2, 12);
    const rev = createSelState('# Title\nbody line', 12, 2);
    expect(getDecorationRanges(fwd)).toEqual(getDecorationRanges(rev));
    expect(getDecorationRanges(fwd).filter((r) => r.isReplace)).toHaveLength(0);
  });

  it('keeps # hidden when the selection stays off the heading line', () => {
    const state = createSelState('# Title\nbody line', 9, 14);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(1);
  });
});
