import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  closeSearchPanel,
  getSearchQuery,
  openSearchPanel,
  searchKeymap,
  searchPanelOpen,
  selectNextOccurrence,
  selectSelectionMatches,
} from '@codemirror/search';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { markerSearch, openSearchPanelWithReplace } from '../../src/webview/search-panel';

// jsdom doesn't implement Range.getClientRects, which CodeMirror's drawSelection
// measure phase calls for the non-empty selections findNext creates.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}

const DOC = 'needle in a haystack\n\nanother needle here\n\nlast needle line\n';

describe('find bar', () => {
  let container: HTMLElement;
  let editor: EditorHandle;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    editor?.destroy();
    container.remove();
  });

  function open(content = DOC, selection?: { anchor: number; head: number }): EditorView {
    editor = createEditor({
      parent: container,
      content,
      onEdit: vi.fn(),
      onOpenLink: vi.fn(),
    });
    if (selection) {
      editor.view.dispatch({ selection });
    }
    openSearchPanel(editor.view);
    return editor.view;
  }

  function panel(): HTMLElement {
    const dom = container.querySelector<HTMLElement>('.cm-md-find');
    if (!dom) {
      throw new Error('find bar is not mounted');
    }
    return dom;
  }

  function findInput(): HTMLInputElement {
    return panel().querySelector<HTMLInputElement>('.cm-md-find-input[main-field]')!;
  }

  function replaceInput(): HTMLInputElement {
    return panel().querySelectorAll<HTMLInputElement>('.cm-md-find-input')[1]!;
  }

  function type(input: HTMLInputElement, value: string): void {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function press(target: HTMLElement, key: string, modifiers: Partial<KeyboardEventInit> = {}): void {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...modifiers }));
  }

  function counter(): HTMLElement {
    return panel().querySelector<HTMLElement>('.cm-md-find-count')!;
  }

  function button(label: string): HTMLButtonElement {
    const match = panel().querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);
    if (!match) {
      throw new Error(`no button labelled ${label}`);
    }
    return match;
  }

  function chip(label: string): HTMLButtonElement {
    return panel().querySelector<HTMLButtonElement>(`.cm-md-find-chip[aria-label="${label}"]`)!;
  }

  describe('structure', () => {
    it('mounts a labelled search widget in the top panel slot', () => {
      open();
      expect(panel().getAttribute('role')).toBe('search');
      expect(panel().getAttribute('aria-label')).toBe('Find in document');
      expect(container.querySelector('.cm-panels-top')?.contains(panel())).toBe(true);
    });

    it('replaces the stock panel rather than rendering alongside it', () => {
      open();
      expect(container.querySelector('.cm-search')).toBeNull();
      expect(container.querySelector('.cm-textfield')).toBeNull();
      expect(container.querySelector('input[type=checkbox]')).toBeNull();
      expect(container.querySelector('.cm-button')).toBeNull();
    });

    it('keeps the main-field marker openSearchPanel uses to focus and seed', () => {
      open();
      expect(findInput().getAttribute('main-field')).toBe('true');
      expect(findInput().getAttribute('aria-label')).toBe('Find');
    });

    it('seeds the query from the selection', () => {
      open(DOC, { anchor: 0, head: 6 });
      expect(findInput().value).toBe('needle');
      expect(getSearchQuery(editor.view.state).search).toBe('needle');
    });

    it('gives every control an accessible name', () => {
      open();
      const unnamed = [...panel().querySelectorAll('button')].filter((b) => !b.getAttribute('aria-label'));
      expect(unnamed).toEqual([]);
    });
  });

  describe('match counter', () => {
    it('stays empty until something is typed', () => {
      open();
      expect(counter().textContent).toBe('');
      expect(counter().hidden).toBe(true);
    });

    it('shows position and total', () => {
      open();
      type(findInput(), 'needle');
      expect(counter().textContent).toBe('1/3');
      expect(counter().hidden).toBe(false);
    });

    it('advances as navigation moves through matches', () => {
      open();
      type(findInput(), 'needle');
      button('Next match').click();
      expect(counter().textContent).toBe('1/3');
      button('Next match').click();
      expect(counter().textContent).toBe('2/3');
      button('Previous match').click();
      expect(counter().textContent).toBe('1/3');
    });

    it('reports no results and flags the field', () => {
      open();
      type(findInput(), 'zzz');
      expect(counter().textContent).toBe('No results');
      expect(panel().querySelector('.cm-md-find-field-problem')).toBeTruthy();
      expect(findInput().getAttribute('aria-invalid')).toBe('false');
    });

    it('reports an invalid regular expression', () => {
      open();
      chip('Regular expression').click();
      type(findInput(), '(unclosed');
      expect(counter().textContent).toBe('Bad pattern');
      expect(findInput().getAttribute('aria-invalid')).toBe('true');
      expect(panel().querySelector('.cm-md-find-field-problem')).toBeTruthy();
    });

    it('clears the problem state once the query matches again', () => {
      open();
      type(findInput(), 'zzz');
      type(findInput(), 'needle');
      expect(panel().querySelector('.cm-md-find-field-problem')).toBeNull();
    });

    it('recounts when the document changes underneath it', () => {
      const view = open();
      type(findInput(), 'needle');
      expect(counter().textContent).toBe('1/3');
      view.dispatch({ changes: { from: view.state.doc.length, insert: 'needle again\n' } });
      expect(counter().textContent).toBe('1/4');
    });
  });

  describe('navigation', () => {
    it('disables navigation while there is nothing to navigate', () => {
      open();
      expect(button('Next match').disabled).toBe(true);
      expect(button('Previous match').disabled).toBe(true);
      type(findInput(), 'needle');
      expect(button('Next match').disabled).toBe(false);
      expect(button('Previous match').disabled).toBe(false);
      type(findInput(), 'zzz');
      expect(button('Next match').disabled).toBe(true);
    });

    it('selects the match it navigates to', () => {
      const view = open();
      type(findInput(), 'haystack');
      button('Next match').click();
      const { from, to } = view.state.selection.main;
      expect(view.state.sliceDoc(from, to)).toBe('haystack');
    });

    it('moves forward on Enter and back on Shift+Enter', () => {
      const view = open();
      type(findInput(), 'needle');
      press(findInput(), 'Enter');
      const first = view.state.selection.main.from;
      press(findInput(), 'Enter');
      expect(view.state.selection.main.from).toBeGreaterThan(first);
      press(findInput(), 'Enter', { shiftKey: true });
      expect(view.state.selection.main.from).toBe(first);
    });

    it('selects every match on Alt+Enter', () => {
      const view = open();
      type(findInput(), 'needle');
      press(findInput(), 'Enter', { altKey: true });
      expect(view.state.selection.ranges).toHaveLength(3);
      for (const range of view.state.selection.ranges) {
        expect(view.state.sliceDoc(range.from, range.to)).toBe('needle');
      }
    });

    it('wraps to the first match after the last one', () => {
      const view = open();
      type(findInput(), 'needle');
      for (let i = 0; i < 3; i += 1) {
        press(findInput(), 'Enter');
      }
      expect(counter().textContent).toBe('3/3');
      press(findInput(), 'Enter');
      expect(counter().textContent).toBe('1/3');
      expect(view.state.selection.main.from).toBe(0);
    });

    it('centres the match it scrolls to, so the floating bar cannot cover it', () => {
      const view = open();
      type(findInput(), 'last');
      const scrollIntoView = vi.spyOn(EditorView, 'scrollIntoView');
      try {
        button('Next match').click();
        expect(scrollIntoView).toHaveBeenCalledWith(expect.anything(), { y: 'center' });
      } finally {
        scrollIntoView.mockRestore();
      }
      expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('last');
    });

    it('closes on Escape through the standard search keymap', () => {
      const view = open();
      expect(searchPanelOpen(view.state)).toBe(true);
      press(findInput(), 'Escape');
      expect(searchPanelOpen(view.state)).toBe(false);
      expect(container.querySelector('.cm-md-find')).toBeNull();
    });
  });

  describe('option chips', () => {
    it('starts with every option off', () => {
      open();
      for (const label of ['Match case', 'Whole word', 'Regular expression']) {
        expect(chip(label).getAttribute('aria-pressed')).toBe('false');
      }
    });

    it('toggles match case in the query and in the count', () => {
      const view = open('Needle needle NEEDLE');
      type(findInput(), 'needle');
      expect(counter().textContent).toBe('1/3');
      chip('Match case').click();
      expect(chip('Match case').getAttribute('aria-pressed')).toBe('true');
      expect(getSearchQuery(view.state).caseSensitive).toBe(true);
      expect(counter().textContent).toBe('1/1');
    });

    it('toggles whole word in the query and in the count', () => {
      const view = open('cat category cat');
      type(findInput(), 'cat');
      expect(counter().textContent).toBe('1/3');
      chip('Whole word').click();
      expect(getSearchQuery(view.state).wholeWord).toBe(true);
      expect(counter().textContent).toBe('1/2');
    });

    it('toggles regexp in the query', () => {
      const view = open('a1 b22');
      chip('Regular expression').click();
      type(findInput(), '[a-z]\\d+');
      expect(getSearchQuery(view.state).regexp).toBe(true);
      expect(counter().textContent).toBe('1/2');
    });

    it('keeps the typed query when an option is toggled', () => {
      open();
      type(findInput(), 'needle');
      chip('Match case').click();
      expect(findInput().value).toBe('needle');
      expect(getSearchQuery(editor.view.state).search).toBe('needle');
    });

    it('returns focus to the field after a chip click', () => {
      open();
      chip('Match case').click();
      expect(document.activeElement).toBe(findInput());
    });
  });

  describe('replace', () => {
    it('hides the replace row until it is disclosed', () => {
      open();
      const row = panel().querySelector<HTMLElement>('.cm-md-find-row-replace')!;
      expect(row.hidden).toBe(true);
      expect(button('Toggle replace').getAttribute('aria-expanded')).toBe('false');
    });

    it('discloses the replace row and focuses it', () => {
      open();
      button('Toggle replace').click();
      expect(panel().querySelector<HTMLElement>('.cm-md-find-row-replace')!.hidden).toBe(false);
      expect(button('Toggle replace').getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(replaceInput());
    });

    it('toggles the replace row on Cmd+Alt+F inside the bar', () => {
      open();
      press(findInput(), 'f', { metaKey: true, altKey: true });
      expect(panel().querySelector<HTMLElement>('.cm-md-find-row-replace')!.hidden).toBe(false);
    });

    it('opens straight into replace via openSearchPanelWithReplace', () => {
      editor = createEditor({
        parent: container,
        content: DOC,
        onEdit: vi.fn(),
        onOpenLink: vi.fn(),
      });
      openSearchPanelWithReplace(editor.view);
      expect(panel().querySelector<HTMLElement>('.cm-md-find-row-replace')!.hidden).toBe(false);
    });

    it('remembers that replace was disclosed when the bar is reopened', () => {
      const view = open();
      button('Toggle replace').click();
      closeSearchPanel(view);
      openSearchPanel(view);
      expect(panel().querySelector<HTMLElement>('.cm-md-find-row-replace')!.hidden).toBe(false);
    });

    it('replaces the match the counter points at on the first click', () => {
      const view = open();
      type(findInput(), 'needle');
      type(replaceInput(), 'pin');
      button('Toggle replace').click();
      button('Replace this match').click();
      expect(view.state.doc.toString()).toContain('pin in a haystack');
      expect(view.state.doc.toString()).toContain('another needle here');
    });

    it('walks through the matches on repeated Replace clicks', () => {
      const view = open();
      type(findInput(), 'needle');
      type(replaceInput(), 'pin');
      button('Replace this match').click();
      button('Replace this match').click();
      expect(view.state.doc.toString().match(/pin/g)).toHaveLength(2);
      expect(view.state.doc.toString().match(/needle/g)).toHaveLength(1);
    });

    it('replaces every match', () => {
      const view = open();
      type(findInput(), 'needle');
      type(replaceInput(), 'pin');
      button('Replace all matches').click();
      expect(view.state.doc.toString()).not.toContain('needle');
      expect(view.state.doc.toString().match(/pin/g)).toHaveLength(3);
    });

    it('replaces on Enter and replaces all on Cmd+Enter in the replace field', () => {
      const view = open();
      type(findInput(), 'needle');
      type(replaceInput(), 'pin');
      press(replaceInput(), 'Enter');
      expect(view.state.doc.toString().match(/needle/g)).toHaveLength(2);
      expect(view.state.doc.toString()).toContain('pin in a haystack');
      press(replaceInput(), 'Enter', { metaKey: true });
      expect(view.state.doc.toString()).not.toContain('needle');
    });

    it('disables the replace buttons while nothing matches', () => {
      open();
      expect(button('Replace this match').disabled).toBe(true);
      type(findInput(), 'needle');
      expect(button('Replace this match').disabled).toBe(false);
      expect(button('Replace all matches').disabled).toBe(false);
    });
  });

  describe('read-only documents', () => {
    let view: EditorView;

    afterEach(() => view?.destroy());

    it('offers find without any replace affordance', () => {
      view = new EditorView({
        state: EditorState.create({
          doc: DOC,
          extensions: [markerSearch(), keymap.of(searchKeymap), EditorState.readOnly.of(true)],
        }),
        parent: container,
      });
      openSearchPanel(view);
      expect(panel().querySelector('.cm-md-find-row-replace')).toBeNull();
      expect(panel().querySelector('.cm-md-find-disclosure')).toBeNull();
      expect(findInput()).toBeTruthy();
    });
  });
});

