import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorHandle } from '../../src/webview/core';
import { Text } from '@codemirror/state';
import {
  changeMarkRegions, changeMarksField, conflictMarksField, lineRegion, markRegionsOf, mergeRegions,
} from '../../src/webview/change-marks';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

describe('mergeRegions', () => {
  it('merges changed lines that overlap or touch', () => {
    expect(mergeRegions([{ from: 10, to: 14 }, { from: 0, to: 4 }, { from: 5, to: 8 }]))
      .toEqual([{ from: 0, to: 8 }, { from: 10, to: 14 }]);
  });

  it('absorbs deletion bars that border changed lines', () => {
    expect(mergeRegions([{ from: 0, to: 4 }, { from: 5, to: 5, deletion: 'before' }])).toEqual([{ from: 0, to: 4 }]);
    expect(mergeRegions([{ from: 5, to: 5, deletion: 'before' }, { from: 5, to: 9 }])).toEqual([{ from: 5, to: 9 }]);
    expect(mergeRegions([{ from: 0, to: 4 }, { from: 5, to: 5, deletion: 'after' }]))
      .toEqual([{ from: 0, to: 4 }, { from: 5, to: 5, deletion: 'after' }]);
  });
});

describe('lineRegion', () => {
  const doc = Text.of(['Dear Ana,', '', 'Thanks.', '', '', 'Duncan']);
  // Line starts: 0, 10, 11, 19, 20, 21.

  it('covers whole lines and leaves out blank lines at either edge', () => {
    expect(lineRegion(doc, { from: 10, to: 19 })).toEqual({ from: 11, to: 18 });
    expect(lineRegion(doc, { from: 3, to: 12 })).toEqual({ from: 0, to: 18 });
    expect(lineRegion(doc, { from: 11, to: 27 })).toEqual({ from: 11, to: 27 });
  });

  it('treats an end at the start of a line as excluding that line', () => {
    expect(lineRegion(doc, { from: 0, to: 11 })).toEqual({ from: 0, to: 9 });
  });

  it('turns blank-only regions into a bar and clamps out-of-range offsets', () => {
    expect(lineRegion(doc, { from: 19, to: 20 })).toEqual({ from: 19, to: 19, deletion: 'before' });
    expect(lineRegion(doc, { from: -5, to: 4 })).toEqual({ from: 0, to: 9 });
    expect(lineRegion(doc, { from: 500, to: 900 })).toEqual({ from: 21, to: 27 });
    expect(lineRegion(doc, { from: 18, to: 12 })).toEqual({ from: 11, to: 18 });
  });
});

