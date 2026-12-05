import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { combineDecorations } from '../../../src/webview/decorations/index';
import { getFrontmatterRange } from '../../../src/webview/decorations/frontmatter';
import { Highlight } from '../../../src/webview/highlight-extension';

function createState(doc: string, cursorPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM, Highlight] })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getDecorationRanges(state: EditorState) {
  const decorations = combineDecorations(state);
  const ranges: { from: number; to: number; class: string; widgetType: string; isReplace: boolean }[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    const cls = spec.class || spec.attributes?.class || '';
    ranges.push({
      from: iter.from,
      to: iter.to,
      class: cls,
      widgetType: spec.widget?.constructor?.name || '',
      isReplace: !cls && !spec.widget,
    });
    iter.next();
  }
  return ranges;
}

describe('combined decorations', () => {
  it('should produce decorations from all modules for a complex document', () => {
    const doc = `# Heading

This has **bold** and *italic* text.

- bullet one
- [ ] checkbox

> blockquote

[link](https://example.com)

\`\`\`js
const x = 1;
\`\`\``;

    const state = createState(doc, doc.length); // cursor at end
    const ranges = getDecorationRanges(state);

    // Should have heading decorations
    const headings = ranges.filter((r) => r.class.includes('h1'));
    expect(headings.length).toBeGreaterThanOrEqual(1);

    // Should have bold decorations
    const bold = ranges.filter((r) => r.class.includes('bold'));
    expect(bold.length).toBeGreaterThanOrEqual(1);

    // Should have italic decorations
    const italic = ranges.filter((r) => r.class.includes('italic'));
    expect(italic.length).toBeGreaterThanOrEqual(1);

    // Should have bullet widget decorations
    const bullets = ranges.filter((r) => r.widgetType === 'BulletWidget');
    expect(bullets.length).toBeGreaterThanOrEqual(1);

    // Should have link decorations
    const links = ranges.filter((r) => r.class.includes('link'));
    expect(links.length).toBeGreaterThanOrEqual(1);

    // Should have blockquote decorations
    const quotes = ranges.filter((r) => r.class.includes('blockquote'));
    expect(quotes.length).toBeGreaterThanOrEqual(1);

    // Should have code block decorations
    const codeBlocks = ranges.filter((r) => r.class.includes('codeblock'));
    expect(codeBlocks.length).toBeGreaterThanOrEqual(1);

    // Should have replace decorations hiding markers (since cursor is at end)
    const hidden = ranges.filter((r) => r.isReplace);
    expect(hidden.length).toBeGreaterThan(0);
  });

  it('should produce decorations in sorted order', () => {
    const doc = '**bold** and *italic* and [link](url)';
    const state = createState(doc, doc.length);
    const ranges = getDecorationRanges(state);

    for (let i = 1; i < ranges.length; i++) {
      const prev = ranges[i - 1];
      const curr = ranges[i];
      expect(
        curr.from > prev.from || (curr.from === prev.from && curr.to >= prev.to),
        `Decoration at index ${i} is out of order: [${prev.from}-${prev.to}] before [${curr.from}-${curr.to}]`
      ).toBe(true);
    }
  });

  it('combines frontmatter, callout, and highlight decorations in one document', () => {
    const doc = [
      '---',
      'title: Test',
      '---',
      '',
      '> [!warning] Watch out',
      '> callout body',
      '',
      'Some ==highlighted== text.',
    ].join('\n');
    const state = createState(doc, doc.length); // cursor at end (in body)
    const ranges = getDecorationRanges(state);

    // Frontmatter: content line class + key mark
    expect(ranges.some((r) => r.class.includes('cm-md-frontmatter-line'))).toBe(true);
    expect(ranges.some((r) => r.class.includes('cm-md-frontmatter-key'))).toBe(true);

    // Callout: assert on line classes (title-widget internals are covered by
    // the callouts tests and are subject to change).
    expect(
      ranges.some(
        (r) => r.class.includes('cm-md-callout') && r.class.includes('cm-md-callout-orange')
      )
    ).toBe(true);
    expect(ranges.some((r) => r.class.includes('cm-md-callout-title-line'))).toBe(true);

    // Highlight content mark from ==highlighted==
    expect(ranges.some((r) => r.class.includes('cm-md-highlight'))).toBe(true);
  });
});

