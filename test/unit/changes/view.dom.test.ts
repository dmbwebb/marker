import { afterEach, describe, expect, it } from 'vitest';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { createEditor, type EditorHandle } from '../../../src/webview/core';
import { changes, changesController, OUTSIDE_COLOUR, OUTSIDE_ICON, type ChangesController } from '../../../src/webview/changes/index';
import { paneSpec } from '../../../src/webview/changes/pane';
import { renderHistory } from '../../../src/webview/changes/history';
import { railItems, railPanels, registerRail, type RailService } from '../../../src/webview/rail-api';
import { fakeHost, textAt, VERSIONS, type FakeHost } from './fixture';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

interface TestRail extends RailService {
  open: string | null;
  body: HTMLElement;
  toasts: Array<{ message: string; action?: { label: string; run(): void } }>;
  pulses: string[];
  refreshes: number;
}

/** A RailService that renders the open panel into a detached body, as the rail would. */
function testRail(view: EditorView): TestRail {
  let cleanup: (() => void) | void;
  const rail: TestRail = {
    open: null,
    body: document.createElement('div'),
    toasts: [],
    pulses: [],
    refreshes: 0,
    openPanel(id) {
      const panel = view.state.facet(railPanels).find(p => p.id === id);
      if (!panel || rail.open === id) return;
      rail.open = id;
      cleanup = panel.render(view, rail.body, document.createElement('span'));
    },
    closePanel() {
      const id = rail.open;
      if (!id) return;
      rail.open = null;
      if (typeof cleanup === 'function') cleanup();
      rail.body.replaceChildren();
      view.state.facet(railPanels).find(p => p.id === id)?.onClose?.(view);
    },
    togglePanel(id) { if (rail.open === id) rail.closePanel(); else rail.openPanel(id); },
    panelOpen: () => rail.open,
    refresh: () => { rail.refreshes++; },
    run(id) { view.state.facet(railItems).find(i => i.id === id)?.run(view, document.body); },
    showPopover: () => () => {},
    toast: (message, action) => { rail.toasts.push({ message, action }); },
    pulse: id => { rail.pulses.push(id); },
  };
  registerRail(view, rail);
  return rail;
}

let editor: EditorHandle | null = null;
let rail: TestRail;
let host: FakeHost;
let ctrl: ChangesController;
const edits: string[] = [];

const settle = async (ms = 0): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, ms));
};

async function setup(content = textAt(4), h = fakeHost()): Promise<void> {
  host = h;
  edits.length = 0;
  const parent = document.createElement('div');
  document.body.append(parent);
  editor = createEditor({
    parent,
    content,
    contents: false,
    comments: { author: 'Duncan' },
    onEdit: c => edits.push(c),
    onOpenLink: () => {},
    extensions: changes(host),
  });
  rail = testRail(editor.view);
  ctrl = changesController(editor.view)!;
  await settle();
}

async function openView(): Promise<void> {
  ctrl.open();
  await settle();
}

const view = (): EditorView => editor!.view;
const q = <T extends Element = HTMLElement>(sel: string): T | null => view().dom.querySelector<T>(sel);
const qa = (sel: string): HTMLElement[] => [...view().dom.querySelectorAll<HTMLElement>(sel)];
const barText = (): string => q('.cm-md-chg-bar')?.textContent ?? '';
const editable = (): string | null => view().contentDOM.getAttribute('contenteditable');
const changeIndex = (text: string): number => ctrl.comparison!.changes.findIndex(c => ctrl.comparison!.b.slice(c.bFrom, c.bTo) === text);
const item = (id: string) => view().state.facet(railItems).find(i => i.id === id)!;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
});

