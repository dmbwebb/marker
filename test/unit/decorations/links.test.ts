import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { syntaxTree } from '@codemirror/language';
import {
  getLinkDecorations,
  resolveImageUrl,
  resolveAutolinkUrl,
} from '../../../src/webview/decorations/links';

interface DecorationSpec {
  class?: string;
  attributes?: { class?: string };
  widget?: unknown;
}

interface DecorationSpecRange {
  from: number;
  to: number;
  spec: DecorationSpec;
}

interface DecorationRange {
  from: number;
  to: number;
  class: string;
  isReplace: boolean;
}

// GFM matches production (core.ts) — bare autolinks (https://…, www.…, email)
// only parse with the GFM extension; [text](url) links parse identically.
function createState(doc: string, cursorPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function createSelState(doc: string, anchor: number, head: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: { anchor, head },
  });
}

function getDecorationSpecs(state: EditorState): DecorationSpecRange[] {
  const decorations = getLinkDecorations(state);
  const ranges: DecorationSpecRange[] = [];
  const iter = decorations.iter();

  while (iter.value) {
    ranges.push({
      from: iter.from,
      to: iter.to,
      spec: iter.value.spec as DecorationSpec,
    });
    iter.next();
  }

  return ranges;
}

function getDecorationRanges(state: EditorState): DecorationRange[] {
  return getDecorationSpecs(state).map(({ from, to, spec }) => {
    const cls = spec.class || spec.attributes?.class || '';
    return {
      from,
      to,
      class: cls,
      isReplace: !cls && !spec.widget,
    };
  });
}

