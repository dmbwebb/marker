import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { undo } from '@codemirror/commands';
import { highlightingFor } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { createEditor, EditorHandle, createPasteFilename } from '../../src/webview/core';
import { baseUriField } from '../../src/webview/decorations/links';

// jsdom doesn't implement Range.getClientRects, which CodeMirror's
// drawSelection measure phase calls for non-empty selections — give it a
// no-op so range-selection tests don't spew measure-cycle errors.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}

describe('createEditor (shared core)', () => {
  let container: HTMLElement;
  let onEdit: ReturnType<typeof vi.fn>;
  let onOpenLink: ReturnType<typeof vi.fn>;
  let editor: EditorHandle;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    onEdit = vi.fn();
    onOpenLink = vi.fn();
  });

  afterEach(() => {
    if (editor) editor.destroy();
    container.remove();
  });

  function makeEditor(content = '# Hello\n\nWorld', baseUri?: string): EditorHandle {
    editor = createEditor({
      parent: container,
      content,
      onEdit,
      onOpenLink,
      baseUri,
    });
    return editor;
  }

  describe('initialization', () => {
    it('creates an editor with initial content', () => {
      makeEditor('# Hello\n\nWorld');
      expect(editor.view.state.doc.toString()).toBe('# Hello\n\nWorld');
    });

    it('creates a CodeMirror DOM element', () => {
      makeEditor();
      expect(container.querySelector('.cm-editor')).toBeTruthy();
    });

    it('sets initial baseUri when provided', () => {
      makeEditor('# Test', 'file:///some/path/');
      expect(editor.view.state.field(baseUriField)).toBe('file:///some/path/');
    });

    it('defaults baseUri to empty string when not provided', () => {
      makeEditor('# Test');
      expect(editor.view.state.field(baseUriField)).toBe('');
    });

    it('handles empty content', () => {
      makeEditor('');
      expect(editor.view.state.doc.toString()).toBe('');
    });
  });

  describe('selection rendering', () => {
    it('does not tint the active line over the selection layer', () => {
      // highlightActiveLine paints .cm-activeLine ON TOP of drawSelection's
      // behind-content selection layer, dimming the selection on the caret's
      // line — so the editor must not enable it.
      makeEditor('line one\nline two');
      expect(container.querySelector('.cm-activeLine')).toBeNull();
    });
  });

  describe('onEdit callback', () => {
    it('fires when content changes via user edit', () => {
      makeEditor('# Hello\n\nWorld');
      editor.view.dispatch({
        changes: { from: 0, to: 7, insert: '# Bye' },
      });
      expect(onEdit).toHaveBeenCalledWith('# Bye\n\nWorld');
    });

    it('fires with full document content', () => {
      makeEditor('line1\nline2');
      editor.view.dispatch({
        changes: { from: 5, to: 5, insert: ' appended' },
      });
      expect(onEdit).toHaveBeenCalledWith('line1 appended\nline2');
    });

    it('fires on each change', () => {
      makeEditor('abc');
      editor.view.dispatch({ changes: { from: 3, to: 3, insert: 'd' } });
      editor.view.dispatch({ changes: { from: 4, to: 4, insert: 'e' } });
      expect(onEdit).toHaveBeenCalledTimes(2);
    });
  });

  describe('updateContent', () => {
    it('applies external changes to the editor', () => {
      makeEditor('# Hello\n\nWorld');
      editor.updateContent('# Changed\n\nWorld');
      expect(editor.view.state.doc.toString()).toBe('# Changed\n\nWorld');
    });

    it('does not fire onEdit for external changes', () => {
      makeEditor('# Hello\n\nWorld');
      editor.updateContent('# Changed\n\nWorld');
      expect(onEdit).not.toHaveBeenCalled();
    });

    it('handles identical content (no-op)', () => {
      makeEditor('# Hello\n\nWorld');
      editor.updateContent('# Hello\n\nWorld');
      expect(editor.view.state.doc.toString()).toBe('# Hello\n\nWorld');
      expect(onEdit).not.toHaveBeenCalled();
    });

    it('normalizes \\r\\n line endings', () => {
      makeEditor('line1\nline2');
      editor.updateContent('line1\r\nline2\r\nline3');
      expect(editor.view.state.doc.toString()).toBe('line1\nline2\nline3');
    });

    it('skips echoed content (content we just sent via onEdit)', () => {
      makeEditor('abc');
      // Simulate a user edit that triggers onEdit
      editor.view.dispatch({ changes: { from: 3, to: 3, insert: 'd' } });
      const editedContent = onEdit.mock.calls[0][0]; // 'abcd'

      // Now "echo" it back (simulating host bouncing our edit back)
      editor.updateContent(editedContent);
      // Content should still be 'abcd' (no double-apply)
      expect(editor.view.state.doc.toString()).toBe('abcd');
    });

    it('does not swallow a later legitimate change equal to a stale sent value', () => {
      // Edit so onEdit records lastSentContent='AX'; then an external change to
      // 'B'; then a genuine external revert to 'AX' must NOT be treated as an
      // echo of the (now stale) sent value.
      makeEditor('A');
      editor.view.dispatch({ changes: { from: 1, to: 1, insert: 'X' } });
      expect(onEdit).toHaveBeenLastCalledWith('AX');

      editor.updateContent('B');
      expect(editor.view.state.doc.toString()).toBe('B');

      editor.updateContent('AX');
      expect(editor.view.state.doc.toString()).toBe('AX');
    });

    it('updates baseUri when provided', () => {
      makeEditor('# Test');
      editor.updateContent('# Test', 'file:///new/path/');
      expect(editor.view.state.field(baseUriField)).toBe('file:///new/path/');
    });

    it('does not change baseUri when not provided', () => {
      makeEditor('# Test', 'file:///original/');
      editor.updateContent('# Changed');
      expect(editor.view.state.field(baseUriField)).toBe('file:///original/');
    });

    it('applies large content replacements', () => {
      makeEditor('a\nb\nc\nd\ne');
      editor.updateContent('x\ny\nz');
      expect(editor.view.state.doc.toString()).toBe('x\ny\nz');
    });
  });

  describe('insertImage', () => {
    it('places the caret after the inserted image, not before it', () => {
      makeEditor('hello');
      editor.view.dispatch({ selection: { anchor: 5 } }); // caret at end of "hello"
      editor.insertImage('img.png');

      const inserted = '\n![](img.png)\n';
      expect(editor.view.state.doc.toString()).toBe('hello' + inserted);
      expect(editor.view.state.selection.main.head).toBe(5 + inserted.length);
    });
  });

  describe('createPasteFilename', () => {
    it('uses a valid extension for compound image MIME types (svg+xml → svg)', () => {
      expect(createPasteFilename('image/svg+xml')).toMatch(/^paste-[\d-]+\.svg$/);
    });

    it('normalizes jpeg to jpg and keeps png', () => {
      expect(createPasteFilename('image/jpeg')).toMatch(/\.jpg$/);
      expect(createPasteFilename('image/png')).toMatch(/\.png$/);
    });

    it('includes a millisecond component so same-second pastes do not collide', () => {
      // The timestamp must carry millisecond precision (YYYYMMDD-HHMMSS-mmm).
      expect(createPasteFilename('image/png')).toMatch(/^paste-\d{8}-\d{6}-\d{3}\.png$/);
    });
  });

  describe('destroy', () => {
    it('removes the editor from the DOM', () => {
      makeEditor();
      expect(container.querySelector('.cm-editor')).toBeTruthy();
      editor.destroy();
      expect(container.querySelector('.cm-editor')).toBeFalsy();
    });
  });

  describe('extensions', () => {
    it('has line wrapping enabled', () => {
      makeEditor();
      // EditorView.lineWrapping is present if content wraps
      // We just verify the editor was created successfully with all extensions
      expect(editor.view.state.doc.toString()).toBe('# Hello\n\nWorld');
    });

    it('has markdown language support', () => {
      makeEditor('# Heading\n\n**bold** text');
      // Verify the language is loaded by checking the editor doesn't crash
      expect(editor.view.state.doc.toString()).toBe('# Heading\n\n**bold** text');
    });

    it('includes history (undo/redo support)', () => {
      makeEditor('abc');
      editor.view.dispatch({ changes: { from: 3, to: 3, insert: 'd' } });
      expect(editor.view.state.doc.toString()).toBe('abcd');

      undo(editor.view);
      expect(editor.view.state.doc.toString()).toBe('abc');
    });
  });

  describe('markdown continuation keymap (wiring)', () => {
    function pressKey(key: string, options: KeyboardEventInit = {}): void {
      editor.view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
      );
    }

    it('Enter at the end of a bullet item continues the list', () => {
      makeEditor('- foo');
      editor.view.dispatch({ selection: { anchor: 5 } });
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('- foo\n- ');
    });

    it('Enter at the end of an ordered item continues with an incremented number', () => {
      makeEditor('1. foo');
      editor.view.dispatch({ selection: { anchor: 6 } });
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('1. foo\n2. ');
    });

    it('Enter at the end of a task item continues with an unchecked box', () => {
      makeEditor('- [ ] foo');
      editor.view.dispatch({ selection: { anchor: 9 } });
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('- [ ] foo\n- [ ] ');
    });

    it('Enter in a plain paragraph falls through to a plain newline', () => {
      makeEditor('foo');
      editor.view.dispatch({ selection: { anchor: 3 } });
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('foo\n');
    });

    it('Enter inside a fenced code block inserts a plain newline', () => {
      makeEditor('```\ncode\n```');
      editor.view.dispatch({ selection: { anchor: 8 } }); // end of "code"
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('```\ncode\n\n```');
    });

    it('Enter inside a fenced code block in a blockquote keeps the line in the quote', () => {
      // Without the `> `, the new line ended the quote and its code block, and
      // the closing fence opened a new code block swallowing the rest.
      makeEditor('> ```\n> code\n> ```\n\nafter');
      editor.view.dispatch({ selection: { anchor: 12 } }); // end of "code"
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('> ```\n> code\n> \n> ```\n\nafter');
      expect(editor.view.state.selection.main.head).toBe(15);
      editor.destroy();

      makeEditor('> - item\n>   ```\n>   code\n>   ```');
      editor.view.dispatch({ selection: { anchor: 25 } }); // end of "code"
      pressKey('Enter');
      expect(editor.view.state.doc.toString()).toBe('> - item\n>   ```\n>   code\n>   \n>   ```');
    });

    it('Backspace just after a list marker deletes the markup', () => {
      makeEditor('- foo');
      editor.view.dispatch({ selection: { anchor: 2 } });
      pressKey('Backspace');
      expect(editor.view.state.doc.toString()).toBe('foo');
    });

    it('Tab still indents a list item (formattingKeymap intact)', () => {
      makeEditor('- foo');
      editor.view.dispatch({ selection: { anchor: 3 } });
      pressKey('Tab');
      expect(editor.view.state.doc.toString()).toBe('  - foo');
    });

    it('Enter then Tab in a numbered list starts a nested list at 1; one undo restores it', () => {
      makeEditor('1. first');
      editor.view.dispatch({ selection: { anchor: 8 } });
      pressKey('Enter');
      pressKey('Tab');
      expect(editor.view.state.doc.toString()).toBe('1. first\n   1. ');
      expect(editor.view.state.selection.main.head).toBe(editor.view.state.doc.length);

      pressKey('Tab', { shiftKey: true });
      expect(editor.view.state.doc.toString()).toBe('1. first\n2. ');

      pressKey('Tab');
      undo(editor.view);
      expect(editor.view.state.doc.toString()).toBe('1. first\n2. ');
    });

    it('Shift-Tab still outdents a list item', () => {
      makeEditor('  - foo');
      editor.view.dispatch({ selection: { anchor: 5 } });
      pressKey('Tab', { shiftKey: true });
      expect(editor.view.state.doc.toString()).toBe('- foo');
    });

    it.each([
      ['bullets', '- XXXX\n   - YYYY\n   - ZZZZZ', '- XXXX\n  - \n   - YYYY\n   - ZZZZZ'],
      ['numbered', '1. XXXX\n   1. YYYY\n   2. ZZZZZ\n2. next', '1. XXXX\n   1. \n   2. YYYY\n   3. ZZZZZ\n2. next'],
      ['wide numbered markers', '10. XXXX\n    1. YYYY\n    2. ZZZZZ', '10. XXXX\n    1. \n    2. YYYY\n    3. ZZZZZ'],
      ['tasks', '- [x] XXXX\n  - [ ] YYYY\n  - [x] ZZZZZ', '- [x] XXXX\n  - [ ] \n  - [ ] YYYY\n  - [x] ZZZZZ'],
      ['mixed lists', '- XXXX\n  1. YYYY\n  2. ZZZZZ', '- XXXX\n  - \n  1. YYYY\n  2. ZZZZZ'],
      ['nested lists', '- outer\n  - XXXX\n    - YYYY\n    - ZZZZZ', '- outer\n  - XXXX\n    - \n    - YYYY\n    - ZZZZZ'],
      ['tab-indented lists', '- XXXX\n\t- YYYY\n\t- ZZZZZ', '- XXXX\n\t- \n\t- YYYY\n\t- ZZZZZ'],
    ])('Enter then Tab inserts before existing children without moving them: %s', (_name, before, after) => {
      makeEditor(before);
      editor.view.dispatch({ selection: { anchor: before.indexOf('XXXX') + 4 } });
      pressKey('Enter');
      const afterEnter = editor.view.state.doc.toString();
      pressKey('Tab');
      expect(editor.view.state.doc.toString()).toBe(after);
      expect(editor.view.state.selection.main.head)
        .toBe(editor.view.state.doc.lineAt(editor.view.state.selection.main.head).to);

      undo(editor.view);
      expect(editor.view.state.doc.toString()).toBe(afterEnter);
    });

    it('Alt-Up/Down no longer move the line', () => {
      makeEditor('one\ntwo\nthree');
      editor.view.dispatch({ selection: { anchor: 5 } }); // in "two"
      pressKey('ArrowUp', { altKey: true });
      pressKey('ArrowDown', { altKey: true });
      expect(editor.view.state.doc.toString()).toBe('one\ntwo\nthree');
    });

    it('Shift-Alt-Down still copies the line down', () => {
      makeEditor('one\ntwo');
      editor.view.dispatch({ selection: { anchor: 1 } });
      pressKey('ArrowDown', { altKey: true, shiftKey: true });
      expect(editor.view.state.doc.toString()).toBe('one\none\ntwo');
    });
  });

  describe('paste handling', () => {
    function makePasteEvent(text: string): ClipboardEvent {
      // jsdom can't construct a ClipboardEvent with clipboardData, so build a
      // plain event and attach a minimal DataTransfer-shaped object.
      const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, 'clipboardData', {
        value: {
          getData: (type: string) => (type === 'text/plain' ? text : ''),
          items: [],
          files: [],
        },
      });
      return event;
    }

    function paste(text: string): ClipboardEvent {
      const event = makePasteEvent(text);
      editor.view.contentDOM.dispatchEvent(event);
      return event;
    }

    it('wraps a non-empty selection as a markdown link when pasting a bare URL', () => {
      makeEditor('some text here');
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } }); // "text"
      paste('https://example.com');
      expect(editor.view.state.doc.toString()).toBe('some [text](https://example.com) here');
    });

    it('places the caret just after the closing paren', () => {
      makeEditor('some text here');
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } });
      paste('https://example.com');
      const head = editor.view.state.selection.main.head;
      expect(head).toBe(5 + '[text](https://example.com)'.length);
      expect(editor.view.state.selection.main.empty).toBe(true);
    });

    it('trims whitespace around the pasted URL', () => {
      makeEditor('some text here');
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } });
      paste('  https://example.com\n');
      expect(editor.view.state.doc.toString()).toBe('some [text](https://example.com) here');
    });

    it('pastes a URL raw when the selection is empty', () => {
      makeEditor('some text here');
      editor.view.dispatch({ selection: { anchor: 5 } });
      paste('https://example.com');
      expect(editor.view.state.doc.toString()).toBe('some https://example.comtext here');
    });

    it('pastes non-URL text raw over a selection', () => {
      makeEditor('some text here');
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } });
      paste('replacement');
      expect(editor.view.state.doc.toString()).toBe('some replacement here');
    });

    it('pastes a URL raw when the selection is inside inline code', () => {
      makeEditor('see `code here` ok');
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } }); // "code"
      paste('https://example.com');
      expect(editor.view.state.doc.toString()).toBe('see `https://example.com here` ok');
    });

    it('merges pasted list lines into the list instead of doubling markers', () => {
      makeEditor('1. x\n2. \n3. z');
      editor.view.dispatch({ selection: { anchor: 8 } });
      const event = paste('- a\n  - child\n- b\n');
      expect(event.defaultPrevented).toBe(true);
      expect(editor.view.state.doc.toString()).toBe('1. x\n2. a\n   - child\n3. b\n4. z');
      expect(editor.view.state.selection.main.head).toBe('1. x\n2. a\n   - child\n3. b'.length);
      expect(onEdit).toHaveBeenCalledWith('1. x\n2. a\n   - child\n3. b\n4. z');
    });

    it('leaves list lines in a read-only editor alone', () => {
      editor = createEditor({ parent: container, content: '- ', onEdit, onOpenLink, readOnly: true });
      editor.view.dispatch({ selection: { anchor: 2 } });
      paste('- a');
      expect(editor.view.state.doc.toString()).toBe('- ');
    });

    it('pastes a URL raw when the selection spans an existing link', () => {
      makeEditor('a [link](https://x.com) b');
      editor.view.dispatch({ selection: { anchor: 3, head: 7 } }); // "link"
      paste('https://example.com');
      expect(editor.view.state.doc.toString()).toBe('a [https://example.com](https://x.com) b');
    });

    it('wraps a multi-line selection within a paragraph', () => {
      makeEditor('foo\nbar');
      editor.view.dispatch({ selection: { anchor: 0, head: 7 } });
      paste('https://example.com');
      expect(editor.view.state.doc.toString()).toBe('[foo\nbar](https://example.com)');
    });

    it('routes image file paths to onPasteImage ahead of link wrapping', () => {
      const onPasteImage = vi.fn();
      editor = createEditor({
        parent: container,
        content: 'some text here',
        onEdit,
        onOpenLink,
        onPasteImage,
      });
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } });
      paste('/tmp/picture.png');
      expect(onPasteImage).toHaveBeenCalledWith({ type: 'path', path: '/tmp/picture.png' });
      expect(editor.view.state.doc.toString()).toBe('some text here');
    });

    it('routes file URL image paths to onPasteImage', () => {
      const onPasteImage = vi.fn();
      editor = createEditor({
        parent: container,
        content: 'some text here',
        onEdit,
        onOpenLink,
        onPasteImage,
      });
      paste('file:///tmp/picture.png');
      expect(onPasteImage).toHaveBeenCalledWith({ type: 'path', path: 'file:///tmp/picture.png' });
      expect(editor.view.state.doc.toString()).toBe('some text here');
    });

    it('pastes several lines as text even when they start with a path and end in an image name', () => {
      const onPasteImage = vi.fn();
      editor = createEditor({ parent: container, content: 'x', onEdit, onOpenLink, onPasteImage });
      paste('/tmp/first.png\n/tmp/second.png');
      expect(onPasteImage).not.toHaveBeenCalled();
      expect(editor.view.state.doc.toString()).toContain('/tmp/first.png\n/tmp/second.png');
    });

    it('pastes an image path as text inside code', () => {
      const onPasteImage = vi.fn();
      editor = createEditor({ parent: container, content: '```sh\ncp  out\n```\n\nsee `x` here', onEdit, onOpenLink, onPasteImage });
      editor.view.dispatch({ selection: { anchor: 9 } }); // between "cp " and " out"
      paste('/tmp/picture.png');
      editor.view.dispatch({ selection: { anchor: editor.view.state.doc.length - 7 } }); // `|x`
      paste('/tmp/picture.png');
      expect(onPasteImage).not.toHaveBeenCalled();
      expect(editor.view.state.doc.toString()).toBe('```sh\ncp /tmp/picture.png out\n```\n\nsee `/tmp/picture.pngx` here');
    });

    it('still wraps URLs when onPasteImage is configured', () => {
      const onPasteImage = vi.fn();
      editor = createEditor({
        parent: container,
        content: 'some text here',
        onEdit,
        onOpenLink,
        onPasteImage,
      });
      editor.view.dispatch({ selection: { anchor: 5, head: 9 } });
      paste('https://example.com');
      expect(onPasteImage).not.toHaveBeenCalled();
      expect(editor.view.state.doc.toString()).toBe('some [text](https://example.com) here');
    });
  });

  describe('decoration wiring (smoke)', () => {
    it('renders highlight, callout, and frontmatter decorations and wires code highlighting', () => {
      // One mounted editor exercising the full extension stack. Assertions
      // stick to stable line/mark classes — NOT widget internals (callout
      // title rendering is deliberately not asserted). Rendered token spans
      // inside the ```js fence are also not asserted: nested language
      // parsing is async (@codemirror/language-data loads via dynamic
      // import) and nondeterministic in jsdom. Instead, code-highlight
      // wiring is asserted via highlightingFor() (returns the registered
      // HighlightStyle's ͼ-prefixed style-module class) plus the fence's
      // code text being rendered.
      const content = [
        '---',
        'title: Test',
        '---',
        '',
        'some ==marked== text',
        '',
        '> [!warning] Heads up',
        '> callout body',
        '',
        '```js',
        'const x = 1;',
        '```',
      ].join('\n');
      makeEditor(content);
      // Park the caret at doc end so frontmatter and ==highlight== render in
      // their cursor-outside (decorated) state.
      editor.view.dispatch({ selection: { anchor: content.length } });

      expect(container.querySelector('.cm-md-frontmatter-line')).toBeTruthy();
      expect(container.querySelector('.cm-md-highlight')).toBeTruthy();
      expect(container.querySelector('.cm-md-callout')).toBeTruthy();
      expect(highlightingFor(editor.view.state, [tags.keyword])).toBeTruthy();
      expect(editor.view.contentDOM.textContent).toContain('const x = 1;');
    });
  });

  describe('scroll stabilization', () => {
    it.each([1, -1])('does not scroll when editing moves the caret across a soft wrap (%s)', direction => {
      makeEditor('above\n\na long paragraph of text');
      const head = editor.view.state.doc.length - 1;
      editor.view.dispatch({ selection: { anchor: head } });
      editor.view.scrollDOM.scrollTop = 100;
      const beforeDoc = editor.view.state.doc;
      vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(pos => {
        // The paragraph stays put; only the caret changes visual rows.
        const top = pos === 7 ? 80 : 120 + (editor.view.state.doc === beforeDoc ? 0 : direction * 26);
        return { left: 0, right: 0, top, bottom: top + 20 };
      });

      editor.view.dispatch({
        changes: direction > 0 ? { from: head, insert: 'x' } : { from: head - 1, to: head },
        selection: { anchor: head + direction },
        userEvent: direction > 0 ? 'input.type' : 'delete.backward',
      });

      expect(editor.view.scrollDOM.scrollTop).toBe(100);
    });

    it('compensates an actual paragraph displacement during an edit', () => {
      makeEditor('above\n\na long paragraph of text');
      const head = editor.view.state.doc.length - 1;
      editor.view.dispatch({ selection: { anchor: head } });
      editor.view.scrollDOM.scrollTop = 100;
      const beforeDoc = editor.view.state.doc;
      vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(() => {
        const top = editor.view.state.doc === beforeDoc ? 80 : 105;
        return { left: 0, right: 0, top, bottom: top + 20 };
      });

      editor.view.dispatch({ changes: { from: head, insert: 'x' }, selection: { anchor: head + 1 } });

      expect(editor.view.scrollDOM.scrollTop).toBe(125);
    });

    it('does not compensate scroll for selection-only dispatches', () => {
      makeEditor('line one\nline two\nline three');
      editor.view.scrollDOM.scrollTop = 100;
      const coordsAtPos = vi.spyOn(editor.view, 'coordsAtPos');
      coordsAtPos.mockReturnValueOnce({
        left: 0,
        right: 0,
        top: 120,
        bottom: 140,
      } as DOMRect);

      editor.view.dispatch({
        selection: { anchor: 0, head: editor.view.state.doc.length },
        userEvent: 'select.pointer',
      });

      expect(editor.view.scrollDOM.scrollTop).toBe(100);
      expect(coordsAtPos).toHaveBeenCalledTimes(1);
    });
  });
});
