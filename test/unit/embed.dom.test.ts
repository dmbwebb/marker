import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import * as MarkerEmbed from '../../src/embed/index';
import type { MarkerEmbedConfig, MarkerEmbedHandle } from '../../src/embed/index';

// jsdom lacks Range.getClientRects, which drawSelection's measure phase calls.
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('MarkerEmbed', () => {
  let parent: HTMLElement;
  let handle: MarkerEmbedHandle | null = null;
  let onChange: ReturnType<typeof vi.fn>;
  let onChangeMarks: ReturnType<typeof vi.fn>;
  let onLink: ReturnType<typeof vi.fn>;

  function create(markdown: string, options: Partial<MarkerEmbedConfig> = {}): MarkerEmbedHandle {
    parent = document.createElement('div');
    document.body.append(parent);
    onChange = vi.fn();
    onChangeMarks = vi.fn();
    onLink = vi.fn();
    handle = MarkerEmbed.create({ parent, markdown, onChange, onChangeMarks, onLink, ...options });
    return handle;
  }

  afterEach(() => {
    handle?.destroy();
    handle = null;
    parent?.remove();
  });

  it('exposes API version 1 and the build revision', () => {
    expect(MarkerEmbed.apiVersion).toBe(1);
    expect(typeof MarkerEmbed.revision).toBe('string');
  });

  it('has no word count, leaving Option+Shift+W to the host', () => {
    create('Some words here');
    const event = new KeyboardEvent('keydown', {
      key: '„', code: 'KeyW', altKey: true, shiftKey: true, bubbles: true, cancelable: true,
    });
    parent.querySelector('.cm-content')!.dispatchEvent(event);
    expect(parent.querySelector('.cm-md-wordcount')).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });

  it('needs a parent element', () => {
    expect(() => MarkerEmbed.create({ markdown: '' } as unknown as MarkerEmbedConfig)).toThrow(TypeError);
  });

  describe('byte-exact round trip', () => {
    it.each([
      ['front matter', '---\ntitle: Report\ntags: [a, b]\n---\n\n# Heading\n\nBody text.\n'],
      ['leading blank lines', '\n\n\n# Heading\n'],
      ['no final newline', '# Heading\n\nlast line'],
      ['several final newlines', 'text\n\n\n'],
      ['empty', ''],
      ['only a newline', '\n'],
      ['CRLF throughout', '---\r\ntitle: x\r\n---\r\n\r\n# Heading\r\n\r\n- item\r\n'],
      ['tabs, trailing spaces and unicode', '\t- item  \n  * nested \n\u{1F600} emoji and ﻿ bom\n'],
      ['a table and math', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n$$\nx^2\n$$\n'],
    ])('keeps %s', (_name, markdown) => {
      const editor = create(markdown);
      expect(editor.getMarkdown()).toBe(markdown);
      expect(editor.flushEdits()).toBe(markdown);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('hands edits of a CRLF document back with CRLF', () => {
      const editor = create('one\r\ntwo\r\n');
      editor.setSelection(0, 3);
      expect(editor.format('bold')).toBe(true);
      expect(onChange).toHaveBeenLastCalledWith('**one**\r\ntwo\r\n');
      expect(editor.getMarkdown()).toBe('**one**\r\ntwo\r\n');
    });
  });

  it('never calls onChange without a user edit', async () => {
    const editor = create('# One\n\nTwo\n', { changeMarks: true, contents: true });
    editor.updateMarkdown('# One\n\nTwo changed\n', { mark: true });
    editor.updateMarkdown('# One\n\nTwo changed\n\nThree\n');
    editor.nextChange();
    editor.clearChangeMarks();
    editor.setReadOnly(true);
    editor.setReadOnly(false);
    editor.setSelection(2, 4);
    editor.focus();
    editor.getMarkdown();
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    editor.setSelection(0, 0);
    editor.format('heading');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  describe('updateMarkdown and change marks', () => {
    const base = 'a\nb\nc\nd\ne\nf\ng\n';

    it('returns the number of changed regions and marks them', () => {
      const editor = create(base, { changeMarks: true });
      expect(editor.updateMarkdown('a\nB\nc\nd\ne\nF\ng\n', { mark: true })).toBe(2);
      expect(editor.getMarkdown()).toBe('a\nB\nc\nd\ne\nF\ng\n');
      expect(editor.changeMarkCount()).toBe(2);
      expect(onChangeMarks).toHaveBeenLastCalledWith(2);
    });

    it('returns 0 and marks nothing when nothing changed', () => {
      const editor = create(base, { changeMarks: true });
      expect(editor.updateMarkdown(base, { mark: true })).toBe(0);
      expect(editor.changeMarkCount()).toBe(0);
      expect(onChangeMarks).not.toHaveBeenCalled();
    });

    it('counts a pure deletion and a pure insertion', () => {
      const editor = create(base, { changeMarks: true });
      expect(editor.updateMarkdown('a\nc\nd\ne\nf\ng\nh\n', { mark: true })).toBe(2);
      expect(editor.changeMarkCount()).toBe(2);
    });

    it('does not mark without mark: true, or with change marks off', () => {
      const unmarked = create(base, { changeMarks: true });
      expect(unmarked.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n')).toBe(1);
      expect(unmarked.changeMarkCount()).toBe(0);
      unmarked.destroy();
      parent.remove();
      const off = create(base);
      expect(off.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n', { mark: true })).toBe(1);
      expect(off.changeMarkCount()).toBe(0);
      expect(off.nextChange()).toBe(false);
    });

    it('keeps earlier marks through a later unmarked update', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nb\nc\nd\nE\nf\ng\n', { mark: true });
      editor.updateMarkdown('z\ny\na\nb\nc\nd\nE\nf\ng\n');
      expect(editor.changeMarkCount()).toBe(1);
      editor.updateMarkdown('z\ny\na\nb\nc\nd\nE\nf\ng\nh\n', { mark: true });
      expect(editor.changeMarkCount()).toBe(2);
      expect(onChangeMarks).toHaveBeenLastCalledWith(2);
    });

    it('stays out of the undo history', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n', { mark: true });
      expect(editor.undo()).toBe(false);
      expect(editor.getMarkdown()).toBe('a\nB\nc\nd\ne\nf\ng\n');
    });

    it('clears on the first pointer press inside the document', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n', { mark: true });
      parent.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(editor.changeMarkCount()).toBe(1);
      parent.querySelector('.cm-line')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(editor.changeMarkCount()).toBe(0);
      expect(onChangeMarks).toHaveBeenLastCalledWith(0);
    });

    it('clears on the first edit', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n', { mark: true });
      editor.setSelection(0, 1);
      editor.format('bold');
      expect(editor.changeMarkCount()).toBe(0);
      expect(onChangeMarks).toHaveBeenLastCalledWith(0);
    });

    it('clears on request', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nB\nc\nd\ne\nf\ng\n', { mark: true });
      editor.clearChangeMarks();
      expect(editor.changeMarkCount()).toBe(0);
      expect(onChangeMarks).toHaveBeenLastCalledWith(0);
      expect(editor.nextChange()).toBe(false);
    });

    it('steps through the marks with nextChange without editing', () => {
      const editor = create(base, { changeMarks: true });
      editor.updateMarkdown('a\nB\nc\nd\ne\nF\ng\n', { mark: true });
      expect(editor.nextChange()).toBe(true);
      expect(editor.nextChange()).toBe(true);
      expect(editor.nextChange()).toBe(true);
      expect(editor.changeMarkCount()).toBe(2);
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('images', () => {
    const doc = 'Before\n\n![A chart](figures/chart%201.png "Title")\n\nAfter ![](figures/chart%201.png)\n';

    it('shows alt text and fetches nothing by default', () => {
      create(doc);
      expect(parent.querySelector('.cm-md-image-widget img')).toBeNull();
      expect(parent.textContent).toContain('[Image: A chart]');
      expect(parent.textContent).toContain('[Image: image]');
    });

    it('asks the host loader once per source, as written', async () => {
      const loader = vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo=');
      create(doc, { images: loader });
      await flush();
      expect(loader).toHaveBeenCalledTimes(1);
      expect(loader).toHaveBeenCalledWith('figures/chart%201.png');
      const images = [...parent.querySelectorAll('.cm-md-image-widget img')];
      expect(images.length).toBe(2);
      expect(images.every(img => img.getAttribute('src') === 'data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    });

    it('shows Image unavailable when the loader returns null or fails', async () => {
      create('![Plot](a.png)\n\n![](b.png)\n', {
        images: async (src: string) => {
          if (src === 'a.png') return null;
          throw new Error('offline');
        },
      });
      await flush();
      await flush();
      expect(parent.textContent).toContain('Plot · Image unavailable');
      expect(parent.querySelectorAll('.cm-md-image-error').length).toBe(2);
    });
  });

  it('opens the table menu inside the editor, never in document.body', () => {
    create('| a | b |\n| --- | --- |\n| 1 | 2 |\n');
    const cell = parent.querySelector('td[data-row]')!;
    expect(cell).not.toBeNull();
    cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const menu = document.querySelector('.cm-md-table-menu');
    expect(menu).not.toBeNull();
    expect(parent.contains(menu)).toBe(true);
    expect(menu!.parentElement).not.toBe(document.body);
  });

  it('reports link activations with the destination as written', () => {
    create('See [the notes](notes/other.md#part-2) today.');
    const link = parent.querySelector('.cm-md-link-text')!;
    for (const type of ['mousedown', 'mouseup', 'click']) {
      link.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20 }));
    }
    const open = [...parent.querySelectorAll('.cm-link-popup button')].find(b => b.textContent === 'Open ↗') as HTMLButtonElement;
    expect(parent.contains(open)).toBe(true);
    open.click();
    expect(onLink).toHaveBeenCalledWith('notes/other.md#part-2', { metaKey: false, altKey: false, shiftKey: false });
    for (const type of ['mousedown', 'mouseup', 'click']) {
      link.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20, metaKey: true,
      }));
    }
    expect(onLink).toHaveBeenLastCalledWith('notes/other.md#part-2', { metaKey: true, altKey: false, shiftKey: false });
  });

  describe('read-only', () => {
    it('refuses edits but accepts updates, until turned off', () => {
      const editor = create('- [ ] task\n\ntext\n', { readOnly: true, changeMarks: true });
      // Keep the caret off the task line so its checkbox renders.
      editor.setSelection(1000);
      expect(editor.format('bold')).toBe(false);
      parent.querySelector('.cm-md-checkbox-widget')?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      expect(editor.getMarkdown()).toBe('- [ ] task\n\ntext\n');
      expect(parent.querySelector('.cm-editor')!.classList.contains('cm-md-readonly')).toBe(true);
      expect(editor.updateMarkdown('- [ ] task\n\nnew text\n', { mark: true })).toBe(1);
      expect(editor.getMarkdown()).toBe('- [ ] task\n\nnew text\n');
      editor.setReadOnly(false);
      expect(parent.querySelector('.cm-editor')!.classList.contains('cm-md-readonly')).toBe(false);
      parent.querySelector('.cm-md-checkbox-widget')!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      expect(editor.getMarkdown()).toBe('- [x] task\n\nnew text\n');
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('keeps what was typed in a table cell when the host makes the editor read-only', () => {
      const editor = create('| Name |\n|---|\n| Alice |\n\ntext\n');
      parent.querySelector<HTMLElement>('td')!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, buttons: 1 }));
      parent.querySelector<HTMLElement>('.cm-md-cell-editing')!.textContent = 'Carol';
      editor.setReadOnly(true);
      expect(editor.getMarkdown()).toBe('| Name |\n|---|\n| Carol |\n\ntext\n');
      expect(onChange).toHaveBeenLastCalledWith('| Name |\n|---|\n| Carol |\n\ntext\n');
      expect(parent.querySelector('.cm-md-cell-editing')).toBeNull();
    });
  });

  it('applies placeholder, aria-label and spellcheck', () => {
    create('', { placeholder: 'Write here', ariaLabel: 'Report.md', spellcheck: false });
    const content = parent.querySelector('.cm-content')!;
    expect(content.getAttribute('aria-label')).toBe('Report.md');
    expect(content.getAttribute('spellcheck')).toBe('false');
    expect(parent.querySelector('.cm-placeholder')?.textContent).toBe('Write here');
    handle!.destroy();
    parent.remove();
    create('text');
    expect(parent.querySelector('.cm-content')!.getAttribute('spellcheck')).toBe('true');
  });

  it('shows the contents outline only when asked', () => {
    const headings = '# One\n\ntext\n\n## Two\n\ntext\n\n## Three\n';
    create(headings);
    expect(parent.querySelector('.cm-md-toc-host')).toBeNull();
    handle!.destroy();
    parent.remove();
    create(headings, { contents: true });
    expect(parent.querySelector('.cm-md-toc-host')).not.toBeNull();
  });

  it('shows contents only from the requested number of headings', () => {
    const three = '# One\n\ntext\n\n## Two\n\ntext\n\n## Three\n';
    const hidden = (): boolean => (parent.querySelector('.cm-md-toc-host') as HTMLElement).hidden;
    create(three, { contents: { minHeadings: 4 } });
    expect(hidden()).toBe(true);
    handle!.updateMarkdown(`${three}\n## Four\n`);
    expect(hidden()).toBe(false);
    handle!.destroy();
    parent.remove();
    create(three, { contents: true });
    expect(hidden()).toBe(false);
    handle!.destroy();
    parent.remove();
    create('# One\n\n## Two\n', { contents: {} });
    expect(hidden()).toBe(false);
  });

  it('draws conflict marks and scrolls to marks through the handle', () => {
    const editor = create('a\nb\nc\nd\n', { changeMarks: true });
    expect(editor.markRegions([{ from: 2, to: 3 }], 'conflict')).toBe(1);
    editor.updateMarkdown('a\nb\nc\nD\n', { mark: true });
    expect(editor.scrollToRegion(0, 'conflict')).toBe(true);
    expect(editor.scrollToRegion(0, 'change')).toBe(true);
    expect(editor.scrollToRegion(1, 'change')).toBe(false);
    parent.querySelector('.cm-line')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(editor.changeMarkCount()).toBe(0);
    expect(editor.markRegions([], 'conflict')).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('formats with the toolbar actions', () => {
    const editor = create('- one\n- two');
    editor.setSelection(0, editor.getMarkdown().length);
    expect(editor.format('task')).toBe(true);
    expect(editor.getMarkdown()).toBe('- [ ] one\n- [ ] two');
    expect(editor.format('task')).toBe(true);
    expect(editor.getMarkdown()).toBe('one\ntwo');
    expect(editor.format('unknown')).toBe(false);
    expect(editor.undo()).toBe(true);
    expect(editor.getMarkdown()).toBe('- [ ] one\n- [ ] two');
    expect(editor.redo()).toBe(true);
    expect(editor.getMarkdown()).toBe('one\ntwo');
  });

  it('Task skips blank lines, as Bullet and Number do', () => {
    const editor = create('a\n\nb');
    editor.setSelection(0, editor.getMarkdown().length);
    expect(editor.format('task')).toBe(true);
    expect(editor.getMarkdown()).toBe('- [ ] a\n\n- [ ] b');
    editor.setSelection(0, editor.getMarkdown().length);
    expect(editor.format('task')).toBe(true);
    expect(editor.getMarkdown()).toBe('a\n\nb');
  });

  it('puts a line-start caret after a new task marker, so typing goes into the task', () => {
    const editor = create('first\n\nsecond');
    editor.setSelection(7);
    expect(editor.format('task')).toBe(true);
    expect(editor.getMarkdown()).toBe('first\n\n- [ ] second');
    const view = EditorView.findFromDOM(parent.querySelector('.cm-editor') as HTMLElement)!;
    expect(view.state.selection.main.head).toBe(13);
  });

  it('destroys cleanly and only once', () => {
    const editor = create('text');
    expect(parent.classList.contains('marker-embed')).toBe(true);
    editor.destroy();
    editor.destroy();
    expect(parent.querySelector('.cm-editor')).toBeNull();
    expect(parent.classList.contains('marker-embed')).toBe(false);
    expect(editor.updateMarkdown('other')).toBe(0);
    expect(editor.format('bold')).toBe(false);
    expect(editor.nextChange()).toBe(false);
    expect(editor.hasFocus()).toBe(false);
    expect(editor.getMarkdown()).toBe('text');
  });
});