describe('link decorations', () => {
  describe('[text](url) links', () => {
    it('should hide [ and ](url) when cursor is outside, showing just link text', () => {
      const doc = 'click [here](https://example.com) now';
      const state = createState(doc, 0); // cursor at start
      const ranges = getDecorationRanges(state);

      // Should replace "[" at position 6
      const hidden = ranges.filter((r) => r.isReplace);
      expect(hidden.length).toBeGreaterThanOrEqual(2); // [ and ](url)

      // Should style the link text "here"
      const linkText = ranges.filter((r) => r.class.includes('link'));
      expect(linkText.length).toBeGreaterThanOrEqual(1);
    });

    it('should style the link text as a link', () => {
      const doc = 'click [here](https://example.com) now';
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);

      const linkText = ranges.filter((r) => r.class.includes('link-text'));
      expect(linkText).toContainEqual(
        expect.objectContaining({ from: 7, to: 11 }) // "here"
      );
    });

    it('should reveal full syntax when cursor is inside the link', () => {
      const doc = 'click [here](https://example.com) now';
      const state = createState(doc, 8); // cursor on "er" in "here"
      const ranges = getDecorationRanges(state);

      // No replace decorations for this link
      const hidden = ranges.filter((r) => r.isReplace);
      expect(hidden.length).toBe(0);
    });

    it('should reveal full syntax when cursor is in the URL part', () => {
      const doc = 'click [here](https://example.com) now';
      const state = createState(doc, 20); // cursor inside URL
      const ranges = getDecorationRanges(state);

      const hidden = ranges.filter((r) => r.isReplace);
      expect(hidden.length).toBe(0);
    });
  });

  describe('image ![alt](src)', () => {
    it('should resolve image paths relative to the markdown file directory', () => {
      const baseUri =
        'file:///Users/me/Documents/research/survey_project/outputs/reports/';
      const src = '../figures/district_maps/total_schools.png';
      const expectedUrl =
        'file:///Users/me/Documents/research/survey_project/outputs/figures/district_maps/total_schools.png';

      expect(resolveImageUrl(src, baseUri)).toBe(expectedUrl);
    });

    it('should encode spaces when resolving local relative image paths', () => {
      expect(resolveImageUrl('figures/my plot.png', 'file:///tmp/report dir/')).toBe(
        'file:///tmp/report%20dir/figures/my%20plot.png'
      );
    });

    it('should replace image with widget when cursor is outside', () => {
      const doc = 'look ![photo](image.png) here';
      const state = createState(doc, 0);
      const ranges = getDecorationSpecs(state);

      // Should have a replace decoration spanning the full image syntax
      const replaces = ranges.filter((r) => r.spec.widget);
      expect(replaces.length).toBe(1);
      expect(replaces[0].from).toBe(5); // start of ![
      expect(replaces[0].to).toBe(24); // end of )

      // No hidden marks — the replace widget handles everything
      const hidden = ranges.filter((r) => r.spec.class?.includes('hidden'));
      expect(hidden.length).toBe(0);
    });

    it('should reveal full syntax when cursor is on the image', () => {
      const doc = 'look ![photo](image.png) here';
      const state = createState(doc, 8); // cursor inside "photo"
      const ranges = getDecorationRanges(state);

      // No replace widget — raw markdown shown
      const hidden = ranges.filter((r) => r.isReplace);
      expect(hidden.length).toBe(0);

      // But image-text styling should be applied
      const imageText = ranges.filter((r) => r.class.includes('image-text'));
      expect(imageText.length).toBe(1);
    });

    it('should keep a rendered image widget above editable markdown when cursor is on the image', () => {
      const doc = 'look ![photo](image.png) here';
      const state = createState(doc, 8); // cursor inside "photo"
      const ranges = getDecorationSpecs(state);

      const widgets = ranges.filter((r) => r.spec.widget);
      expect(widgets.length).toBe(1);
      expect(widgets[0].from).toBe(5);
      expect(widgets[0].to).toBe(5);

      // The markdown itself should remain visible and editable while active.
      const hidden = ranges.filter((r) => !r.spec.class && !r.spec.widget);
      expect(hidden.length).toBe(0);
    });
  });

  describe('labels containing brackets', () => {
    it('extracts the full image alt text when the alt contains an inner ]', () => {
      // "![alt [x]](img.png)" — the alt text is "alt [x]"; the styled image-text
      // mark must extend to the label-closing ] (pos 9), not the inner one (pos 8).
      const doc = '![alt [x]](img.png) tail';
      const state = createState(doc, 4); // cursor inside "alt" → raw markdown shown
      const ranges = getDecorationRanges(state);

      const imageText = ranges.filter((r) => r.class.includes('image-text'));
      expect(imageText).toContainEqual(expect.objectContaining({ from: 2, to: 9 }));
    });
  });

  describe('multiple links', () => {
    it('should only reveal the link under the cursor', () => {
      const doc = '[one](a.com) and [two](b.com)';
      const state = createState(doc, 2); // cursor in "one"
      const ranges = getDecorationRanges(state);

      // First link should have NO replace decorations (cursor is there)
      // Second link should have replace decorations
      const hidden = ranges.filter((r) => r.isReplace);

      // Only the second link's syntax should be hidden
      const secondLinkHidden = hidden.filter((r) => r.from >= 17);
      expect(secondLinkHidden.length).toBeGreaterThanOrEqual(1);

      // First link should NOT be hidden
      const firstLinkHidden = hidden.filter((r) => r.from < 13);
      expect(firstLinkHidden.length).toBe(0);
    });
  });
});

describe('linked images (README badges)', () => {
  it('builds decorations for [![alt](img)](url) instead of throwing', () => {
    const doc = 'Badge [![build](https://x.test/b.svg)](https://x.test) end';
    for (const pos of [0, doc.indexOf('build'), doc.length]) {
      expect(() => getDecorationSpecs(createState(doc, pos))).not.toThrow();
    }
    const specs = getDecorationSpecs(createState(doc, 0));
    expect(specs.some(({ spec }) => spec.widget)).toBe(true);
  });
});

