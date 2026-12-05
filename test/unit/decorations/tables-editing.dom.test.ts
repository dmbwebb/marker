/**
 * Regressions from the 2026-11-08 bug hunt: typing in a table cell, leaving it,
 * and a cell edit that outlives its table widget.
 */
import { describe, it, expect, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import {
  tableInteraction,
  tableDecorationField,
  focusedCellField,
} from '../../../src/webview/decorations/tables';

// jsdom lacks Range.getClientRects, which CodeMirror's measure phase calls.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}

const table = '| a | b |\n|---|---|\n| one | two |';

/** An editor with CodeMirror's real keymaps, as in core.ts. */
function mountView(doc: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        markdown({ extensions: [GFM] }),
        focusedCellField,
        tableDecorationField,
        tableInteraction(),
      ],
    }),
    parent: container,
  });
  return { view, cleanup: () => { view.destroy(); container.remove(); } };
}

function cellEl(view: EditorView, tableFrom: number, row: number, col: number): HTMLElement {
  const el = view.dom.querySelector<HTMLElement>(
    `.cm-md-table-wrapper[data-table-from="${tableFrom}"] [data-row="${row}"][data-col="${col}"]`
  );
  if (!el) throw new Error(`cell (${row},${col}) of table ${tableFrom} not found`);
  return el;
}

function mouse(target: EventTarget, type: string, init: MouseEventInit = {}): void {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, ...init }));
}