describe('frontmatter suppresses other decoration modules inside its range', () => {
  // Frontmatter is raw line-based YAML display: Lezer mis-parses YAML as
  // markdown (lists, headings, links, emphasis), so combineDecorations must
  // drop every non-frontmatter decoration inside the block. Line layout:
  //   line 1:  0-3   '---'
  //   line 2:  4-9   'tags:'
  //   line 3:  10-15 '  - a'
  //   line 4:  16-21 '  - b'
  //   line 5:  22-31 '# comment'
  //   line 6:  32-56 'link: [t](https://x.com)'
  //   line 7:  57-68 'bold: **b**'
  //   line 8:  69-72 '---'
  //   line 9:  73-73 ''
  //   line 10: 74-92 'body **bold** here'
  const FM_DOC =
    '---\ntags:\n  - a\n  - b\n# comment\nlink: [t](https://x.com)\nbold: **b**\n---\n\nbody **bold** here';

  function decorate() {
    const state = createState(FM_DOC, FM_DOC.length); // cursor in body
    const fm = getFrontmatterRange(state)!;
    const ranges = getDecorationRanges(state);
    return { fm, ranges, inBlock: ranges.filter((r) => r.from < fm.to) };
  }

  it('detects the frontmatter block (sanity)', () => {
    const { fm } = decorate();
    expect(fm).toEqual({ from: 0, to: 72 });
  });

  it('suppresses list widgets and list line decorations inside the block', () => {
    const { inBlock } = decorate();
    expect(inBlock.filter((r) => r.widgetType !== '')).toEqual([]);
    expect(inBlock.filter((r) => r.class.includes('cm-md-list-line'))).toEqual([]);
  });

  it('suppresses heading line classes and # marker hiding inside the block', () => {
    const { inBlock } = decorate();
    expect(inBlock.filter((r) => /cm-md-h\d/.test(r.class))).toEqual([]);
    // The '# ' of the YAML comment (line 5 starts at 22) must stay visible.
    expect(inBlock.filter((r) => r.isReplace && r.from === 22)).toEqual([]);
  });

  it('suppresses link collapsing and inline emphasis marks inside the block', () => {
    const { inBlock } = decorate();
    expect(inBlock.filter((r) => r.class.includes('cm-md-link-text'))).toEqual([]);
    expect(inBlock.filter((r) => r.class.includes('cm-md-bold'))).toEqual([]);
    // The only replaces inside the block are frontmatter's own full-line
    // delimiter hides — no link collapses, no hidden ** markers.
    expect(inBlock.filter((r) => r.isReplace).map((r) => [r.from, r.to])).toEqual([
      [0, 3],
      [69, 72],
    ]);
  });

  it('keeps frontmatter own delimiter replaces, key marks, and line classes', () => {
    const { inBlock } = decorate();
    expect(inBlock.filter((r) => r.isReplace).map((r) => [r.from, r.to])).toEqual([
      [0, 3],
      [69, 72],
    ]);
    const keys = inBlock.filter((r) => r.class.includes('cm-md-frontmatter-key'));
    expect(keys.map((k) => [k.from, k.to])).toEqual([
      [4, 9], // tags:
      [32, 37], // link:
      [57, 62], // bold:
    ]);
    const lines = inBlock.filter((r) => r.class.includes('cm-md-frontmatter-line'));
    expect(lines.map((l) => l.from)).toEqual([4, 10, 16, 22, 32, 57]);
  });

  it('leaves body decorations after the block untouched (positive control)', () => {
    const { fm, ranges } = decorate();
    const body = ranges.filter((r) => r.from >= fm.to);
    // 'body **bold** here' — **bold** spans 79-87, content 81-85.
    const bold = body.filter((r) => r.class.includes('cm-md-bold'));
    expect(bold.map((b) => [b.from, b.to])).toEqual([[81, 85]]);
    expect(body.filter((r) => r.isReplace).map((r) => [r.from, r.to])).toEqual([
      [79, 81],
      [85, 87],
    ]);
  });
});