describe('rail items', () => {
  it('adds Stamp with Option+Shift+S and Changes to the versions group, and the Changes panel', async () => {
    await setup();
    expect(item('stamp')).toMatchObject({ label: 'Stamp', group: 'versions' });
    expect(item('stamp').shortcut).toBe('⌥⇧S');
    expect(item('changes')).toMatchObject({ label: 'Changes', group: 'versions' });
    expect(item('stamp').order).toBeLessThan(item('changes').order);
    expect(view().state.facet(railPanels).map(p => p.id)).toContain('changes');
  });

  it('dots the stamp when the text differs from the newest commit, not when it matches', async () => {
    await setup();
    await settle(20);
    expect(item('stamp').dot!(view())).toBe(true);
    editor!.destroy();
    document.body.replaceChildren();
    await setup(textAt(2));
    expect(item('stamp').dot!(view())).toBe(false);
  });

  it('disables the stamp with the reason in plain words', async () => {
    const h = fakeHost();
    h.statusValue = { git: 'none', reason: 'not in a git repository' };
    await setup(textAt(4), h);
    expect(item('stamp').disabled!(view())).toBe('not in a git repository');
    expect(item('stamp').dot!(view())).toBe(false);
    const ignored = fakeHost();
    ignored.statusValue = { git: 'ignored' };
    editor!.destroy();
    await setup(textAt(4), ignored);
    expect(item('stamp').disabled!(view())).toBe('ignored by git');
  });

  it('says the host’s own reason in the history panel when git is unreachable for another cause', () => {
    const note = (reason?: string) => {
      const body = document.createElement('div');
      renderHistory(body, {
        versions: [], status: { git: 'none', ...(reason ? { reason } : {}) },
        from: null, to: 'now', nowMeta: '', sessionOpen: null,
      }, () => {});
      return body.querySelector('.cm-md-chg-note')?.textContent;
    };
    const restart = 'Marker needs a restart (quit and reopen) to read this file’s history.';
    expect(note(restart)).toBe(restart);
    expect(note('This file is not in a git repository.')).toMatch(/^Not in a git repository, so stamps and commits are off/);
    expect(note()).toMatch(/^Not in a git repository/);
  });

  it('marks Changes active while the view is on', async () => {
    await setup();
    expect(item('changes').active!(view())).toBe(false);
    item('changes').run(view(), document.body);
    expect(item('changes').active!(view())).toBe(true);
  });

  it('keeps the outside-edit face in one pair of constants (teal sparkle)', () => {
    expect(OUTSIDE_COLOUR).toBe('#0f8b8d');
    expect(OUTSIDE_ICON).toContain('M8 2.4c.5 3 2.4 5 5.6 5.6');
  });
});

describe('stamping', () => {
  it('stamps once with Option+Shift+S without typing its macOS character', async () => {
    await setup();
    const before = view().state.doc.toString();
    const press = (init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Í', code: 'KeyS', keyCode: 83, altKey: true, shiftKey: true,
        bubbles: true, cancelable: true, ...init,
      });
      view().contentDOM.dispatchEvent(event);
      return event;
    };
    expect(press().defaultPrevented).toBe(true);
    expect(press({ repeat: true }).defaultPrevented).toBe(true);
    await settle();
    expect(host.stamps).toBe(1);
    expect(rail.pulses).toEqual(['stamp']);
    expect(view().state.doc.toString()).toBe(before);
    press({ keyCode: 0 });
    await settle();
    expect(host.stamps).toBe(2);
    press({ metaKey: true });
    press({ ctrlKey: true });
    press({ shiftKey: false });
    await settle();
    expect(host.stamps).toBe(2);
  });

  it('stamps in one click: pulse and the short sha', async () => {
    await setup();
    item('stamp').run(view(), document.body);
    expect(item('stamp').disabled!(view())).toBe('stamping…');
    await settle();
    expect(host.stamps).toBe(1);
    expect(rail.pulses).toEqual(['stamp']);
    expect(rail.toasts.map(t => t.message)).toEqual(['Stamped f00dfee']);
  });

  it('says why a stamp failed', async () => {
    const h = fakeHost();
    h.stampResult = { ok: false, error: 'The repository is busy (another git command is running)' };
    await setup(textAt(4), h);
    item('stamp').run(view(), document.body);
    await settle();
    expect(rail.pulses).toEqual([]);
    expect(rail.toasts.map(t => t.message)).toEqual(['The repository is busy (another git command is running)']);
  });

  it('moves a default comparison to the new stamp', async () => {
    await setup();
    await openView();
    expect(barText()).toContain('11 changes');
    host.versions = [{ id: 'git:f00dfeedcafe0000111122223333444455556666', kind: 'stamp', title: 'Marker stamp: x.md', author: 'you', time: Date.now(), sha: 'f00dfee' }, ...VERSIONS];
    host.texts['git:f00dfeedcafe0000111122223333444455556666'] = textAt(4);
    item('stamp').run(view(), document.body);
    await settle(5);
    expect(barText()).toContain('No changes since');
  });
});

