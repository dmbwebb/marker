import { describe, it, expect } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import type { EditorView } from '@codemirror/view';
import {
  indentListItem,
  outdentListItem,
  findLinkUrlAtPos,
  formattingKeyBindings,
  setHeading,
  toggleBold,
  toggleHighlight,
  toggleItalic,
  toggleLinePrefix,
  toggleStrikethrough,
} from '../../src/webview/commands';

function createView(doc: string, cursorPos: number, head = cursorPos): EditorView {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: { anchor: cursorPos, head },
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

describe('markdown editing commands', () => {
  describe('list indentation', () => {
    it('indents the current bullet item with two spaces', () => {
      const view = createView('- parent\n- child', 11);

      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- parent\n  - child');
    });

    it('does not indent the next line when selection ends at that line start', () => {
      const view = createView('- one\n- two', 0, 6);

      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('  - one\n- two');
    });

    it('outdents the current bullet item by one markdown list level', () => {
      const view = createView('- parent\n  - child', 13);

      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- parent\n- child');
    });

    it('does not outdent the next line when selection ends at that line start', () => {
      const view = createView('  - one\n  - two', 0, 8);

      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- one\n  - two');
    });
  });

  describe('line prefix commands', () => {
    it('does not bullet the next line when selection ends at that line start', () => {
      const view = createView('one\ntwo', 0, 4);

      expect(toggleLinePrefix(view, '-', false)).toBe(true);
      expect(view.state.doc.toString()).toBe('- one\ntwo');
    });

    it('does not number the next line when selection ends at that line start', () => {
      const view = createView('one\ntwo', 0, 4);

      expect(toggleLinePrefix(view, '', true)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. one\ntwo');
    });

    it('keeps the caret where it was in the text when making or unmaking a heading', () => {
      const end = createView('Intro', 5);
      setHeading(end, 1);
      expect(end.state.doc.toString()).toBe('# Intro');
      expect(end.state.selection.main.head).toBe(7);

      const middle = createView('## Intro', 5); // "## In|tro"
      setHeading(middle, 2);
      expect(middle.state.doc.toString()).toBe('Intro');
      expect(middle.state.selection.main.head).toBe(2);

      const relevel = createView('### Intro', 9);
      setHeading(relevel, 1);
      expect(relevel.state.doc.toString()).toBe('# Intro');
      expect(relevel.state.selection.main.head).toBe(7);

      const lineStart = createView('### Intro', 0);
      setHeading(lineStart, 1);
      expect(lineStart.state.selection.main.head).toBe(2);
    });

    it('puts the caret after the new marker on an empty line', () => {
      const view = createView('', 0);
      setHeading(view, 2);
      expect(view.state.doc.toString()).toBe('## ');
      expect(view.state.selection.main.head).toBe(3);
    });

    it('removes the bullets of a loose list, leaving its blank lines alone', () => {
      const view = createView('- a\n\n- b', 0, 8);

      expect(toggleLinePrefix(view, '-', false)).toBe(true);
      expect(view.state.doc.toString()).toBe('a\n\nb');
    });

    it('lists paragraphs without turning the blank lines between them into items', () => {
      const bullets = createView('a\n\nb', 0, 4);
      toggleLinePrefix(bullets, '-', false);
      expect(bullets.state.doc.toString()).toBe('- a\n\n- b');

      const numbers = createView('a\n\nb\n\nc', 0, 7);
      toggleLinePrefix(numbers, '', true);
      expect(numbers.state.doc.toString()).toBe('1. a\n\n2. b\n\n3. c');
    });

    it('still starts a list on an empty line', () => {
      const view = createView('a\n\nb', 2);

      toggleLinePrefix(view, '-', false);
      expect(view.state.doc.toString()).toBe('a\n- \nb');
    });

    it('puts a caret at the line start after the new marker, so typing goes into the item', () => {
      const bullet = createView('', 0);
      toggleLinePrefix(bullet, '-', false);
      expect(bullet.state.doc.toString()).toBe('- ');
      expect(bullet.state.selection.main.head).toBe(2);

      const numbered = createView('- abc', 0);
      toggleLinePrefix(numbered, '', true);
      expect(numbered.state.doc.toString()).toBe('1. abc');
      expect(numbered.state.selection.main.head).toBe(3);
    });

    it('does not heading-format the next line when selection ends at that line start', () => {
      const view = createView('one\ntwo', 0, 4);

      expect(setHeading(view, 2)).toBe(true);
      expect(view.state.doc.toString()).toBe('## one\ntwo');
    });
  });

  describe('findLinkUrlAtPos', () => {
    function stateAt(doc: string) {
      return EditorState.create({ doc, extensions: [markdown({ extensions: [GFM] })] });
    }

    it('returns the full URL even when it contains parentheses', () => {
      const doc = 'see [wiki](https://en.wikipedia.org/wiki/Toga_(disambiguation)) ok';
      const url = findLinkUrlAtPos(stateAt(doc), doc.indexOf('wiki]') + 1);
      expect(url).toBe('https://en.wikipedia.org/wiki/Toga_(disambiguation)');
    });

    it('returns the URL for a simple link', () => {
      const doc = 'a [x](https://example.com) b';
      const url = findLinkUrlAtPos(stateAt(doc), doc.indexOf('x]') + 1);
      expect(url).toBe('https://example.com');
    });

    it('returns the URL for a bare https autolink', () => {
      const doc = 'Visit https://example.com today';
      expect(findLinkUrlAtPos(stateAt(doc), 10)).toBe('https://example.com');
    });

    it('prepends https:// for scheme-less www autolinks', () => {
      // GFM URL node text is "www.foo.com" — no scheme, trailing "." excluded
      expect(findLinkUrlAtPos(stateAt('see www.foo.com.'), 6)).toBe('https://www.foo.com');
    });

    it('prepends mailto: for bare email autolinks', () => {
      expect(findLinkUrlAtPos(stateAt('mail a@b.com'), 7)).toBe('mailto:a@b.com');
    });

    it('resolves angle autolinks, including clicks on the <> delimiters', () => {
      const doc = 'a <https://x.com> b';
      expect(findLinkUrlAtPos(stateAt(doc), 8)).toBe('https://x.com'); // inside URL
      expect(findLinkUrlAtPos(stateAt(doc), 2)).toBe('https://x.com'); // on the <
    });

    it('returns null for sanitize-rejected angle autolinks', () => {
      expect(findLinkUrlAtPos(stateAt('<javascript:alert(1)> x'), 5)).toBeNull();
      expect(findLinkUrlAtPos(stateAt('<data:text/html,hi> x'), 5)).toBeNull();
    });

    it('returns null for sanitize-rejected explicit links', () => {
      expect(findLinkUrlAtPos(stateAt('[click](javascript:alert(1))'), 2)).toBeNull();
      expect(findLinkUrlAtPos(stateAt('[click](data:text/html,hi)'), 2)).toBeNull();
      expect(findLinkUrlAtPos(stateAt('[click](java\tscript:alert(1))'), 2)).toBeNull();
    });

    it('keeps relative explicit links for the host to resolve', () => {
      const doc = 'see [local note](notes/today.md#section) ok';
      expect(findLinkUrlAtPos(stateAt(doc), doc.indexOf('local'))).toBe('notes/today.md#section');
    });

    it('does not resolve URLs inside inline code', () => {
      expect(findLinkUrlAtPos(stateAt('code `https://example.com` end'), 10)).toBeNull();
    });

    it('opens the link target when the label contains a bare URL inside emphasis', () => {
      // The label's autolinked URL node is wrapped in Emphasis, so a
      // direct-parent check misses the enclosing Link and cmd+click opens
      // the label URL (https://x.com) instead of the target.
      expect(findLinkUrlAtPos(stateAt('see [*https://x.com*](https://y.com) end'), 10)).toBe(
        'https://y.com'
      );
    });
  });

  describe('bold and strikethrough with their markers selected', () => {
    it('removes bold when the selection includes its asterisks', () => {
      const view = createView('make **bold** now', 5, 13);

      expect(toggleBold(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('make bold now');
      expect(view.state.selection.main.from).toBe(5);
      expect(view.state.selection.main.to).toBe(9);
    });

    it('removes strikethrough when the selection includes its tildes', () => {
      const view = createView('~~gone~~', 0, 8);

      expect(toggleStrikethrough(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('gone');
    });

    it('keeps the line break of a triple-clicked line outside the markers', () => {
      const bold = createView('foo\n\nbar', 0, 4);
      toggleBold(bold);
      expect(bold.state.doc.toString()).toBe('**foo**\n\nbar');
      expect(bold.state.selection.main.from).toBe(2);
      expect(bold.state.selection.main.to).toBe(5);

      const unbold = createView('**foo**\nbar', 0, 8);
      toggleBold(unbold);
      expect(unbold.state.doc.toString()).toBe('foo\nbar');
    });

    it('keeps the line break of a triple-clicked line outside italic asterisks', () => {
      const view = createView('foo\n\nbar', 0, 4);
      toggleItalic(view);
      expect(view.state.doc.toString()).toBe('*foo*\n\nbar');
    });

    it('wraps a selection that merely starts and ends with separate bold runs', () => {
      const view = createView('**a** and **b**', 0, 15);

      expect(toggleBold(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('****a** and **b****');
    });
  });

  describe('highlight command', () => {
    it('wraps the selected text in double equals', () => {
      const view = createView('make mark', 5, 9);

      expect(toggleHighlight(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('make ==mark==');
      expect(view.state.selection.main.from).toBe(7);
      expect(view.state.selection.main.to).toBe(11);
    });

    it('removes existing double-equals highlight markers', () => {
      const view = createView('make ==mark==', 7, 11);

      expect(toggleHighlight(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('make mark');
      expect(view.state.selection.main.from).toBe(5);
      expect(view.state.selection.main.to).toBe(9);
    });

    it('inserts an empty == pair around the caret when nothing is selected', () => {
      const view = createView('make ', 5);

      expect(toggleHighlight(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('make ====');
      expect(view.state.selection.main.from).toBe(7);
      expect(view.state.selection.main.to).toBe(7);
    });

    it('wraps a selection at the start of the document', () => {
      const view = createView('mark rest', 0, 4);

      expect(toggleHighlight(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('==mark== rest');
      expect(view.state.selection.main.from).toBe(2);
      expect(view.state.selection.main.to).toBe(6);
    });

    it('wraps a selection at the end of the document', () => {
      const view = createView('rest mark', 5, 9);

      expect(toggleHighlight(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('rest ==mark==');
      expect(view.state.selection.main.from).toBe(7);
      expect(view.state.selection.main.to).toBe(11);
    });

    it('binds Command-Shift-H through the shared formatting keymap', () => {
      const view = createView('make mark', 5, 9);
      const binding = formattingKeyBindings.find((item) => item.key === 'Mod-Shift-h');

      expect(binding).toBeDefined();
      expect(binding?.run?.(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('make ==mark==');
    });
  });
});
