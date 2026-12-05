import { describe, it, expect } from 'vitest';
import { EditorState, EditorSelection } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import {
  isBareUrl,
  shouldWrapSelectionAsLink,
  wrapSelectionWithLink,
  encodeLinkDestination,
} from '../../src/webview/core';

function createState(doc: string, anchor: number, head?: number): EditorState {
  return EditorState.create({
    doc,
    selection: head !== undefined ? EditorSelection.range(anchor, head) : EditorSelection.cursor(anchor),
    extensions: [markdown({ extensions: [GFM] })],
  });
}

/** Parses `doc` and returns the first Link node's span and URL child text. */
function parseFirstLink(doc: string): { from: number; to: number; url: string } | null {
  const state = EditorState.create({ doc, extensions: [markdown({ extensions: [GFM] })] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  let found: { from: number; to: number; url: string } | null = null;
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Link' && !found) {
        const urlNode = node.node.getChild('URL');
        found = {
          from: node.from,
          to: node.to,
          url: urlNode ? doc.slice(urlNode.from, urlNode.to) : '',
        };
      }
    },
  });
  return found;
}

describe('isBareUrl', () => {
  it('accepts plain http and https URLs', () => {
    expect(isBareUrl('https://example.com')).toBe(true);
    expect(isBareUrl('http://example.com/path?q=1')).toBe(true);
  });

  it('accepts URLs with surrounding whitespace (trimmed)', () => {
    expect(isBareUrl('  https://example.com  ')).toBe(true);
    expect(isBareUrl('https://example.com\n')).toBe(true);
  });

  it('accepts URLs containing parens and fragments', () => {
    expect(isBareUrl('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe(true);
    expect(isBareUrl('https://example.com/a#frag')).toBe(true);
  });

  it('rejects non-URL text', () => {
    expect(isBareUrl('hello world')).toBe(false);
    expect(isBareUrl('')).toBe(false);
    expect(isBareUrl('   ')).toBe(false);
  });

  it('rejects URLs with trailing prose or inner whitespace', () => {
    expect(isBareUrl('https://example.com is great')).toBe(false);
    expect(isBareUrl('see https://example.com')).toBe(false);
  });

  it('rejects multiple URLs', () => {
    expect(isBareUrl('https://a.com\nhttps://b.com')).toBe(false);
  });

  it('rejects non-http(s) schemes and bare domains', () => {
    expect(isBareUrl('ftp://example.com')).toBe(false);
    expect(isBareUrl('mailto:a@b.com')).toBe(false);
    expect(isBareUrl('www.example.com')).toBe(false);
    expect(isBareUrl('https://')).toBe(false);
  });
});

describe('shouldWrapSelectionAsLink', () => {
  const URL = 'https://example.com';

  it('wraps a word selection in a plain paragraph', () => {
    // "some text here" with "text" selected
    const state = createState('some text here', 5, 9);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(true);
  });

  it('rejects an empty selection', () => {
    const state = createState('some text here', 5);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects an empty document', () => {
    const state = createState('', 0);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects non-URL pasted text', () => {
    const state = createState('some text here', 5, 9);
    expect(shouldWrapSelectionAsLink(state, 'not a url')).toBe(false);
  });

  it('trims pasted whitespace before matching', () => {
    const state = createState('some text here', 5, 9);
    expect(shouldWrapSelectionAsLink(state, '  https://example.com\n')).toBe(true);
  });

  it('rejects a selection inside inline code', () => {
    // "see `code here` ok" — select "code" inside the backticks
    const state = createState('see `code here` ok', 5, 9);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection partially overlapping inline code', () => {
    // Select from "see" into the inline code span
    const state = createState('see `code here` ok', 0, 7);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection inside a fenced code block', () => {
    // "```\ncode\n```" — select "code" (positions 4–8)
    const state = createState('```\ncode\n```', 4, 8);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection spanning an existing link', () => {
    // "a [link](https://x.com) b" — Link spans 2–23
    const state = createState('a [link](https://x.com) b', 0, 24);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection of link text inside an existing link', () => {
    // Select "link" inside [link](...)
    const state = createState('a [link](https://x.com) b', 3, 7);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection overlapping an image', () => {
    // "![img](pic.png)" — Image spans 0–15
    const state = createState('![img](pic.png)', 2, 5);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection over a GFM autolinked bare URL', () => {
    // "visit https://example.com now" — URL node spans 6–25
    const state = createState('visit https://example.com now', 6, 25);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('allows a selection that merely touches a link boundary', () => {
    // Select "a " (0–2); the Link starts exactly at 2 — touching, not overlapping
    const state = createState('a [link](https://x.com) b', 0, 2);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(true);
  });

  it('allows a selection over emphasized text', () => {
    // Wrapping styled text is fine — only code/links/images are excluded
    const state = createState('plain *em* text', 6, 10);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(true);
  });

  it('allows a multi-line selection within a paragraph', () => {
    const state = createState('foo\nbar', 0, 7);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(true);
  });

  it('rejects a selection spanning a blank line', () => {
    // CommonMark link labels may not contain blank lines —
    // [para1\n\npara2](url) renders as broken literal text.
    const state = createState('para1\n\npara2', 0, 12);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection spanning a whitespace-only blank line', () => {
    const state = createState('para1\n \t\npara2', 0, 14);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('rejects a selection of a YAML value inside frontmatter', () => {
    // '---\nkey: value\n---\n\nbody text here' — "value" spans 9–14.
    // Wrapping it as [value](url) would corrupt the frontmatter block.
    const state = createState('---\nkey: value\n---\n\nbody text here', 9, 14);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(false);
  });

  it('allows a selection in the body below frontmatter', () => {
    // "body" spans 20–24, entirely after the frontmatter block (0–18)
    const state = createState('---\nkey: value\n---\n\nbody text here', 20, 24);
    expect(shouldWrapSelectionAsLink(state, URL)).toBe(true);
  });

  it('allows a selection at document start and end', () => {
    const start = createState('word more', 0, 4);
    expect(shouldWrapSelectionAsLink(start, URL)).toBe(true);
    const end = createState('more word', 5, 9);
    expect(shouldWrapSelectionAsLink(end, URL)).toBe(true);
  });
});

describe('wrapSelectionWithLink', () => {
  function applyWrap(doc: string, from: number, to: number, url: string): EditorState {
    const state = createState(doc, from, to);
    return state.update(wrapSelectionWithLink(state, url)).state;
  }

  it('replaces the selection with [text](url)', () => {
    const result = applyWrap('some text here', 5, 9, 'https://example.com');
    expect(result.doc.toString()).toBe('some [text](https://example.com) here');
  });

  it('places the caret after the closing paren', () => {
    const result = applyWrap('some text here', 5, 9, 'https://example.com');
    // 5 + '[text](https://example.com)'.length
    expect(result.selection.main.head).toBe(5 + '[text](https://example.com)'.length);
    expect(result.selection.main.empty).toBe(true);
  });

  it('wraps a multi-line selection', () => {
    const result = applyWrap('foo\nbar', 0, 7, 'https://x.com');
    expect(result.doc.toString()).toBe('[foo\nbar](https://x.com)');
  });

  it('leaves the line break of a triple-clicked line outside the link', () => {
    // Triple-click selects the line and its line break; wrapping that took
    // the blank line between paragraphs and merged them.
    const result = applyWrap('foo\n\nbar', 0, 4, 'https://x.com');
    expect(result.doc.toString()).toBe('[foo](https://x.com)\n\nbar');
    expect(result.selection.main.head).toBe('[foo](https://x.com)'.length);
  });

  it('wraps a selection at document start', () => {
    const result = applyWrap('word more', 0, 4, 'https://x.com');
    expect(result.doc.toString()).toBe('[word](https://x.com) more');
  });

  it('wraps a selection at document end', () => {
    const result = applyWrap('more word', 5, 9, 'https://x.com');
    expect(result.doc.toString()).toBe('more [word](https://x.com)');
    expect(result.selection.main.head).toBe(result.doc.length);
  });

  it('percent-encodes an unbalanced ) so the link parses fully', () => {
    // Raw, ')' at depth 0 would close the destination early: the URL node
    // truncates to https://x.com/a and "b)" leaks outside the Link node.
    const result = applyWrap('some text here', 5, 9, 'https://x.com/a)b');
    const doc = result.doc.toString();
    expect(doc).toBe('some [text](https://x.com/a%29b) here');
    expect(parseFirstLink(doc)).toEqual({
      from: 5,
      to: 5 + '[text](https://x.com/a%29b)'.length,
      url: 'https://x.com/a%29b',
    });
  });

  it('percent-encodes an unbalanced ( so the link parses fully', () => {
    const result = applyWrap('some text here', 5, 9, 'https://x.com/a(b');
    const doc = result.doc.toString();
    expect(doc).toBe('some [text](https://x.com/a%28b) here');
    expect(parseFirstLink(doc)).toEqual({
      from: 5,
      to: 5 + '[text](https://x.com/a%28b)'.length,
      url: 'https://x.com/a%28b',
    });
  });

  it('keeps balanced parens unencoded (Wikipedia-style disambiguation URLs)', () => {
    const url = 'https://en.wikipedia.org/wiki/Toga_(disambiguation)';
    const result = applyWrap('some text here', 5, 9, url);
    const doc = result.doc.toString();
    expect(doc).toBe(`some [text](${url}) here`);
    expect(parseFirstLink(doc)?.url).toBe(url);
  });
});

describe('encodeLinkDestination', () => {
  it('keeps balanced parens readable', () => {
    const url = 'https://en.wikipedia.org/wiki/Toga_(disambiguation)';
    expect(encodeLinkDestination(url)).toBe(url);
  });

  it('keeps paren-free URLs untouched', () => {
    expect(encodeLinkDestination('https://example.com/a?q=1')).toBe('https://example.com/a?q=1');
  });

  it('percent-encodes all parens when a ) is unbalanced', () => {
    expect(encodeLinkDestination('https://x.com/a)b')).toBe('https://x.com/a%29b');
  });

  it('percent-encodes all parens when a ( is unbalanced', () => {
    expect(encodeLinkDestination('https://x.com/a(b')).toBe('https://x.com/a%28b');
  });

  it('percent-encodes when a ) precedes its (', () => {
    // Depth goes negative at the first ) even though counts balance overall.
    expect(encodeLinkDestination('https://x.com/a)b(c')).toBe('https://x.com/a%29b%28c');
  });
});