describe('the changes view, inline', () => {
  it('edits current text while keeping deleted text and the original comparison, with undo', async () => {
    await setup();
    await openView();
    const original = view().state.doc.toString();
    const baseline = ctrl.comparison!.a;
    const from = original.indexOf('season');
    expect(editable()).toBe('true');
    view().dispatch({ changes: { from, to: from + 6, insert: 'winter' }, selection: { anchor: from + 6 }, userEvent: 'input.type' });
    expect(edits.at(-1)).toContain('dry winter.');
    await settle(70);
    expect(ctrl.comparison!.a).toBe(baseline);
    expect(view().state.selection.main.head).toBe(from + 6);
    expect(qa('.cm-content .cm-md-chg-ins').map(e => e.textContent)).toContain('winter');
    expect(qa('.cm-content .cm-md-chg-del').map(e => e.textContent)).toContain('seasn');
    expect(view().state.doc.toString()).toContain('<!-- Comments (Marker)');
    expect(undo(view())).toBe(true);
    expect(view().state.doc.toString()).toBe(original);
  });

  it('shows the changes since the last stamp, editable, with faces and the bar', async () => {
    await setup();
    await openView();
    expect(barText()).toMatch(/Since\s*Stamp/);
    expect(barText()).toContain('11 changes');
    expect(barText()).toContain('Outside edit');
    expect(editable()).toBe('true');
    expect(qa('.cm-content .cm-md-chg-del').map(e => e.textContent)).toContain('seasn');
    expect(qa('.cm-content .cm-md-chg-ins').map(e => e.textContent)).toContain('season');
    expect(q('.cm-content .cm-md-chg-ins[data-who="outside"]')).not.toBeNull();
    // The reply Claude wrote in the hidden comment block is not a visible change.
    expect(view().contentDOM.textContent).not.toContain('Unweighted');
  });

  it('keeps the caret line editable inline and fully renders it behind a read-only overlay', async () => {
    await setup();
    view().focus();
    expect(q('.cm-md-h1')?.textContent).toContain('#');
    await openView();
    expect(q('.cm-md-h1')?.textContent).toContain('#');
    ctrl.setLayout('side');
    expect(q('.cm-md-h1')?.textContent).toBe('Fieldwork notes: Lakeside');
    q<HTMLButtonElement>('.cm-md-chg-done')!.click();
    expect(q('.cm-md-h1')?.textContent).toContain('#');
  });

  it('filters by who, with counts that add up', async () => {
    await setup();
    await openView();
    const chips = qa('.cm-md-chg-chip').map(b => `${b.querySelector('.cm-md-chg-chip-name')?.textContent ?? 'All'} ${b.querySelector('.cm-md-chg-n')?.textContent}`);
    expect(chips).toEqual(['All 11', 'Outside edit 9', 'You 2']);
    qa('.cm-md-chg-chip').find(b => b.textContent?.includes('You'))!.click();
    expect(barText()).toContain('2 changes');
    expect(qa('.cm-content .cm-md-chg-ins').every(e => e.dataset.who === 'you')).toBe(true);
  });

  it('steps through changes with ↑/↓ when nothing is being typed in', async () => {
    await setup();
    await openView();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(barText()).toContain('1 of 11');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(barText()).toContain('11 of 11');
    expect(q('.cm-md-chg-cur')).not.toBeNull();
  });

  it('leaves ↑/↓ to a focused history row or button', async () => {
    await setup();
    await openView();
    rail.openPanel('changes');
    document.body.append(rail.body);
    const row = rail.body.querySelector<HTMLElement>('.cm-md-chg-tr')!;
    row.focus();
    expect(document.activeElement).toBe(row);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(barText()).toContain('11 changes');
    row.blur();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(barText()).toContain('1 of 11');
  });

  it('reverts a change as an ordinary edit: saved, undoable, with Undo in a toast', async () => {
    await setup();
    await openView();
    ctrl.revert([changeIndex('season')]);
    expect(view().state.doc.toString()).toContain('dry seasn.');
    expect(edits.at(-1)).toContain('dry seasn.');
    expect(rail.toasts.at(-1)?.message).toBe('Reverted');
    await settle(5);
    expect(barText()).toContain('10 changes');
    // The toast's Undo puts it back.
    rail.toasts.at(-1)!.action!.run();
    expect(view().state.doc.toString()).toContain('dry season.');
    await settle(5);
    expect(barText()).toContain('11 changes');
    // And ⌘Z works too.
    ctrl.revert([changeIndex('season')]);
    expect(undo(view())).toBe(true);
    expect(view().state.doc.toString()).toContain('dry season.');
  });

  it('drops the toast’s Undo once ⌘Z has undone the revert, so it cannot apply twice', async () => {
    await setup();
    await openView();
    const original = view().state.doc.toString();
    ctrl.revert([changeIndex('season')]);
    expect(undo(view())).toBe(true);
    expect(view().state.doc.toString()).toBe(original);
    rail.toasts.at(-1)!.action!.run();
    expect(view().state.doc.toString()).toBe(original);
  });

  it('restores deleted text', async () => {
    await setup();
    await openView();
    const i = ctrl.comparison!.changes.findIndex(c => ctrl.comparison!.a.slice(c.aFrom, c.aTo) === 'to ' && c.bFrom === c.bTo);
    const el = q(`[data-chg="${i}"]`) ?? view().dom;
    ctrl.showHover(i, el);
    expect(q('.cm-md-chg-cbar .cm-md-chg-rv')?.textContent).toBe('Restore');
    ctrl.revert([i]);
    expect(view().state.doc.toString()).toContain('Field costs came to to 3.1');
    expect(rail.toasts.at(-1)?.message).toBe('Restored');
  });

  it('shows who and when in the hover bar', async () => {
    await setup();
    await openView();
    const i = changeIndex('season');
    ctrl.showHover(i, q(`[data-chg="${i}"]`)!);
    const bar = q('.cm-md-chg-cbar')!;
    expect(bar.classList.contains('cm-md-chg-cbar-shown')).toBe(true);
    expect(bar.textContent).toContain('Outside edit');
    expect(bar.querySelector('.cm-md-chg-face')?.getAttribute('style')).toContain(OUTSIDE_COLOUR);
    expect(bar.querySelector<HTMLButtonElement>('.cm-md-chg-rv')!.disabled).toBe(false);
  });

  it('a hover bar left up while an outside write renumbers the changes never reverts a different one', async () => {
    await setup();
    await openView();
    const i = changeIndex('season');
    ctrl.showHover(i, q(`[data-chg="${i}"]`)!);
    // An agent writes the file: a new change above shifts every index after it.
    const written = view().state.doc.toString().replace('Fieldwork notes: Lakeside', 'Fieldwork notes: Lakeside, 2026');
    editor!.updateContent(written, undefined, { mark: true });
    await settle(5);
    expect(changeIndex(', 2026')).toBeLessThan(changeIndex('season'));
    q<HTMLButtonElement>('.cm-md-chg-cbar .cm-md-chg-rv')!.click();
    const after = view().state.doc.toString();
    // Either nothing happened (the bar went away) or exactly the hovered change was reverted.
    expect([written, written.replace('dry season.', 'dry seasn.')]).toContain(after);
  });

  it('attributes an outside write that arrives while open, before the host lists it', async () => {
    await setup();
    await openView();
    editor!.updateContent(view().state.doc.toString().replace('Fieldwork notes: Lakeside', 'Fieldwork notes: Lakeside, 2026'), undefined, { mark: true });
    await settle(5);
    const i = changeIndex(', 2026');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(ctrl.comparison!.changes[i].who.author).toBe('outside');
  });
});

