import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { revealLines, revealSelection } from '../../src/webview/reveal';
import * as MarkerEmbed from '../../src/embed/index';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

/** What CodeMirror dispatches when the editor gains or loses focus. */
function setFocus(view: EditorView, focused: boolean): void {
  const effects = view.state.facet(EditorView.focusChangeEffect)
    .map(effect => effect(view.state, focused))
    .filter(effect => effect !== null);
  view.dispatch({ effects });
}

const DOC = [
  '# Weekly brief',                 // line 1
  '',
  'Some **bold** and *italic* text.', // line 3
  '',
  'See [the notes](notes.md).',     // line 5
  '',
  '- first item',                   // line 7
  '- second item',
  '',
  '| School | Status |',            // line 10
  '| --- | --- |',
  '| Ana | Yes |',
  '',
  'Inline $x^2$ maths.',            // line 14
  '',
  '$$',                             // line 16
  'y = mx + b',
  '$$',
  '',
].join('\n');

describe('revealSyntax', () => {
  let editor: EditorHandle;
  let parent: HTMLElement;
  const onEdit = vi.fn();

  function setup(revealSyntax?: 'always' | 'focused'): EditorView {
    parent = document.createElement('div');
    document.body.append(parent);
    onEdit.mockClear();
    editor = createEditor({ parent, content: DOC, onEdit, onOpenLink: vi.fn(), revealSyntax });
    return editor.view;
  }

  afterEach(() => {
    editor?.destroy();
    parent?.remove();
  });

  const lineText = (view: EditorView, line: number): string => {
    const pos = view.state.doc.line(line).from;
    const { node } = view.domAtPos(pos);
    const element = (node.nodeType === Node.TEXT_NODE ? node.parentElement : node as HTMLElement)!;
    return element.closest('.cm-line')?.textContent ?? '';
  };
  const caretAt = (view: EditorView, line: number, offset: number): void => {
    view.dispatch({ selection: { anchor: view.state.doc.line(line).from + offset } });
  };

  const cases: Array<{ name: string; line: number; offset: number; hidden: string; revealed: string }> = [
    { name: 'heading', line: 1, offset: 3, hidden: 'Weekly brief', revealed: '# Weekly brief' },
    { name: 'emphasis', line: 3, offset: 8, hidden: 'Some bold and italic text.', revealed: 'Some **bold** and italic text.' },
    { name: 'link', line: 5, offset: 7, hidden: 'See the notes.', revealed: 'See [the notes](notes.md).' },
    { name: 'list marker', line: 7, offset: 0, hidden: 'first item', revealed: '- first item' },
    { name: 'inline maths', line: 14, offset: 9, hidden: 'Inline  maths.', revealed: 'Inline $x^2$ maths.' },
  ];

  describe("'focused'", () => {
    it.each(cases)('renders the $name fully without focus and reveals it with focus', ({ line, offset, hidden, revealed }) => {
      const view = setup('focused');
      caretAt(view, line, offset);
      expect(lineText(view, line).replace(/•/g, '').trim()).toBe(hidden);
      setFocus(view, true);
      expect(lineText(view, line).replace(/•/g, '').trim()).toBe(revealed);
      setFocus(view, false);
      expect(lineText(view, line).replace(/•/g, '').trim()).toBe(hidden);
    });

    it('keeps display maths rendered without focus, and shows its source with focus', () => {
      const view = setup('focused');
      caretAt(view, 17, 2);
      expect(view.contentDOM.querySelector('.cm-md-math-display')).not.toBeNull();
      setFocus(view, true);
      expect(view.contentDOM.querySelector('.cm-md-math-display')).toBeNull();
      expect(lineText(view, 17)).toBe('y = mx + b');
    });

    it('keeps the table rendered as a table in both states', () => {
      const view = setup('focused');
      caretAt(view, 12, 2);
      expect(view.contentDOM.querySelector('.cm-md-table-widget')).not.toBeNull();
      setFocus(view, true);
      expect(view.contentDOM.querySelector('.cm-md-table-widget')).not.toBeNull();
    });

    it('reports no reveal selection without focus', () => {
      const view = setup('focused');
      caretAt(view, 1, 3);
      expect(revealSelection(view.state)).toBeNull();
      expect(revealLines(view.state).to).toBeLessThan(revealLines(view.state).from);
      setFocus(view, true);
      expect(revealSelection(view.state)?.head).toBe(3);
      expect(revealLines(view.state)).toEqual({ from: 1, to: 1 });
    });

    it('does not edit the document or move the caret when focus changes', () => {
      const view = setup('focused');
      caretAt(view, 3, 8);
      setFocus(view, true);
      setFocus(view, false);
      expect(view.state.doc.toString()).toBe(DOC);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from + 8);
      expect(onEdit).not.toHaveBeenCalled();
    });
  });

  describe("'always' (Marker.app and VS Code)", () => {
    it.each(cases)('reveals the $name at the caret with or without focus', ({ line, offset, revealed }) => {
      const view = setup();
      caretAt(view, line, offset);
      expect(lineText(view, line).replace(/•/g, '').trim()).toBe(revealed);
      setFocus(view, true);
      setFocus(view, false);
      expect(lineText(view, line).replace(/•/g, '').trim()).toBe(revealed);
    });
  });
});

describe('MarkerEmbed revealSyntax', () => {
  let parent: HTMLElement;
  let handle: MarkerEmbed.MarkerEmbedHandle | null = null;

  afterEach(() => {
    handle?.destroy();
    handle = null;
    parent?.remove();
  });

  function heading(revealSyntax?: 'always' | 'focused'): string {
    parent = document.createElement('div');
    document.body.append(parent);
    handle = MarkerEmbed.create({ parent, markdown: '# Weekly brief\n\nText\n', revealSyntax });
    handle.setSelection(3);
    return parent.querySelector('.cm-line')!.textContent ?? '';
  }

  it("defaults to 'focused': an unfocused document shows no heading hash", () => {
    expect(heading()).toBe('Weekly brief');
  });

  it("keeps Marker's reveal with 'always'", () => {
    expect(heading('always')).toBe('# Weekly brief');
  });
});