describe('change marks in the core', () => {
  let editor: EditorHandle;
  let parent: HTMLElement;
  const onEdit = vi.fn();
  const onChangeMarks = vi.fn();

  function setup(content: string, changeMarks = true): EditorHandle {
    parent = document.createElement('div');
    document.body.append(parent);
    onEdit.mockClear();
    onChangeMarks.mockClear();
    editor = createEditor({ parent, content, onEdit, onOpenLink: vi.fn(), changeMarks, onChangeMarks });
    return editor;
  }

  afterEach(() => {
    editor?.destroy();
    parent?.remove();
  });

  it('marks the changed lines in document positions', () => {
    setup('one\ntwo\nthree\nfour\n');
    expect(editor.updateContent('one\nTWO\nthree\nfour\nfive\n', undefined, { mark: true })).toBe(2);
    expect(changeMarkRegions(editor.view.state)).toEqual([{ from: 4, to: 7 }, { from: 19, to: 23 }]);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('maps marks through later unmarked updates', () => {
    setup('one\ntwo\nthree\n');
    editor.updateContent('one\ntwo\nTHREE\n', undefined, { mark: true });
    editor.updateContent('zero\none\ntwo\nTHREE\n');
    const [region] = changeMarkRegions(editor.view.state);
    expect(editor.view.state.sliceDoc(region.from, region.to)).toBe('THREE');
  });

  it('keeps the caret between changed places', () => {
    setup('a\nb\nc\nd\ne\n');
    editor.view.dispatch({ selection: { anchor: 5 } }); // start of "c"
    editor.updateContent('A\nb\nc\nd\nE\n', undefined, { mark: true });
    expect(editor.view.state.selection.main.head).toBe(5);
  });

  it('steps through the marks from the caret, wrapping, without moving it', () => {
    setup('a\nb\nc\nd\ne\nf\n');
    editor.updateContent('A\nb\nC\nd\nE\nf\n', undefined, { mark: true });
    editor.view.dispatch({ selection: { anchor: 3 } }); // inside "b"
    const flashed = (): string => {
      const flash = editor.view.state.field(changeMarksField).flash!;
      return editor.view.state.sliceDoc(flash.from, flash.to);
    };
    expect(editor.nextChange()).toBe(true);
    expect(flashed()).toBe('C');
    expect(editor.nextChange()).toBe(true);
    expect(flashed()).toBe('E');
    expect(editor.nextChange()).toBe(true);
    expect(flashed()).toBe('A');
    expect(editor.view.state.selection.main.head).toBe(3);
  });

  it('turns marked lines a later update deletes into a bar, not a wash on their unchanged neighbour', () => {
    setup('a\nb\n');
    editor.updateContent('a\nNEW\nb\n', undefined, { mark: true });
    editor.updateContent('a\nb\n');
    expect(changeMarkRegions(editor.view.state)).toEqual([{ from: 2, to: 2, deletion: 'before' }]);
    editor.destroy();
    parent.remove();

    setup('a\nb');
    editor.updateContent('a\nb\nEND', undefined, { mark: true });
    editor.updateContent('a\nb');
    expect(changeMarkRegions(editor.view.state)).toEqual([{ from: 3, to: 3, deletion: 'after' }]);
  });

  it('clears on a user edit but not on an external one', () => {
    setup('a\nb\nc\n');
    editor.updateContent('a\nB\nc\n', undefined, { mark: true });
    editor.updateContent('a\nB\nc\nd\n');
    expect(editor.changeMarkCount()).toBe(1);
    editor.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(editor.changeMarkCount()).toBe(0);
    expect(onChangeMarks).toHaveBeenLastCalledWith(0);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('leaves the blank line before an added paragraph unmarked', () => {
    setup('Thanks.\n\nDuncan\n');
    editor.updateContent('Thanks.\n\nDuncan\n\nPS: the room is booked.\n', undefined, { mark: true });
    const [region] = changeMarkRegions(editor.view.state);
    expect(editor.view.state.sliceDoc(region.from, region.to)).toBe('PS: the room is booked.');
  });

  it('shows a bar, not a wash, for a change that only adds a blank line', () => {
    setup('one\ntwo\n');
    editor.updateContent('one\n\ntwo\n', undefined, { mark: true });
    expect(changeMarkRegions(editor.view.state)).toEqual([{ from: 4, to: 4, deletion: 'before' }]);
  });

  it('scrolls to a change by index, and Next continues after it', () => {
    setup('a\nb\nc\nd\ne\n');
    editor.updateContent('A\nb\nC\nd\nE\n', undefined, { mark: true });
    const flashed = (): string => {
      const flash = editor.view.state.field(changeMarksField).flash!;
      return editor.view.state.sliceDoc(flash.from, flash.to);
    };
    expect(editor.scrollToRegion(1, 'change')).toBe(true);
    expect(flashed()).toBe('C');
    expect(editor.nextChange()).toBe(true);
    expect(flashed()).toBe('E');
    expect(editor.scrollToRegion(3, 'change')).toBe(false);
    expect(editor.scrollToRegion(-1, 'change')).toBe(false);
    expect(editor.scrollToRegion(0.5, 'change')).toBe(false);
  });

  it('does nothing when change marking is off', () => {
    setup('a\nb\n', false);
    expect(editor.updateContent('a\nB\n', undefined, { mark: true })).toBe(1);
    expect(editor.changeMarkCount()).toBe(0);
    expect(editor.nextChange()).toBe(false);
    editor.clearChangeMarks();
  });

  it('blocks user changes while read-only, but not external updates', () => {
    setup('a\nb\n');
    editor.setReadOnly(true);
    editor.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(editor.view.state.doc.toString()).toBe('a\nb\n');
    editor.updateContent('a\nB\n');
    expect(editor.view.state.doc.toString()).toBe('a\nB\n');
    editor.setReadOnly(false);
    editor.view.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(editor.view.state.doc.toString()).toBe('xa\nB\n');
  });
});

describe('conflict marks', () => {
  let editor: EditorHandle;
  let parent: HTMLElement;
  const doc = 'Title\n\nOne line here.\nTwo line here.\n\nThree.\n';

  function setup(changeMarks = false): EditorHandle {
    parent = document.createElement('div');
    document.body.append(parent);
    editor = createEditor({ parent, content: doc, onEdit: vi.fn(), onOpenLink: vi.fn(), changeMarks });
    return editor;
  }

  afterEach(() => {
    editor?.destroy();
    parent?.remove();
  });

  const marked = (): string[] =>
    markRegionsOf(editor.view.state, 'conflict').map(r => editor.view.state.sliceDoc(r.from, r.to));

  it('marks the whole lines the offsets cover, without needing change marks', () => {
    setup();
    // Part of "One line here." through the line break before "Two".
    expect(editor.markRegions([{ from: 9, to: 22 }], 'conflict')).toBe(1);
    expect(marked()).toEqual(['One line here.']);
  });

  it('survives clicks and edits, mapped through them', () => {
    setup(true);
    editor.markRegions([{ from: 22, to: 36 }], 'conflict');
    parent.querySelector('.cm-line')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    editor.view.dispatch({ changes: { from: 0, insert: 'Intro\n' } });
    editor.updateContent(`New\n${editor.view.state.doc.toString()}`);
    expect(marked()).toEqual(['Two line here.']);
  });

  it('is replaced by the next call, and cleared by an empty one', () => {
    setup();
    editor.markRegions([{ from: 9, to: 9 }, { from: 38, to: 40 }], 'conflict');
    expect(marked()).toEqual(['One line here.', 'Three.']);
    editor.markRegions([{ from: 25, to: 25 }], 'conflict');
    expect(marked()).toEqual(['Two line here.']);
    expect(editor.markRegions([], 'conflict')).toBe(0);
    expect(marked()).toEqual([]);
  });

  it('ignores malformed regions and other kinds', () => {
    setup();
    const bad = [null, { from: 'x', to: 3 }, { from: NaN, to: 1 }, { from: 9, to: 9 }] as unknown as { from: number; to: number }[];
    expect(editor.markRegions(bad, 'conflict')).toBe(1);
    expect(editor.markRegions([{ from: 0, to: 1 }], 'change' as 'conflict')).toBe(0);
    expect(marked()).toEqual(['One line here.']);
  });

  it('keeps conflicts and changes apart, each with its own scroll and flash', () => {
    setup(true);
    editor.updateContent(doc.replace('Three.', 'Three!'), undefined, { mark: true });
    editor.markRegions([{ from: 9, to: 9 }], 'conflict');
    expect(editor.scrollToRegion(0, 'conflict')).toBe(true);
    expect(editor.view.state.field(conflictMarksField).flash).not.toBeNull();
    expect(editor.view.state.field(changeMarksField).flash).toBeNull();
    expect(editor.scrollToRegion(0, 'change')).toBe(true);
    expect(editor.view.state.field(conflictMarksField).flash).toBeNull();
    expect(editor.scrollToRegion(1, 'conflict')).toBe(false);
    editor.clearChangeMarks();
    expect(marked()).toEqual(['One line here.']);
  });
});

describe('front matter safety', () => {
  let editor: EditorHandle;
  let parent: HTMLElement;

  function setup(content: string): EditorHandle {
    parent = document.createElement('div');
    document.body.append(parent);
    editor = createEditor({ parent, content, onEdit: vi.fn(), onOpenLink: vi.fn() });
    return editor;
  }

  afterEach(() => {
    editor?.destroy();
    parent?.remove();
  });

  it('starts the caret after the front matter, without editing', () => {
    const doc = '---\ntitle: Memo\n---\n\n# Memo\n';
    setup(doc);
    expect(editor.view.state.selection.main.head).toBe('---\ntitle: Memo\n---\n'.length);
    expect(editor.view.state.doc.toString()).toBe(doc);
  });

  it('starts at the top without front matter, and at the end of a front-matter-only file', () => {
    setup('# Memo\n');
    expect(editor.view.state.selection.main.head).toBe(0);
    editor.destroy();
    parent.remove();
    setup('---\na: 1\n---');
    expect(editor.view.state.selection.main.head).toBe(12);
  });

  it('pastes an image below the front matter, never before it', () => {
    setup('---\ntitle: Memo\n---\n\nBody\n');
    editor.view.dispatch({ selection: { anchor: 0 } });
    editor.insertImage('shot.png');
    // insertImage's own `\n![](…)\n`, placed at the end of the closing `---`.
    expect(editor.view.state.doc.toString()).toBe('---\ntitle: Memo\n---\n![](shot.png)\n\n\nBody\n');
  });
});