describe('reverting around comments', () => {
  const block = (quote: string) => `\n\n<!-- Comments (Marker)\nc1 on "${quote}"\n  Duncan 2026-10-31 12:02: Why?\n-->\n`;
  const host = (older: string): FakeHost => fakeHost(
    [{ id: 'git:old', kind: 'commit', title: 'Older', author: 'claude', time: Date.now() - 60_000, sha: 'aaaaaaa' }],
    { 'git:old': older },
  );
  const firstLine = (): string => view().state.doc.line(1).text;
  const markers = (s: string): string[] => s.match(/<!--\/?c\d+-->/g) ?? [];

  it('keeps a comment on a word whose change is reverted', async () => {
    await setup('The <!--c1-->dog<!--/c1--> sat on the mat.' + block('dog'), host('The cat sat on the mat.\n'));
    await openView();
    const i = ctrl.comparison!.changes.findIndex(c => !c.hidden);
    ctrl.revert([i]);
    expect(firstLine()).toBe('The <!--c1-->cat<!--/c1--> sat on the mat.');
    expect(rail.toasts.at(-1)?.message).toBe('Reverted');
    expect(view().state.doc.toString()).toContain('c1 on "dog"');
  });

  it('puts back exactly the older words, markers paired and in order, change by change', async () => {
    await setup('The big <!--c1-->dog<!--/c1--> lay on the mat.' + block('dog'), host('The cat sat on the mat.\n'));
    await openView();
    for (let guard = 0; guard < 6; guard++) {
      const c = ctrl.comparison?.changes.find(x => !x.hidden);
      if (!c) break;
      ctrl.revert([c.index]);
      await settle(5);
    }
    expect(firstLine().replace(/<!--\/?c\d+-->/g, '')).toBe('The cat sat on the mat.');
    expect(markers(firstLine())).toEqual(['<!--c1-->', '<!--/c1-->']);
  });

  it('refuses, and says so, when the revert would break the comment block', async () => {
    await setup(textAt(4));
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'Source')!.click();
    await settle();
    const before = view().state.doc.toString();
    const reply = ctrl.comparison!.changes.find(c => c.hidden)!;
    ctrl.revert([reply.index]);
    expect(view().state.doc.toString()).toBe(before);
    expect(rail.toasts.at(-1)?.message).toBe('Could not revert: it would break a comment');
    expect(edits).toHaveLength(0);
  });
});

