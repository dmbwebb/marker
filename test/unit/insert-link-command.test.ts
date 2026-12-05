import { describe, it, expect } from 'vitest';
import { EditorState, EditorSelection, type TransactionSpec } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { formattingKeyBindings, insertLink } from '../../src/webview/commands';

function createView(doc: string, from: number, to = from): EditorView {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: { anchor: from, head: to },
  });

  return {
    get state(): EditorState {
      return state;
    },
    dispatch(...specs: TransactionSpec[]): void {
      state = state.update(...specs).state;
    },
  } as unknown as EditorView;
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

describe('insert link command', () => {
  describe('empty selection', () => {
    it('inserts []() with the caret inside the brackets', () => {
      const view = createView('see  here', 4);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('see []() here');
      // Caret between [ and ]
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.from).toBe(5);
    });

    it('works in an empty document', () => {
      const view = createView('', 0);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('[]()');
      expect(view.state.selection.main.from).toBe(1);
    });

    it('works at the end of the document', () => {
      const view = createView('see ', 4);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('see []()');
      expect(view.state.selection.main.from).toBe(5);
    });
  });

  describe('text selection', () => {
    it('wraps the selection as [text]() with the caret inside the parens', () => {
      const view = createView('visit my site now', 6, 13);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('visit [my site]() now');
      // Caret between ( and )
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.from).toBe(16);
    });

    it('wraps a selection at the start of the document', () => {
      const view = createView('site here', 0, 4);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('[site]() here');
      expect(view.state.selection.main.from).toBe(7);
    });

    it('wraps a selection at the end of the document', () => {
      const view = createView('go to site', 6, 10);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('go to [site]()');
      expect(view.state.selection.main.from).toBe(13);
    });

    it('leaves the line break of a triple-clicked line outside the link', () => {
      const view = createView('foo\n\nbar', 0, 4);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('[foo]()\n\nbar');
      expect(view.state.selection.main.from).toBe(6);
    });

    it('uses the main range when multiple ranges are selected', () => {
      let state = EditorState.create({
        doc: 'one two three',
        extensions: [markdown({ extensions: [GFM] })],
        selection: EditorSelection.create(
          [EditorSelection.range(0, 3), EditorSelection.range(4, 7)],
          1
        ),
      });
      const view = {
        get state(): EditorState {
          return state;
        },
        dispatch(...specs: TransactionSpec[]): void {
          state = state.update(...specs).state;
        },
      } as unknown as EditorView;

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('one [two]() three');
    });
  });

  describe('URL selection', () => {
    it('inserts [](url) with the caret inside the brackets for an http URL', () => {
      const doc = 'go http://example.com now';
      const view = createView(doc, 3, 21);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('go [](http://example.com) now');
      // Caret between [ and ]
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.from).toBe(4);
    });

    it('inserts [](url) for an https URL with a path and query', () => {
      const url = 'https://example.com/a/b?q=1';
      const doc = `see ${url} ok`;
      const view = createView(doc, 4, 4 + url.length);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(`see [](${url}) ok`);
      expect(view.state.selection.main.from).toBe(5);
    });

    it('treats a selection with a trailing space as plain text, not a URL', () => {
      const doc = 'see https://example.com  ok';
      // Selection includes the trailing space → contains whitespace → not a bare URL
      const view = createView(doc, 4, 24);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('see [https://example.com ]() ok');
    });

    it('treats non-http schemes as plain text', () => {
      const doc = 'run ftp://example.com now';
      const view = createView(doc, 4, 21);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('run [ftp://example.com]() now');
    });

    it('treats text merely containing a URL as plain text', () => {
      const doc = 'see https://a.com please';
      // Selection 'see https://a.com' does not match ^https?://\S+$
      const view = createView(doc, 0, 17);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('[see https://a.com]() please');
    });

    it('percent-encodes an unbalanced ) in the selected URL so the link parses fully', () => {
      // Raw, ')' at depth 0 would close the destination early and leak "b)"
      // outside the Link node, truncating the cmd+click target.
      const doc = 'go https://x.com/a)b now';
      const view = createView(doc, 3, 20);

      expect(insertLink(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe('go [](https://x.com/a%29b) now');
      expect(parseFirstLink(out)).toEqual({
        from: 3,
        to: 3 + '[](https://x.com/a%29b)'.length,
        url: 'https://x.com/a%29b',
      });
      // Caret still lands inside the brackets
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.from).toBe(4);
    });

    it('percent-encodes an unbalanced ( in the selected URL', () => {
      const doc = 'go https://x.com/a(b now';
      const view = createView(doc, 3, 20);

      expect(insertLink(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe('go [](https://x.com/a%28b) now');
      expect(parseFirstLink(out)).toEqual({
        from: 3,
        to: 3 + '[](https://x.com/a%28b)'.length,
        url: 'https://x.com/a%28b',
      });
    });

    it('keeps balanced parens unencoded in the selected URL (disambiguation regression)', () => {
      const url = 'https://en.wikipedia.org/wiki/Toga_(disambiguation)';
      const doc = `see ${url} ok`;
      const view = createView(doc, 4, 4 + url.length);

      expect(insertLink(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(`see [](${url}) ok`);
      expect(parseFirstLink(view.state.doc.toString())?.url).toBe(url);
    });
  });

  it('binds Command-K through the shared formatting keymap', () => {
    const view = createView('visit site now', 6, 10);
    const binding = formattingKeyBindings.find((item) => item.key === 'Mod-k');

    expect(binding).toBeDefined();
    expect(binding?.run?.(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('visit [site]() now');
  });
});
