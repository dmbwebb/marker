import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EditorView } from '@codemirror/view';

// jsdom doesn't implement Range.getClientRects, which CodeMirror's
// drawSelection measure phase calls for non-empty selections — give it a
// no-op so editor-creating tests don't spew measure-cycle errors.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}

/**
 * Tests for the Marker Mac app bridge (src/macos/editor.ts).
 *
 * The bridge exposes window.marker.loadFile() and window.marker.updateFromDisk()
 * which Swift calls via evaluateJavaScript. Edits post messages to Swift via
 * window.webkit.messageHandlers.editor.postMessage().
 */

describe('Marker Mac bridge', () => {
  let mockPostMessage: ReturnType<typeof vi.fn>;
  let container: HTMLElement;

  beforeEach(() => {
    // Set up mock WKWebView bridge
    mockPostMessage = vi.fn();
    (window as any).webkit = {
      messageHandlers: {
        editor: { postMessage: mockPostMessage },
      },
    };

    // Create editor container
    container = document.createElement('div');
    container.id = 'editor';
    document.body.appendChild(container);

    // Clear any previous marker registration
    delete (window as any).marker;
  });

  afterEach(() => {
    // Clean up DOM
    const dom = container.querySelector<HTMLElement>('.cm-editor');
    if (dom) EditorView.findFromDOM(dom).destroy();
    container.remove();
    delete (window as any).webkit;
    delete (window as any).marker;
    // Reset modules so each test gets a fresh import
    vi.resetModules();
  });

  async function loadBridge(): Promise<void> {
    await import('../../src/macos/editor');
  }

  it('registers window.marker on import', async () => {
    await loadBridge();
    expect((window as any).marker).toBeDefined();
    expect(typeof (window as any).marker.loadFile).toBe('function');
    expect(typeof (window as any).marker.updateFromDisk).toBe('function');
  });

  it('loadFile creates an editor with the given content', async () => {
    await loadBridge();
    (window as any).marker.loadFile('# Hello Marker', 'file:///path/');
    const cmEditor = container.querySelector('.cm-editor');
    expect(cmEditor).toBeTruthy();
  });

  it('loadFile renders content in CodeMirror', async () => {
    await loadBridge();
    (window as any).marker.loadFile('# Hello Marker', 'file:///path/');
    const cmContent = container.querySelector('.cm-content');
    expect(cmContent).toBeTruthy();
    expect(cmContent!.textContent).toContain('Hello Marker');
  });

  it('loadFile renders report pipe tables as table widgets', async () => {
    await loadBridge();
    const introParagraphs = Array.from(
      { length: 180 },
      (_, i) => `Paragraph ${i + 1}: enough preceding content to put the table beyond the initial viewport parser budget.`
    );
    const content = [
      ...introParagraphs,
      '',
      'Before',
      '',
      '| PDF | Source | Role |',
      '|---|---|---|',
      '| `smith_2007_a_controlled_trial.pdf` | Smith 2007 | primary |',
      '| `jones_2010_collaborative_care.pdf` | **Jones 2010a** | primary |',
      '',
      'After',
    ].join('\n');

    (window as any).marker.loadFile(content, 'file:///path/');
    const cmEditor = container.querySelector('.cm-editor') as HTMLElement;
    const view = EditorView.findFromDOM(cmEditor);
    expect(view).toBeTruthy();
    view.dispatch({
      selection: { anchor: content.indexOf('smith_2007') + 3 },
    });

    expect(container.querySelector('.cm-md-table-wrapper')).toBeTruthy();
    expect(container.textContent).not.toContain('| PDF | Source | Role |');
  });

  it('editing sends save message to Swift bridge', async () => {
    await loadBridge();
    (window as any).marker.loadFile('abc', 'file:///path/');

    // Find the CodeMirror view and dispatch an edit
    const cmEditor = container.querySelector('.cm-editor');
    expect(cmEditor).toBeTruthy();

    // Access the EditorView via CodeMirror's DOM
    // The view is stored on the DOM element
    const view = EditorView.findFromDOM(cmEditor as HTMLElement);
    view.dispatch({ changes: { from: 3, to: 3, insert: 'd' } });
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'save', content: 'abcd' })
    );
  });

  it('commits an unfinished table cell before native Save, Close or Quit reads it', async () => {
    await loadBridge();
    window.marker.loadFile('| Name |\n|---|\n| Alice |', 'file:///path/');
    const cell = container.querySelector<HTMLElement>('td')!;
    expect(cell).toBeTruthy();
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, buttons: 1 }));
    const editing = container.querySelector<HTMLElement>('.cm-md-cell-editing')!;
    expect(editing).toBeTruthy();
    editing.textContent = 'Carol';
    expect(window.marker.flushEdits()).toContain('Carol');
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'save', content: expect.stringContaining('Carol') })
    );
  });

  it('returns null when there is no loaded editor to flush', async () => {
    await loadBridge();
    expect(window.marker.flushEdits()).toBeNull();
  });

  it('encodes pasted image filenames without changing their file identity', async () => {
    await loadBridge();
    window.marker.loadFile('', 'file:///path/');
    window.marker.insertImage('images/fig (1) #50%.png');
    expect(window.marker.flushEdits()).toBe('\n![](images/fig%20%281%29%20%2350%25.png)\n');
  });

  it('resolves images immediately on load and after Save As changes the directory', async () => {
    await loadBridge();
    const content = 'Before\n\n![](images/figure.png)\n';
    window.marker.loadFile(content, 'file:///first/');
    expect(container.querySelector<HTMLImageElement>('.cm-md-image-widget img')?.src).toBe('file:///first/images/figure.png');
    window.marker.updateFromDisk(content, 'file:///second/');
    expect(container.querySelector<HTMLImageElement>('.cm-md-image-widget img')?.src).toBe('file:///second/images/figure.png');
  });

  it('updateFromDisk applies external changes', async () => {
    await loadBridge();
    (window as any).marker.loadFile('# Original', 'file:///path/');

    (window as any).marker.updateFromDisk('# Changed');

    // Verify content changed
    const cmContent = container.querySelector('.cm-content');
    expect(cmContent).toBeTruthy();
    expect(cmContent!.textContent).toContain('Changed');
  });

  it('updateFromDisk does nothing when no editor exists', async () => {
    await loadBridge();
    // Call updateFromDisk without loadFile first — should not throw
    expect(() => {
      (window as any).marker.updateFromDisk('# Test');
    }).not.toThrow();
  });

  it('loadFile replaces previous editor on second call', async () => {
    await loadBridge();
    (window as any).marker.loadFile('# First', 'file:///path1/');
    (window as any).marker.loadFile('# Second', 'file:///path2/');

    // Should only have one editor
    const editors = container.querySelectorAll('.cm-editor');
    expect(editors.length).toBe(1);

    const cmContent = container.querySelector('.cm-content');
    expect(cmContent!.textContent).toContain('Second');
  });

  it('handles empty content', async () => {
    await loadBridge();
    expect(() => {
      (window as any).marker.loadFile('', 'file:///path/');
    }).not.toThrow();

    const cmEditor = container.querySelector('.cm-editor');
    expect(cmEditor).toBeTruthy();
  });

  it('toggleWordCount shows the pill and reports it for the View menu title', async () => {
    await loadBridge();
    (window as any).marker.loadFile('One two three', 'file:///path/');
    mockPostMessage.mockClear();

    (window as any).marker.toggleWordCount();
    expect(container.querySelector('.cm-md-wordcount-shown')).toBeTruthy();
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'wordCount', visible: true });

    (window as any).marker.toggleWordCount();
    expect(container.querySelector('.cm-md-wordcount-shown')).toBeNull();
    expect(mockPostMessage).toHaveBeenLastCalledWith({ type: 'wordCount', visible: false });
  });

  // Swift turns an accepted Cotypist suggestion on an empty list item back
  // into Tab's indent; it needs to know where the caret is, and a way to indent.
  it('reports whether the caret is on an empty list item of the focused document, once per change', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    await loadBridge();
    const doc = '- one\n- \n\n1. a\n2. ';
    (window as any).marker.loadFile(doc, 'file:///path/');
    const reports = () => mockPostMessage.mock.calls.map(([m]) => m).filter(m => m.type === 'emptyListItem').map(m => m.on);
    expect(reports()).toEqual([false]);

    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
    view.focus();
    // CodeMirror notices focus changes 10ms after the DOM event.
    await new Promise(resolve => setTimeout(resolve, 20));
    view.dispatch({ selection: { anchor: doc.indexOf('- \n') + 2 } });
    view.dispatch({ selection: { anchor: doc.length } });
    expect(reports()).toEqual([false, true]);

    view.dispatch({ changes: { from: doc.length, insert: 'b' } });
    expect(reports()).toEqual([false, true, false]);
    view.dispatch({ selection: { anchor: doc.indexOf('- \n') + 2 } });
    expect(reports()).toEqual([false, true, false, true]);

    // Typing elsewhere (a comment reply, the find bar) is Cotypist's to complete.
    const reply = document.createElement('textarea');
    document.body.append(reply);
    reply.focus();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reports().at(-1)).toBe(false);
    reply.remove();
    vi.restoreAllMocks();
  });

  it('indentListItem nests the empty item under the one above, as Tab does', async () => {
    await loadBridge();
    const doc = '1. a\n2. ';
    (window as any).marker.loadFile(doc, 'file:///path/');
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
    view.dispatch({ selection: { anchor: doc.length } });

    expect((window as any).marker.indentListItem()).toBe(true);
    expect(view.state.doc.toString()).toBe('1. a\n   1. ');
  });
});