describe('read-only layouts', () => {
  const doc = '# Tasks\n\n- [ ] Call Sam\n\n| Site | Days |\n| --- | --- |\n| Hillside | 2 |\n';
  const older = fakeHost(
    [{ id: 'git:old', kind: 'commit', title: 'Older', author: 'you', time: Date.now() - 60_000, sha: 'aaaaaaa' }],
    { 'git:old': doc.replace('Call Sam', 'Call the team') },
  );

  it('ignore checkbox clicks and any edit except outside writes and Revert', async () => {
    await setup(doc, older);
    await openView();
    ctrl.setLayout('side');
    const box = q('.cm-md-checkbox-widget')!;
    box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(view().state.doc.toString()).toBe(doc);
    // A widget committing an edit directly (a table cell on blur) is refused too.
    view().dispatch({ changes: { from: doc.indexOf('Hillside'), to: doc.indexOf('Hillside') + 7, insert: 'Riverside' } });
    expect(view().state.doc.toString()).toBe(doc);
    expect(edits).toHaveLength(0);
    // Outside writes still land, and Revert still works.
    editor!.updateContent(doc.replace('Hillside', 'Hillside North'));
    expect(view().state.doc.toString()).toContain('Hillside North');
    await settle(5);
    const c = ctrl.comparison!.changes.find(x => ctrl.comparison!.b.slice(x.bFrom, x.bTo).includes('Sam'))!;
    ctrl.revert([c.index]);
    expect(view().state.doc.toString()).toContain('Call the team');
  });

  it('give checkboxes back after Done', async () => {
    await setup(doc, older);
    await openView();
    q<HTMLButtonElement>('.cm-md-chg-done')!.click();
    q('.cm-md-checkbox-widget')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(view().state.doc.toString()).toContain('- [x] Call Sam');
  });

  it('in the editor layout everything edits as usual', async () => {
    await setup(doc, older);
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'In the editor')!.click();
    await settle();
    q('.cm-md-checkbox-widget')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(view().state.doc.toString()).toContain('- [x] Call Sam');
  });
});