describe('image sources', () => {
  /** The URL the image widget points its <img> at ('url' mode). */
  function imageSrc(doc: string): string {
    const widget = getDecorationSpecs(createState(doc, doc.length)).find(({ spec }) => spec.widget)!.spec.widget;
    return (widget as unknown as { src: string }).src;
  }

  it('loads an image that has a title from its destination alone', () => {
    expect(imageSrc('![Chart](images/chart.png "Weekly visits")\n\nx')).toBe('images/chart.png');
  });

  it('loads an image written with an angle-bracket destination', () => {
    expect(imageSrc('![Chart](<images/my chart.png>)\n\nx')).toBe('images/my chart.png');
  });
});

describe('selection-based syntax reveal', () => {
  it('reveals [ and ](url) when a selection overlaps the link from outside', () => {
    const state = createSelState('see [text](https://e.com) end', 0, 27);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(0);
  });

  it('treats reversed selections identically to forward ones', () => {
    const fwd = createSelState('see [text](https://e.com) end', 0, 27);
    const rev = createSelState('see [text](https://e.com) end', 27, 0);
    expect(getDecorationRanges(rev)).toEqual(getDecorationRanges(fwd));
  });

  it('keeps link syntax hidden when the selection does not touch the link', () => {
    const state = createSelState('see [text](https://e.com) end', 0, 3);
    const hidden = getDecorationRanges(state).filter((r) => r.isReplace);
    expect(hidden).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Autolinks (GFM bare URLs/emails + CommonMark <angle-bracket> autolinks)
// ---------------------------------------------------------------------------

describe('autolink discovery (parser facts)', () => {
  // Documents the exact Lezer tree shapes the decoration code relies on, so
  // node names/positions are facts, not guesses.
  function treeNodes(doc: string): string[] {
    const state = createState(doc);
    const nodes: string[] = [];
    syntaxTree(state).iterate({
      enter(node) {
        nodes.push(`${node.name}[${node.from},${node.to}]`);
      },
    });
    return nodes;
  }

  it('parses a bare https URL as a plain URL node (no Autolink wrapper)', () => {
    const nodes = treeNodes('Visit https://example.com today');
    expect(nodes).toContain('URL[6,25]');
    expect(nodes.some((n) => n.startsWith('Autolink'))).toBe(false);
  });

  it('parses an angle autolink as Autolink > LinkMark + URL + LinkMark', () => {
    const nodes = treeNodes('a <https://x.com> b');
    expect(nodes).toEqual(
      expect.arrayContaining(['Autolink[2,17]', 'LinkMark[2,3]', 'URL[3,16]', 'LinkMark[16,17]'])
    );
  });

  it('www autolink URL text has no scheme and excludes trailing punctuation', () => {
    const doc = 'see www.foo.com.';
    expect(treeNodes(doc)).toContain('URL[4,15]');
    expect(doc.slice(4, 15)).toBe('www.foo.com'); // no https://, trailing "." dropped
  });

  it('email autolink URL text has no mailto: scheme', () => {
    const doc = 'mail a@b.com';
    expect(treeNodes(doc)).toContain('URL[5,12]');
    expect(doc.slice(5, 12)).toBe('a@b.com');
  });

  it('an unterminated <url falls back to a bare URL node (the < stays text)', () => {
    const nodes = treeNodes('<https://x.com');
    expect(nodes.some((n) => n.startsWith('Autolink'))).toBe(false);
    expect(nodes).toContain('URL[1,14]');
  });

  it('parses a URL nested via emphasis in a link label as URL under Emphasis under Link', () => {
    // The label URL's direct parent is Emphasis, not Link — only an ancestor
    // walk can tell it apart from a genuinely bare autolink.
    const nodes = treeNodes('[*https://x.com*](https://y.com)');
    expect(nodes).toEqual(
      expect.arrayContaining(['Link[0,32]', 'Emphasis[1,16]', 'URL[2,15]', 'URL[18,31]'])
    );
  });

  it('produces no URL nodes inside inline or fenced code', () => {
    expect(treeNodes('code `https://example.com` end').some((n) => n.startsWith('URL'))).toBe(
      false
    );
    expect(treeNodes('```\nhttps://fenced.com\n```').some((n) => n.startsWith('URL'))).toBe(false);
  });
});

describe('autolink decorations', () => {
  describe('bare URLs', () => {
    it('styles a bare https URL as a link at its exact positions', () => {
      const ranges = getDecorationRanges(createState('Visit https://example.com today', 0));
      expect(ranges).toEqual([{ from: 6, to: 25, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('styles a www URL, excluding trailing punctuation', () => {
      // GFM trailing-punctuation rules drop the final "." from the URL node.
      const ranges = getDecorationRanges(createState('see www.foo.com.', 0));
      expect(ranges).toEqual([{ from: 4, to: 15, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('styles a bare email address', () => {
      const ranges = getDecorationRanges(createState('mail a@b.com', 0));
      expect(ranges).toEqual([{ from: 5, to: 12, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('keeps the style when the cursor is inside (nothing to hide or reveal)', () => {
      const ranges = getDecorationRanges(createState('Visit https://example.com today', 10));
      expect(ranges).toEqual([{ from: 6, to: 25, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('excludes a trailing dot but keeps balanced parentheses (GFM rules)', () => {
      const dotted = getDecorationRanges(
        createState('trailing https://example.com/path. end', 0)
      );
      expect(dotted).toEqual([{ from: 9, to: 33, class: 'cm-md-link-text', isReplace: false }]);

      const wiki = getDecorationRanges(
        createState('paren http://en.wikipedia.org/wiki/X_(Y) end', 0)
      );
      expect(wiki).toEqual([{ from: 6, to: 40, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('decorates a URL spanning the whole document', () => {
      const ranges = getDecorationRanges(createState('http://plain.com', 0));
      expect(ranges).toEqual([{ from: 0, to: 16, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('decorates a URL ending at the document end', () => {
      const ranges = getDecorationRanges(createState('end of doc https://x.co', 0));
      expect(ranges).toEqual([{ from: 11, to: 23, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('decorates URLs inside headings and blockquotes', () => {
      // The heading/quote markers belong to other modules; only the link mark
      // comes from getLinkDecorations.
      const heading = getDecorationRanges(createState('# Heading with https://example.com', 0));
      expect(heading).toContainEqual(
        expect.objectContaining({ from: 15, to: 34, class: 'cm-md-link-text' })
      );

      const quote = getDecorationRanges(createState('> quote www.foo.com', 0));
      expect(quote).toContainEqual(
        expect.objectContaining({ from: 8, to: 19, class: 'cm-md-link-text' })
      );
    });

    it('returns no decorations for an empty document', () => {
      expect(getDecorationRanges(createState('', 0))).toEqual([]);
    });
  });

  describe('angle-bracket autolinks <url>', () => {
    // 'a <https://x.com> b' → Autolink [2,17], URL [3,16]
    const doc = 'a <https://x.com> b';

    it('hides the < > delimiters and styles the URL when the cursor is outside', () => {
      const ranges = getDecorationRanges(createState(doc, 0));
      expect(ranges).toEqual([
        { from: 2, to: 3, class: '', isReplace: true }, // <
        { from: 3, to: 16, class: 'cm-md-link-text', isReplace: false },
        { from: 16, to: 17, class: '', isReplace: true }, // >
      ]);
    });

    it('reveals the delimiters when the cursor is inside the autolink', () => {
      const ranges = getDecorationRanges(createState(doc, 8));
      expect(ranges).toEqual([{ from: 3, to: 16, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('treats the construct boundaries as inside (inclusive reveal zone)', () => {
      for (const pos of [2, 17]) {
        const hidden = getDecorationRanges(createState(doc, pos)).filter((r) => r.isReplace);
        expect(hidden).toHaveLength(0);
      }
    });

    it('reveals delimiters when a non-empty selection touches the autolink', () => {
      const hidden = getDecorationRanges(createSelState(doc, 0, 5)).filter((r) => r.isReplace);
      expect(hidden).toHaveLength(0);
    });

    it('treats reversed selections identically to forward ones', () => {
      const fwd = getDecorationRanges(createSelState(doc, 0, 5));
      const rev = getDecorationRanges(createSelState(doc, 5, 0));
      expect(rev).toEqual(fwd);
    });

    it('keeps delimiters hidden when the selection does not touch the autolink', () => {
      const hidden = getDecorationRanges(createSelState(doc, 0, 1)).filter((r) => r.isReplace);
      expect(hidden).toHaveLength(2);
    });

    it('handles an angle autolink at the document start', () => {
      // '<https://x.com> x' → Autolink [0,15], URL [1,14]; cursor at 16 is outside
      const ranges = getDecorationRanges(createState('<https://x.com> x', 16));
      expect(ranges).toEqual([
        { from: 0, to: 1, class: '', isReplace: true },
        { from: 1, to: 14, class: 'cm-md-link-text', isReplace: false },
        { from: 14, to: 15, class: '', isReplace: true },
      ]);
    });

    it('styles an unterminated <url as a bare autolink with the < left visible', () => {
      // '<https://x.com' — no Autolink node parses; the URL is a bare autolink.
      const ranges = getDecorationRanges(createState('<https://x.com', 0));
      expect(ranges).toEqual([{ from: 1, to: 14, class: 'cm-md-link-text', isReplace: false }]);
    });
  });

  describe('unsafe schemes', () => {
    it('does not decorate javascript: angle autolinks at all', () => {
      const ranges = getDecorationRanges(createState('<javascript:alert(1)> x', 23));
      expect(ranges).toEqual([]);
    });

    it('does not decorate data: angle autolinks at all', () => {
      const ranges = getDecorationRanges(createState('<data:text/html,hi> x', 21));
      expect(ranges).toEqual([]);
    });
  });

  describe('code contexts', () => {
    it('does not decorate URLs inside inline code', () => {
      expect(getDecorationRanges(createState('code `https://example.com` end', 0))).toEqual([]);
    });

    it('does not decorate URLs inside fenced code blocks', () => {
      expect(getDecorationRanges(createState('```\nhttps://fenced.com\n```', 0))).toEqual([]);
    });
  });

  describe('interaction with [text](url) links and images', () => {
    it('does not add an autolink mark to the URL inside a [text](url) link', () => {
      const doc = 'click [here](https://example.com) now';

      // Revealed: only the label mark — the URL child of Link gets no autolink mark.
      const revealed = getDecorationRanges(createState(doc, 8));
      expect(revealed).toEqual([{ from: 7, to: 11, class: 'cm-md-link-text', isReplace: false }]);

      // Collapsed: prefix replace + label mark + suffix replace, nothing over the URL.
      const collapsed = getDecorationRanges(createState(doc, 0));
      expect(collapsed).toEqual([
        { from: 6, to: 7, class: '', isReplace: true },
        { from: 7, to: 11, class: 'cm-md-link-text', isReplace: false },
        { from: 11, to: 33, class: '', isReplace: true },
      ]);
    });

    it('does not add an autolink mark to the URL inside an image', () => {
      const ranges = getDecorationSpecs(
        createState('look ![photo](https://e.com/i.png) here', 0)
      );
      expect(ranges).toHaveLength(1); // just the image widget replace
      expect(ranges[0].spec.widget).toBeTruthy();
    });

    it('does not add an autolink mark to a URL nested in a link label via emphasis', () => {
      // '[*https://x.com*](https://y.com)' — the label URL[2,15] sits under
      // Emphasis under Link, so a direct-parent check misses the Link ancestor.
      const doc = '[*https://x.com*](https://y.com) end';

      // Revealed: only the label mark [1,16] — no extra mark over [2,15].
      const revealed = getDecorationRanges(createState(doc, 5));
      expect(revealed).toEqual([{ from: 1, to: 16, class: 'cm-md-link-text', isReplace: false }]);

      // Collapsed: prefix replace + label mark + suffix replace, nothing else.
      const collapsed = getDecorationRanges(createState(doc, 36));
      expect(collapsed).toEqual([
        { from: 0, to: 1, class: '', isReplace: true },
        { from: 1, to: 16, class: 'cm-md-link-text', isReplace: false },
        { from: 16, to: 32, class: '', isReplace: true },
      ]);
    });

    it('does not add an autolink mark to a URL nested in an image label via emphasis', () => {
      // '![*https://a.com*](https://b.com)' — label URL[3,16] under Emphasis under Image.
      const doc = '![*https://a.com*](https://b.com) end';

      // Revealed: image widget + image-text label mark, no cm-md-link-text mark.
      const revealed = getDecorationRanges(createState(doc, 5));
      expect(revealed.filter((r) => r.class === 'cm-md-link-text')).toEqual([]);
      expect(revealed).toContainEqual(
        expect.objectContaining({ from: 2, to: 17, class: 'cm-md-image-text' })
      );

      // Collapsed: just the image widget replace, no stray autolink mark.
      const collapsed = getDecorationSpecs(createState(doc, 37));
      expect(collapsed).toHaveLength(1);
      expect(collapsed[0].spec.widget).toBeTruthy();
    });

    it('still marks a bare URL inside emphasis outside any link (positive control)', () => {
      // '*https://x.com* end' — URL[1,14] under Emphasis with no Link/Image/
      // Autolink ancestor must keep its autolink mark after the ancestor walk.
      const ranges = getDecorationRanges(createState('*https://x.com* end', 18));
      expect(ranges).toEqual([{ from: 1, to: 14, class: 'cm-md-link-text', isReplace: false }]);
    });

    it('styles the URL in a link reference definition (node-based detection bonus)', () => {
      // '[ref]: https://example.com' → URL [7,26], parent LinkReference. The raw
      // URL is visible text, so link styling (and Cmd+Click) is desirable here.
      const ranges = getDecorationRanges(createState('[ref]: https://example.com', 0));
      expect(ranges).toContainEqual(
        expect.objectContaining({ from: 7, to: 26, class: 'cm-md-link-text' })
      );
    });
  });
});

describe('resolveAutolinkUrl', () => {
  it('returns scheme-ful URLs unchanged', () => {
    expect(resolveAutolinkUrl('https://example.com')).toBe('https://example.com');
    expect(resolveAutolinkUrl('http://plain.com')).toBe('http://plain.com');
  });

  it('prepends https:// to scheme-less www URLs', () => {
    expect(resolveAutolinkUrl('www.foo.com')).toBe('https://www.foo.com');
    expect(resolveAutolinkUrl('WWW.FOO.COM')).toBe('https://WWW.FOO.COM');
  });

  it('prepends mailto: to bare email addresses', () => {
    expect(resolveAutolinkUrl('a@b.com')).toBe('mailto:a@b.com');
  });

  it('keeps an explicit mailto: scheme unchanged', () => {
    expect(resolveAutolinkUrl('mailto:a@b.com')).toBe('mailto:a@b.com');
  });

  it('keeps other safe schemes unchanged', () => {
    expect(resolveAutolinkUrl('ftp://files.example.com')).toBe('ftp://files.example.com');
  });

  it('returns null for unsafe schemes', () => {
    expect(resolveAutolinkUrl('javascript:alert(1)')).toBeNull();
    expect(resolveAutolinkUrl('data:text/html,hi')).toBeNull();
    expect(resolveAutolinkUrl('vbscript:foo')).toBeNull();
    // Scheme smuggling via embedded control chars (sanitize-url strips them)
    expect(resolveAutolinkUrl('java\tscript:alert(1)')).toBeNull();
  });
});