function key(target: EventTarget, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe('typing in a table cell', () => {
  it('Backspace and Delete in a cell edit the cell, not the document around the caret', () => {
    const { view, cleanup } = mountView('Hello world\n\n' + table);
    try {
      view.dispatch({ selection: { anchor: 11 } }); // caret at the end of "Hello world"
      const tableFrom = 13;
      const cell = cellEl(view, tableFrom, 0, 0);
      mouse(cell, 'mousedown');
      expect(cell.classList.contains('cm-md-cell-editing')).toBe(true);

      const backspace = key(cell, 'Backspace');
      const del = key(cell, 'Delete');
      const home = key(cell, 'Home');

      // CodeMirror's keymap must not run on the document selection: the keys
      // belong to the cell's own text (its native editing).
      expect(view.state.doc.toString()).toBe('Hello world\n\n' + table);
      expect(backspace.defaultPrevented).toBe(false);
      expect(del.defaultPrevented).toBe(false);
      expect(home.defaultPrevented).toBe(false);
      expect(cellEl(view, tableFrom, 0, 0).classList.contains('cm-md-cell-editing')).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('cut inside an editing cell is left to the cell, not taken from the document line', () => {
    const { view, cleanup } = mountView('Hello world\n\n' + table);
    try {
      view.dispatch({ selection: { anchor: 3 } });
      const cell = cellEl(view, 13, 0, 0);
      mouse(cell, 'mousedown');
      // WebKit reports the DOM selection (inside the cell) to CodeMirror;
      // jsdom fires no selectionchange, so read it the way the observer does.
      (view as unknown as { observer: { readSelectionRange(): void } }).observer.readSelectionRange();
      const copy = new Event('cut', { bubbles: true, cancelable: true });
      const data = new Map<string, string>();
      Object.defineProperty(copy, 'clipboardData', {
        value: {
          clearData: () => data.clear(),
          setData: (type: string, value: string) => data.set(type, value),
          getData: (type: string) => data.get(type) ?? '',
        },
      });
      cell.dispatchEvent(copy);
      // CodeMirror's cut handler would delete "Hello world" (the caret's
      // line), put it on the clipboard and cancel the cell's own cut.
      expect(view.state.doc.toString()).toBe('Hello world\n\n' + table);
      expect(data.get('text/plain')).toBeUndefined();
      expect(copy.defaultPrevented).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe('moving between cells at the table edges', () => {
  function caretAtEnd(cell: HTMLElement): void {
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(false);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }

  it('ArrowRight at the end of the last cell stays there instead of jumping to the row start', async () => {
    const { view, cleanup } = mountView(table);
    try {
      const last = cellEl(view, 0, 0, 1);
      mouse(last, 'mousedown');
      caretAtEnd(last);
      key(last, 'ArrowRight');
      await frame();
      expect(view.state.field(focusedCellField)).toEqual({ tableFrom: 0, row: 0, col: 1 });
      expect(view.state.doc.toString()).toBe(table);
    } finally {
      cleanup();
    }
  });

  it('Shift+Tab in the first header cell stays there instead of wrapping to the last header cell', async () => {
    const { view, cleanup } = mountView(table);
    try {
      const first = cellEl(view, 0, -1, 0);
      mouse(first, 'mousedown');
      key(first, 'Tab', { shiftKey: true });
      await frame();
      expect(view.state.field(focusedCellField)).toEqual({ tableFrom: 0, row: -1, col: 0 });
    } finally {
      cleanup();
    }
  });
});

describe('pasting into a table cell', () => {
  it('pastes plain text into the cell, not into the document at its caret', () => {
    const { view, cleanup } = mountView('Hello world\n\n' + table);
    try {
      view.dispatch({ selection: { anchor: 5 } });
      const cell = cellEl(view, 13, 0, 0);
      mouse(cell, 'mousedown');
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', {
        value: { getData: (type: string) => (type === 'text/plain' ? 'pasted' : ''), types: ['text/plain'] },
      });
      cell.dispatchEvent(paste);
      expect(view.state.doc.toString()).toBe('Hello world\n\n' + table);
      // The cell inserts the plain text itself (see the next tests).
      expect(cellEl(view, 13, 0, 0).textContent).toBe('onepasted');
    } finally {
      cleanup();
    }
  });

  function pasteInto(cell: HTMLElement, data: Record<string, string>): Event {
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { getData: (type: string) => data[type] ?? '', types: Object.keys(data) },
    });
    cell.dispatchEvent(paste);
    return paste;
  }

  it('pastes several lines as one line of plain text, without comment markup', () => {
    const { view, cleanup } = mountView(table);
    try {
      const cell = cellEl(view, 0, 0, 0);
      mouse(cell, 'mousedown');
      pasteInto(cell, { 'text/plain': ' first line\r\nsecond <!--c1-->line<!--/c1-->\n' });
      key(cellEl(view, 0, 0, 0), 'Escape');
      expect(view.state.doc.line(3).text).toBe('| one first line second line | two |');
    } finally {
      cleanup();
    }
  });

  it('pastes rich HTML as its plain text only', () => {
    const { view, cleanup } = mountView(table);
    try {
      const cell = cellEl(view, 0, 0, 0);
      mouse(cell, 'mousedown');
      const paste = pasteInto(cell, { 'text/html': '<b>Bold</b><div>second</div>', 'text/plain': 'Bold\nsecond' });
      expect(paste.defaultPrevented).toBe(true);
      expect(cell.querySelector('*')).toBeNull();
      expect(cell.textContent).toBe('oneBold second');
    } finally {
      cleanup();
    }
  });

  it('blocks rich formatting commands (bold, italic) in an editing cell', () => {
    const { view, cleanup } = mountView(table);
    try {
      const cell = cellEl(view, 0, 0, 0);
      mouse(cell, 'mousedown');
      for (const inputType of ['formatBold', 'formatItalic', 'formatUnderline']) {
        const input = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
        cell.dispatchEvent(input);
        expect(input.defaultPrevented).toBe(true);
      }
      const typing = new InputEvent('beforeinput', { inputType: 'insertText', data: 'x', bubbles: true, cancelable: true });
      cell.dispatchEvent(typing);
      expect(typing.defaultPrevented).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe('table context menu', () => {
  it('removes its outside-click listener when an item is chosen or the editor is destroyed', () => {
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    const originalAdd = window.addEventListener.bind(window);
    const originalRemove = window.removeEventListener.bind(window);
    const add = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'mousedown' && listener) added.push(listener);
      originalAdd(type, listener, options);
    });
    const remove = vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'mousedown' && listener) removed.push(listener);
      originalRemove(type, listener, options);
    });
    try {
      const { view, cleanup } = mountView(table);
      cellEl(view, 0, 0, 0).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
      const item = [...view.dom.querySelectorAll<HTMLElement>('.cm-md-table-menu-item')]
        .find((b) => b.textContent === 'Insert row below')!;
      mouse(item, 'mousedown');
      expect(view.state.doc.lines).toBe(4);
      expect(added.length).toBeGreaterThan(0);
      expect(added.every((listener) => removed.includes(listener))).toBe(true);

      // A menu still open when the editor goes away takes its listener along.
      cellEl(view, 0, 0, 0).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
      cleanup();
      expect(added.every((listener) => removed.includes(listener))).toBe(true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe('leaving a table cell', () => {
  it('Escape in an unchanged cell leaves edit mode, so later typing cannot be stranded', () => {
    const { view, cleanup } = mountView('| a | b |\n|---|---|\n| **one** | two |');
    try {
      const cell = cellEl(view, 0, 0, 0);
      mouse(cell, 'mousedown');
      expect(cell.textContent).toBe('**one**');
      key(cell, 'Escape');

      const after = cellEl(view, 0, 0, 0);
      expect(view.state.field(focusedCellField)).toBeNull();
      // Still editable with focus tracking gone, anything typed next would be
      // shown but never written to the document.
      expect(after.classList.contains('cm-md-cell-editing')).toBe(false);
      expect(after.contentEditable).not.toBe('true');
      expect(after.innerHTML).toBe('<strong>one</strong>');
    } finally {
      cleanup();
    }
  });

  it('keys typed in body text are not taken for a cell whose table was rebuilt under it', async () => {
    const doc = 'para\n\n' + table;
    const { view, cleanup } = mountView(doc);
    try {
      const cell = cellEl(view, 6, 0, 1);
      mouse(cell, 'mousedown');
      expect(view.state.field(focusedCellField)).not.toBeNull();

      // An agent rewrites the row: the widget is rebuilt and the editing cell
      // removed without a focusout (WebKit fires none on removal).
      const rowFrom = doc.indexOf('two');
      view.dispatch({ changes: { from: rowFrom, to: rowFrom + 3, insert: 'TWO' } });
      expect(view.dom.querySelector('.cm-md-cell-editing')).toBeNull();

      // Back in the paragraph, Enter and ArrowDown are the editor's keys.
      view.dispatch({ selection: { anchor: 4 } });
      const before = view.state.doc.toString();
      key(view.contentDOM, 'Enter');
      // CodeMirror's own Enter ran (a newline at the caret); the table's
      // Enter would have appended an empty row and opened it.
      expect(view.state.doc.toString()).toBe(before.slice(0, 4) + '\n' + before.slice(4));
      key(view.contentDOM, 'ArrowDown');
      key(view.contentDOM, 'Tab');
      await frame();
      expect(view.state.doc.toString()).not.toContain('|  |  |');
      expect(view.dom.querySelector('.cm-md-cell-editing')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('clicking a cell in a later table after editing an earlier one opens the clicked cell', async () => {
    const doc = table + '\n\npara\n\n' + table;
    const { view, cleanup } = mountView(doc);
    try {
      const secondFrom = doc.lastIndexOf('| a');
      const first = cellEl(view, 0, 0, 0);
      mouse(first, 'mousedown');
      first.textContent = 'one, now longer';

      // Committing the first cell shifts the second table down the document.
      mouse(cellEl(view, secondFrom, 0, 1), 'mousedown');
      expect(view.state.doc.toString()).toContain('| one, now longer |');
      await frame();

      const shifted = secondFrom + 'one, now longer'.length - 'one'.length;
      const editing = view.dom.querySelector<HTMLElement>('.cm-md-cell-editing');
      expect(editing).not.toBeNull();
      expect(editing!.dataset.tableFrom).toBe(String(shifted));
      expect(editing!.dataset.row).toBe('0');
      expect(editing!.dataset.col).toBe('1');
      expect(view.state.field(focusedCellField)).toEqual({ tableFrom: shifted, row: 0, col: 1 });
    } finally {
      cleanup();
    }
  });
});