describe('leaving the view', () => {
  it('Done, Escape and closing the panel all leave it; the editor is editable again', async () => {
    await setup();
    await openView();
    q<HTMLButtonElement>('.cm-md-chg-done')!.click();
    expect(ctrl.on).toBe(false);
    expect(q('.cm-md-chg-bar')).toBeNull();
    expect(editable()).toBe('true');

    await openView();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(ctrl.on).toBe(false);

    await openView();
    rail.openPanel('changes');
    rail.closePanel();
    expect(ctrl.on).toBe(false);
    expect(qa('.cm-content .cm-md-chg-ins')).toHaveLength(0);
  });

  it('a Changes panel restored while the view is off (⌘/ after Done) brings the view back', async () => {
    await setup();
    // ⌘/ reopens the last panel, which can be Changes after the view was left.
    rail.openPanel('changes');
    await settle(5);
    expect(ctrl.on).toBe(true);
    expect(barText()).toContain('Since');
    // ⌘-click in its timeline compares two versions read-only, and Done gives the editor back.
    rail.body.querySelector<HTMLElement>('.cm-md-chg-tr[data-version="git:9be03f1bbbb"]')!
      .dispatchEvent(new MouseEvent('click', { metaKey: true, bubbles: true }));
    await settle(5);
    expect(barText()).toMatch(/budget notes\s*to\s*Stamp/);
    q<HTMLButtonElement>('.cm-md-chg-done')!.click();
    expect(ctrl.on).toBe(false);
    expect(editable()).toBe('true');
  });

  it('"Since ▾" opens and closes the history without leaving', async () => {
    await setup();
    await openView();
    q<HTMLButtonElement>('.cm-md-chg-since')!.click();
    expect(rail.open).toBe('changes');
    q<HTMLButtonElement>('.cm-md-chg-since')!.click();
    expect(rail.open).toBeNull();
    expect(ctrl.on).toBe(true);
  });

  it('unsubscribes from the host when the editor goes', async () => {
    await setup();
    let calls = 0;
    const list = host.list;
    host.list = async () => { calls++; return list(); };
    editor!.destroy();
    editor = null;
    host.fire();
    await settle();
    expect(calls).toBe(0);
  });
});

describe('the history panel', () => {
  it('lists Now and every version, newest first, with the From tag and an outside face', async () => {
    await setup();
    await openView();
    rail.openPanel('changes');
    const rows = [...rail.body.querySelectorAll<HTMLElement>('.cm-md-chg-tr')];
    expect(rows.map(r => r.querySelector('.cm-md-chg-tt')?.textContent)).toEqual(['Now', 'Outside edit', 'Stamp', 'Add sampling and budget notes', 'Fieldwork notes: first draft']);
    expect(rows[0].textContent).toContain('11 unstamped changes');
    expect(rows[2].querySelector('.cm-md-chg-tag')?.textContent).toBe('From');
    expect(rows[1].querySelector('.cm-md-chg-face[data-who="outside"]')).not.toBeNull();
    expect(rows[3].querySelector('.cm-md-chg-face[data-who="claude"]')).not.toBeNull();
    expect(rows[3].textContent).toContain('9be03f1');
  });

  it('keeps the keyboard on a row chosen with Enter while the timeline redraws', async () => {
    await setup();
    await openView();
    rail.openPanel('changes');
    document.body.append(rail.body);
    const row = (id: string) => rail.body.querySelector<HTMLElement>(`.cm-md-chg-tr[data-version="${id}"]`)!;
    row('git:3d7a110cccc').focus();
    row('git:3d7a110cccc').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle(5);
    expect(barText()).toContain('Fieldwork notes: first draft');
    expect(document.activeElement).toBe(row('git:3d7a110cccc'));
  });

  it('a click compares from that version; ⌘-click sets the other end and shows the older text', async () => {
    await setup();
    await openView();
    rail.openPanel('changes');
    const row = (id: string) => rail.body.querySelector<HTMLElement>(`.cm-md-chg-tr[data-version="${id}"]`)!;
    row('git:3d7a110cccc').click();
    await settle(5);
    expect(barText()).toContain('Fieldwork notes: first draft');
    expect(barText()).toContain('Claude');
    row('git:a41c2e9aaaa').dispatchEvent(new MouseEvent('click', { metaKey: true, bubbles: true }));
    await settle(5);
    expect(barText()).toMatch(/first draft\s*to\s*Stamp/);
    const pane = q('.cm-md-chg-overlay .cm-content');
    expect(pane?.textContent).toContain('weekly rather than');
    expect(pane?.textContent).toContain('dry seasn');
    expect(q('.cm-md-chg-overlay .cm-md-chg-ins')?.textContent).toBe('weekly rather than ');
    // Nothing older than now can be reverted.
    const before = view().state.doc.toString();
    ctrl.revert([0]);
    expect(view().state.doc.toString()).toBe(before);
    // Now brings the comparison back to the present.
    row('now').click();
    await settle(5);
    expect(q('.cm-md-chg-overlay')).toBeNull();
  });
});