describe('multi-cursor commands the find bar depends on', () => {
  let container: HTMLElement;
  let editor: EditorHandle;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    editor?.destroy();
    container.remove();
  });

  function makeEditor(content: string): EditorView {
    editor = createEditor({
      parent: container,
      content,
      onEdit: vi.fn(),
      onOpenLink: vi.fn(),
    });
    return editor.view;
  }

  // Without EditorState.allowMultipleSelections the state collapses these to a
  // single range, which is what silently disabled them before.
  it('keeps multiple ranges instead of collapsing to the main one', () => {
    const view = makeEditor(DOC);
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(0, 6),
        EditorSelection.range(30, 36),
      ]),
    });
    expect(view.state.selection.ranges).toHaveLength(2);
  });

  it('adds a cursor per occurrence with selectNextOccurrence (Cmd+D)', () => {
    const view = makeEditor('needle needle needle');
    view.dispatch({ selection: { anchor: 0, head: 0 } });
    selectNextOccurrence(view);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'needle'
    );
    selectNextOccurrence(view);
    expect(view.state.selection.ranges).toHaveLength(2);
    selectNextOccurrence(view);
    expect(view.state.selection.ranges).toHaveLength(3);
  });

  it('selects all occurrences of the selection with selectSelectionMatches (Cmd+Shift+L)', () => {
    const view = makeEditor('needle a needle b needle');
    view.dispatch({ selection: { anchor: 0, head: 6 } });
    selectSelectionMatches(view);
    expect(view.state.selection.ranges).toHaveLength(3);
  });
});