describe('layouts', () => {
  it('Source shows the raw Markdown and the hidden comment reply', async () => {
    await setup();
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'Source')!.click();
    await settle();
    const pane = EditorView.findFromDOM(q('.cm-md-chg-overlay .cm-md-chg-source')!)!;
    expect(q('.cm-md-chg-overlay .cm-content')!.textContent).toContain('## What worked');
    const reply = pane.state.doc.toString().indexOf('  Claude 2026-10-31 12:06');
    expect(reply).toBeGreaterThan(0);
    expect(paneSpec(pane.state)!.items.some(i => i.from <= reply && i.to > reply)).toBe(true);
    expect(barText()).toContain('12 changes');
    // The extra one is explained where the count is.
    expect(qa('.cm-md-chg-chip')[0].title).toContain('1 of them only in comment markers or the comment block');
  });

  it('Source shows a deleted comment’s markers as deleted text, not as an empty strike', async () => {
    const block = '\n\n<!-- Comments (Marker)\nc1 on "dog"\n  Duncan 2026-10-31 12:02: Why?\n-->\n';
    const older = 'The <!--c1-->dog<!--/c1--> sat on the mat.' + block;
    await setup('The dog sat on the mat.\n', fakeHost(
      [{ id: 'git:old', kind: 'commit', title: 'Older', author: 'you', time: Date.now() - 60_000, sha: 'aaaaaaa' }],
      { 'git:old': older },
    ));
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'Source')!.click();
    await settle();
    const deleted = qa('.cm-md-chg-overlay .cm-md-chg-del').map(el => el.textContent);
    expect(deleted).toContain('<!--c1-->');
    expect(deleted).toContain('<!--/c1-->');
    expect(qa('.cm-md-chg-overlay .cm-md-chg-delblock').map(el => el.textContent).join('')).toContain('c1 on "dog"');
  });

  it('side by side puts the older text left and now right', async () => {
    await setup();
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'Side by side')!.click();
    await settle();
    expect(q('.cm-md-chg-pane-left .cm-content')!.textContent).toContain('dry seasn');
    expect(q('.cm-md-chg-pane-right .cm-content')!.textContent).toContain('dry season');
    expect(q('.cm-md-chg-pane-left .cm-md-chg-gone')?.textContent).toBe('seasn');
    expect(q('.cm-md-chg-side-head')!.textContent).toContain('Now');
  });

  it('in the editor the document stays editable and new typing becomes a change of yours', async () => {
    await setup();
    await openView();
    qa('.cm-md-chg-toggles button').find(b => b.title === 'In the editor')!.click();
    await settle();
    expect(editable()).toBe('true');
    expect(q('.cm-content .cm-md-chg-soft')).not.toBeNull();
    expect(q('.cm-content .cm-md-chg-wedge')).not.toBeNull();
    const end = view().state.doc.toString().indexOf('the midday heat') + 'the midday heat'.length;
    view().dispatch({ changes: { from: end, insert: ' daily' }, userEvent: 'input.type' });
    await settle(120);
    await new Promise(r => setTimeout(r, 400));
    await settle();
    const c = ctrl.comparison!.changes.find(x => ctrl.comparison!.b.slice(x.bFrom, x.bTo).includes('daily'));
    expect(c?.who.author).toBe('you');
  });
});
