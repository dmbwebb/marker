import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorConfig, type EditorHandle } from '../../src/webview/core';
import { getRail, railItems, railPanels, type RailItem, type RailPanel } from '../../src/webview/rail-api';
import { railGutter } from '../../src/webview/rail';
import { commentsField } from '../../src/webview/comments/state';
import { documentFonts } from '../../src/webview/font';

/** vitest.config.ts: whether macos/fonts/ holds the bundled font. */
declare const MARKER_BUNDLED_FONT: boolean;

// jsdom lacks Range.getClientRects, which drawSelection's measure phase calls.
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

// Node's own (file-less) web storage global hides jsdom's, so supply one.
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  clear: () => store.clear(),
});

const DOC = [
  '# Notes',
  '',
  'The <!--c1-->rate<!--/c1--> held.',
  '',
  '## Evidence',
  '',
  'More text.',
  '',
  '## Next steps',
  '',
  '<!-- Comments (Marker)',
  'c1 on "rate"',
  '  Duncan 2026-10-31 14:02: Weighted?',
  '  Claude 2026-10-31 14:05: No.',
  'c2 on "gone" (resolved)',
  '  Duncan 2026-10-30 09:00: Old.',
  '-->',
  '',
].join('\n');

let editor: EditorHandle | null = null;

function setup(overrides: Partial<EditorConfig> = {}): EditorHandle {
  const parent = document.createElement('div');
  document.body.append(parent);
  editor = createEditor({
    parent,
    content: DOC,
    onEdit: () => {},
    onOpenLink: () => {},
    comments: { author: 'Duncan' },
    rail: { peek: false },
    ...overrides,
  });
  return editor;
}

const q = <T extends Element = HTMLElement>(sel: string) => editor!.view.dom.querySelector<T>(sel);
const qa = <T extends Element = HTMLElement>(sel: string) => [...editor!.view.dom.querySelectorAll<T>(sel)];
const button = (id: string) => q<HTMLButtonElement>(`.cm-md-rail-btn[data-id="${id}"]`)!;
const shown = () => q('.cm-md-rail')!.classList.contains('cm-md-rail-shown');
const rail = () => getRail(editor!.view)!;
const panel = () => q<HTMLElement>('.cm-md-rail-panel')!;

function move(x: number, y = 200, target: Element = editor!.view.contentDOM) {
  target.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
}

function type(key = 'a') {
  editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function width(px: number) {
  Object.defineProperty(editor!.view.dom, 'clientWidth', { configurable: true, value: px });
}

function fakeItem(overrides: Partial<RailItem> = {}): RailItem {
  return { id: 'stamp', label: 'Stamp', shortcut: '⌘⌥S', icon: '<svg></svg>', group: 'versions', order: 1, run: vi.fn(), ...overrides };
}

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  store.clear();
  vi.useRealTimers();
});

describe('rail off (VS Code and the embed)', () => {
  it.each([undefined, false] as const)('draws nothing of the rail with rail: %s, keeping the Contents toggle and comments pill', value => {
    setup({ rail: value });
    expect(q('.cm-md-rail')).toBeNull();
    expect(q('.cm-md-rail-panel')).toBeNull();
    expect(q('.cm-md-rail-toast')).toBeNull();
    expect(getRail(editor!.view)).toBeNull();
    expect(editor!.view.state.facet(railItems)).toEqual([]);
    expect(q('.cm-md-toc-toggle')).not.toBeNull();
    expect(q('.cm-md-comments-pill')!.textContent).toBe('1');
    expect(editor!.view.scrollDOM.style.paddingLeft).toBe('');
    // The handle's rail methods are harmless no-ops.
    editor!.runRail('contents');
    editor!.setFont('serif');
    expect(editor!.view.dom.className).not.toMatch(/cm-md-font/);
  });
});

describe('the rail', () => {
  it('draws the built-in buttons and foreign ones by group, with dot separators', () => {
    setup({ extensions: [railItems.of(fakeItem()), railItems.of(fakeItem({ id: 'changes', label: 'Changes', order: 2 }))] });
    const order = [...q('.cm-md-rail')!.children].map(el =>
      el.classList.contains('cm-md-rail-sep') ? '·' : (el as HTMLElement).dataset.id);
    expect(order).toEqual(['contents', 'comments', 'wordcount', '·', 'stamp', 'changes', '·', 'source', 'font']);
    expect(button('comments').getAttribute('aria-label')).toBe('Comments');
    expect(q('.cm-md-rail')!.getAttribute('aria-label')).toBe('Document tools');
  });

  it('replaces the Contents toggle and the comments pill', () => {
    setup();
    expect(q('.cm-md-toc-toggle')).toBeNull();
    expect(q('.cm-md-toc-host')).toBeNull();
    expect(q('.cm-md-comments-pill')).toBeNull();
    // The comments host stays: its classes reserve the margin.
    expect(q('.cm-md-comments-host')).not.toBeNull();
  });

  it('shows badges, dots and disabled buttons from the item callbacks', () => {
    vi.useFakeTimers();
    let dirty = false;
    const run = vi.fn();
    setup({
      extensions: [
        railItems.of(fakeItem({ dot: () => dirty })),
        railItems.of(fakeItem({ id: 'changes', label: 'Changes', order: 2, disabled: () => 'not in a git repository', run })),
      ],
    });
    expect(button('comments').querySelector<HTMLElement>('.cm-md-rail-badge')!.textContent).toBe('1');
    expect(button('comments').querySelector<HTMLElement>('.cm-md-rail-badge')!.hidden).toBe(false);
    expect(button('stamp').querySelector<HTMLElement>('.cm-md-rail-dot')!.hidden).toBe(true);
    dirty = true;
    rail().refresh();
    expect(button('stamp').querySelector<HTMLElement>('.cm-md-rail-dot')!.hidden).toBe(false);

    const off = button('changes');
    expect(off.getAttribute('aria-disabled')).toBe('true');
    expect(off.classList.contains('cm-md-rail-btn-off')).toBe(true);
    off.click();
    expect(run).not.toHaveBeenCalled();

    // Its tooltip gives the reason instead of a shortcut.
    move(10);
    off.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(420);
    const tip = q('.cm-md-rail-tip')!;
    expect(tip.classList.contains('cm-md-rail-tip-shown')).toBe(true);
    // The reason in full after a colon, not muted like a shortcut.
    expect(tip.textContent).toBe('Changes: not in a git repository');
    expect(tip.querySelector('.cm-md-rail-tip-note')).toBeNull();

    // A menu command on a disabled button says why instead of doing nothing.
    rail().run('changes');
    expect(run).not.toHaveBeenCalled();
    expect(q('.cm-md-rail-toast')!.textContent).toBe('Changes: not in a git repository');
  });

  it('calls item methods on the item, and survives one that throws', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    class Counter {
      id = 'stamp'; label = 'Stamp'; icon = ''; group = 'versions' as const; order = 1; n = 4;
      badge() { return String(this.n); }
      run() {}
    }
    setup({ extensions: [railItems.of(new Counter()), railItems.of(fakeItem({ id: 'changes', label: 'Changes', order: 2, dot: () => { throw new Error('boom'); } }))] });
    expect(button('stamp').querySelector('.cm-md-rail-badge')!.textContent).toBe('4');
    expect(button('changes').querySelector<HTMLElement>('.cm-md-rail-dot')!.hidden).toBe(true);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('shows tooltips with shortcuts after a pause, then at once while moving along the rail', () => {
    vi.useFakeTimers();
    setup({ extensions: railItems.of(fakeItem()) });
    move(10);
    const tip = q('.cm-md-rail-tip')!;
    button('wordcount').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(400);
    expect(tip.classList.contains('cm-md-rail-tip-shown')).toBe(false);
    vi.advanceTimersByTime(20);
    expect(tip.textContent).toBe('Word count⌥⇧W');
    button('wordcount').dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: button('stamp') }));
    expect(tip.classList.contains('cm-md-rail-tip-shown')).toBe(false);
    button('stamp').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(0);
    expect(tip.textContent).toBe('Stamp⌘⌥S');
    expect(tip.classList.contains('cm-md-rail-tip-shown')).toBe(true);
  });

  describe('keyboard', () => {
    const KB_DOC = '# A\n\n## B\n\nText here\n\n- item';
    function press(target: Element, key: string, init: KeyboardEventInit = {}) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    }
    const caretOn = (text: string) => editor!.view.dispatch({ selection: { anchor: KB_DOC.indexOf(text) + 1 } });

    it('is one tab stop just before the document, reached with Option+F10, arrows moving along it', () => {
      vi.useFakeTimers();
      setup({ content: KB_DOC });
      const buttons = qa<HTMLButtonElement>('.cm-md-rail-btn');
      expect(editor!.view.dom.firstElementChild).toBe(q('.cm-md-rail'));
      expect(q('.cm-md-rail')!.getAttribute('role')).toBe('toolbar');
      expect(buttons.map(b => b.tabIndex)).toEqual([0, -1, -1, -1, -1]);

      editor!.view.focus();
      expect(press(editor!.view.contentDOM, 'F10', { altKey: true }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(buttons[0]);
      expect(shown()).toBe(true);
      // A button reached by keyboard says what it is at once.
      expect(q('.cm-md-rail-tip')!.classList.contains('cm-md-rail-tip-shown')).toBe(true);
      expect(q('.cm-md-rail-tip')!.textContent).toBe('Contents');

      press(buttons[0], 'ArrowDown');
      expect(document.activeElement).toBe(buttons[1]);
      expect(buttons.map(b => b.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
      press(buttons[1], 'End');
      expect(document.activeElement).toBe(buttons[4]);
      press(buttons[4], 'ArrowDown');
      expect(document.activeElement).toBe(buttons[0]);
      press(buttons[0], 'ArrowUp');
      expect(document.activeElement).toBe(buttons[4]);

      press(buttons[4], 'Escape');
      expect(document.activeElement).toBe(editor!.view.contentDOM);
      vi.advanceTimersByTime(0);
      expect(shown()).toBe(false);
      // It comes back to the button it left.
      press(editor!.view.contentDOM, 'F10', { altKey: true });
      expect(document.activeElement).toBe(buttons[4]);
    });

    it('takes Shift+Tab from the text, but leaves it to lists for outdenting', () => {
      setup({ content: KB_DOC });
      editor!.view.focus();
      caretOn('- item');
      const inList = press(editor!.view.contentDOM, 'Tab', { shiftKey: true });
      expect(document.activeElement).toBe(editor!.view.contentDOM);
      expect(inList.defaultPrevented).toBe(false);
      caretOn('Text here');
      press(editor!.view.contentDOM, 'Tab', { shiftKey: true });
      expect(document.activeElement).toBe(button('contents'));
    });

    it('activates buttons from the keyboard; a popover takes the keyboard and Escape gives it back', () => {
      setup({ content: KB_DOC });
      editor!.view.focus();
      press(editor!.view.contentDOM, 'F10', { altKey: true });
      press(button('contents'), 'End');
      expect(document.activeElement).toBe(button('font'));
      button('font').click(); // Enter or Space on a focused button
      expect(document.activeElement).toBe(q('.cm-md-rail-pop .cm-md-font-tile-system'));
      press(document.activeElement!, 'Escape');
      expect(q('.cm-md-rail-pop')).toBeNull();
      expect(document.activeElement).toBe(button('font'));
      // A pointer click leaves the keyboard in the document.
      editor!.view.focus();
      button('font').click();
      expect(document.activeElement).toBe(editor!.view.contentDOM);
    });

    it.skipIf(!MARKER_BUNDLED_FONT)('opens the font picker on Mod-T with the keyboard on the current font; arrows apply, Return and Mod-T go back', () => {
      const onFontChange = vi.fn();
      setup({ content: KB_DOC, rail: { peek: false, font: 'serif', onFontChange } });
      editor!.view.focus();
      const opened = press(editor!.view.contentDOM, 't', { ctrlKey: true });
      expect(opened.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(q('.cm-md-rail-pop .cm-md-font-tile-serif'));
      press(document.activeElement!, 'ArrowDown');
      expect(document.activeElement).toBe(q('.cm-md-font-tile-anthropic'));
      expect(onFontChange).toHaveBeenLastCalledWith('anthropic');
      expect(editor!.view.dom.classList.contains('cm-md-font-anthropic')).toBe(true);
      press(document.activeElement!, 'ArrowRight'); // wraps to the first
      expect(document.activeElement).toBe(q('.cm-md-font-tile-system'));
      press(document.activeElement!, 'ArrowLeft');
      press(document.activeElement!, 'Home');
      expect(document.activeElement).toBe(q('.cm-md-font-tile-system'));
      press(document.activeElement!, 'End');
      expect(q('.cm-md-font-tile-anthropic')!.getAttribute('aria-checked')).toBe('true');
      press(document.activeElement!, 'Enter');
      expect(q('.cm-md-rail-pop')).toBeNull();
      expect(document.activeElement).toBe(editor!.view.contentDOM);
      expect(onFontChange).toHaveBeenLastCalledWith('anthropic');
      // Mod-T again inside the picker closes it.
      press(editor!.view.contentDOM, 't', { ctrlKey: true });
      expect(q('.cm-md-rail-pop')).not.toBeNull();
      press(document.activeElement!, 't', { ctrlKey: true });
      expect(q('.cm-md-rail-pop')).toBeNull();
      expect(document.activeElement).toBe(editor!.view.contentDOM);
    });

    it('runs View > Font… like Mod-T, with the keyboard in the picker', () => {
      setup({ content: KB_DOC });
      editor!.view.focus();
      editor!.runRail('font');
      expect(document.activeElement).toBe(q('.cm-md-rail-pop .cm-md-font-tile-system'));
    });

    it('leaves Mod-T to the host when there is no rail', () => {
      setup({ content: KB_DOC, rail: undefined });
      editor!.view.focus();
      expect(press(editor!.view.contentDOM, 't', { ctrlKey: true }).defaultPrevented).toBe(false);
    });

    it('puts the keyboard on the current font’s tile, not the first one', () => {
      setup({ content: KB_DOC, rail: { peek: false, font: 'serif' } });
      editor!.view.focus();
      press(editor!.view.contentDOM, 'F10', { altKey: true });
      press(button('contents'), 'End');
      button('font').click();
      expect(document.activeElement).toBe(q('.cm-md-rail-pop .cm-md-font-tile-serif'));
    });
  });

  describe('reveal', () => {
    beforeEach(() => vi.useFakeTimers());

    it('is invisible at rest and appears near the left edge, fading 650ms after the pointer leaves the zone', () => {
      setup();
      expect(shown()).toBe(false);
      move(400);
      expect(shown()).toBe(false);
      move(60);
      expect(shown()).toBe(true);
      move(400);
      vi.advanceTimersByTime(600);
      expect(shown()).toBe(true);
      move(70); // back in the zone: stays
      vi.advanceTimersByTime(700);
      expect(shown()).toBe(true);
      move(300);
      vi.advanceTimersByTime(650);
      expect(shown()).toBe(false);
    });

    it('stays while the pointer is over the rail itself', () => {
      setup();
      move(10);
      move(500, 40, button('font'));
      vi.advanceTimersByTime(2000);
      expect(shown()).toBe(true);
    });

    it('hides at once when typing and stays hidden until the pointer moves 6px', () => {
      setup();
      move(10, 100);
      expect(shown()).toBe(true);
      type('x');
      expect(shown()).toBe(false);
      move(13, 101); // 4px
      expect(shown()).toBe(false);
      move(15, 102); // 7px from where typing started
      expect(shown()).toBe(true);
    });

    it('needs a reference point when typing began before any pointer movement', () => {
      setup();
      type('Enter');
      move(10, 100);
      expect(shown()).toBe(false);
      move(12, 101);
      expect(shown()).toBe(false);
      move(20, 100);
      expect(shown()).toBe(true);
    });

    it('ignores shortcuts and arrow keys', () => {
      setup();
      move(10);
      editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
      editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(shown()).toBe(true);
    });

    it('stays visible while a panel or popover is open, even when typing', () => {
      setup();
      rail().openPanel('contents');
      expect(shown()).toBe(true);
      type();
      move(500);
      vi.advanceTimersByTime(2000);
      expect(shown()).toBe(true);
      rail().closePanel();
      expect(shown()).toBe(false);
      const close = rail().showPopover('font', document.createElement('div'));
      expect(shown()).toBe(true);
      close();
      expect(shown()).toBe(false);
    });

    it('peeks for about 1.6s when the document opens', () => {
      setup({ rail: { peek: true } });
      expect(shown()).toBe(true);
      vi.advanceTimersByTime(1500);
      expect(shown()).toBe(true);
      vi.advanceTimersByTime(150);
      expect(shown()).toBe(false);
    });

    it('peeks by default', () => {
      setup({ rail: {} });
      expect(shown()).toBe(true);
    });

    it('fades after the pointer leaves the editor', () => {
      setup();
      move(10);
      editor!.view.dom.dispatchEvent(new MouseEvent('mouseleave'));
      vi.advanceTimersByTime(460);
      expect(shown()).toBe(false);
    });
  });

  describe('panels', () => {
    function fakePanel(overrides: Partial<RailPanel> = {}) {
      const cleanup = vi.fn();
      const spec: RailPanel = {
        id: 'changes',
        title: 'Changes',
        render: vi.fn((_view, body: HTMLElement, header: HTMLElement) => {
          body.append(Object.assign(document.createElement('p'), { className: 'fake-body', textContent: 'History' }));
          header.append(Object.assign(document.createElement('button'), { className: 'fake-extra' }));
          return cleanup;
        }),
        onClose: vi.fn(),
        ...overrides,
      };
      return { spec, cleanup };
    }

    it('hosts a foreign panel: title, body, header controls and the close button', () => {
      const { spec, cleanup } = fakePanel();
      setup({ extensions: [railPanels.of(spec), railItems.of(fakeItem({ id: 'changes', label: 'Changes', run: v => getRail(v)!.togglePanel('changes'), active: v => getRail(v)!.panelOpen() === 'changes' }))] });
      expect(panel().hidden).toBe(true);
      button('changes').click();
      expect(rail().panelOpen()).toBe('changes');
      expect(panel().hidden).toBe(false);
      expect(panel().querySelector('.cm-md-rail-panel-title')!.textContent).toBe('Changes');
      expect(panel().querySelector('.cm-md-rail-panel-body .fake-body')).not.toBeNull();
      // Extra controls sit before the close button.
      const head = panel().querySelector('.cm-md-rail-panel-head')!;
      expect([...head.querySelectorAll('button')].map(b => b.className)).toEqual(['fake-extra', 'cm-md-rail-icon-btn cm-md-rail-panel-close']);
      expect(button('changes').getAttribute('aria-pressed')).toBe('true');

      panel().querySelector<HTMLButtonElement>('.cm-md-rail-panel-close')!.click();
      expect(rail().panelOpen()).toBeNull();
      expect(panel().hidden).toBe(true);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(spec.onClose).toHaveBeenCalledOnce();
      expect(panel().querySelector('.fake-body')).toBeNull();
      expect(panel().querySelector('.fake-extra')).toBeNull();
      expect(button('changes').getAttribute('aria-pressed')).toBe('false');
    });

    it('opens one panel at a time; a replaced panel is cleaned up without onClose', () => {
      const { spec, cleanup } = fakePanel();
      setup({ extensions: railPanels.of(spec) });
      rail().openPanel('changes');
      rail().openPanel('comments');
      expect(cleanup).toHaveBeenCalledOnce();
      expect(spec.onClose).not.toHaveBeenCalled();
      expect(rail().panelOpen()).toBe('comments');
      expect(qa('.cm-md-rail-panel')).toHaveLength(1);
      rail().togglePanel('comments');
      expect(rail().panelOpen()).toBeNull();
      rail().openPanel('nothing-registered');
      expect(rail().panelOpen()).toBeNull();
    });

    it('closes on Escape inside the panel or in the document, running onClose', () => {
      const { spec } = fakePanel();
      setup({ extensions: railPanels.of(spec) });
      rail().openPanel('changes');
      panel().querySelector('.fake-extra')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(rail().panelOpen()).toBeNull();
      expect(spec.onClose).toHaveBeenCalledTimes(1);

      rail().openPanel('changes');
      editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      expect(rail().panelOpen()).toBeNull();
      expect(spec.onClose).toHaveBeenCalledTimes(2);
    });

    it('takes room beside wide documents and lies over narrow ones', () => {
      setup();
      width(1200);
      rail().openPanel('contents');
      expect(panel().classList.contains('cm-md-rail-panel-inline')).toBe(true);
      rail().closePanel();
      width(700);
      rail().openPanel('contents');
      expect(panel().classList.contains('cm-md-rail-panel-overlay')).toBe(true);
      expect(panel().classList.contains('cm-md-rail-panel-inline')).toBe(false);
      rail().closePanel();
      expect(panel().className).toBe('cm-md-rail-panel');
    });

    it('gives way to a press on the document it lies over, without onClose; a panel beside it stays', () => {
      const { spec, cleanup } = fakePanel();
      setup({ extensions: railPanels.of(spec) });
      const pressDocument = () => editor!.view.contentDOM.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      width(700);
      rail().openPanel('changes');
      pressDocument();
      expect(rail().panelOpen()).toBeNull();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(spec.onClose).not.toHaveBeenCalled();
      // Presses inside the panel itself do not count.
      rail().openPanel('changes');
      panel().querySelector('.fake-body')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(rail().panelOpen()).toBe('changes');
      rail().closePanel();
      width(1200);
      rail().openPanel('changes');
      pressDocument();
      expect(rail().panelOpen()).toBe('changes');
    });

    it('cleans up the open panel when the editor is destroyed', () => {
      const { spec, cleanup } = fakePanel();
      setup({ extensions: railPanels.of(spec) });
      rail().openPanel('changes');
      const view = editor!.view;
      editor!.destroy();
      editor = null;
      expect(cleanup).toHaveBeenCalledOnce();
      expect(spec.onClose).not.toHaveBeenCalled();
      expect(getRail(view)).toBeNull();
      expect(view.dom.querySelector('.cm-md-rail')).toBeNull();
    });
  });

  describe('popovers, toasts and pulse', () => {
    it('shows one popover beside its button, closed by an outside press, Escape or its closer', () => {
      setup();
      const content = Object.assign(document.createElement('div'), { className: 'fake-pop' });
      rail().showPopover('font', content, { width: 252 });
      const pop = q('.cm-md-rail-pop')!;
      expect(pop.contains(content)).toBe(true);
      expect(pop.style.width).toBe('252px');
      expect(pop.getAttribute('aria-label')).toBe('Font');
      expect(button('font').classList.contains('cm-md-rail-btn-on')).toBe(true);
      // Pressing its own button is left to the button's click.
      button('font').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      expect(q('.cm-md-rail-pop')).not.toBeNull();
      editor!.view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      expect(q('.cm-md-rail-pop')).toBeNull();
      expect(button('font').classList.contains('cm-md-rail-btn-on')).toBe(false);

      rail().showPopover('font', content);
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(q('.cm-md-rail-pop')).toBeNull();

      const close = rail().showPopover('font', content);
      const second = rail().showPopover('font', document.createElement('div'));
      expect(qa('.cm-md-rail-pop')).toHaveLength(1);
      close(); // stale: the second stays
      expect(qa('.cm-md-rail-pop')).toHaveLength(1);
      second();
      expect(q('.cm-md-rail-pop')).toBeNull();
    });

    it('toasts a message with an action, and hides it after a few seconds', () => {
      vi.useFakeTimers();
      setup();
      const undo = vi.fn();
      rail().toast('Stamped a1b2c3d', { label: 'Undo', run: undo });
      const toast = q('.cm-md-rail-toast')!;
      expect(toast.classList.contains('cm-md-rail-toast-shown')).toBe(true);
      expect(toast.textContent).toBe('Stamped a1b2c3dUndo');
      toast.querySelector('button')!.click();
      expect(undo).toHaveBeenCalledOnce();
      expect(toast.classList.contains('cm-md-rail-toast-shown')).toBe(false);
      rail().toast('Stamped a1b2c3d');
      expect(toast.classList.contains('cm-md-rail-toast-solo')).toBe(true);
      vi.advanceTimersByTime(4300);
      expect(toast.classList.contains('cm-md-rail-toast-shown')).toBe(false);
    });

    it('pulses a button and shows the rail while it does', () => {
      vi.useFakeTimers();
      setup({ extensions: railItems.of(fakeItem()) });
      rail().pulse('stamp');
      expect(button('stamp').classList.contains('cm-md-rail-press')).toBe(true);
      expect(shown()).toBe(true);
      vi.advanceTimersByTime(800);
      expect(button('stamp').classList.contains('cm-md-rail-press')).toBe(false);
    });

    it('runs a button for a menu command, as a click would', () => {
      const run = vi.fn();
      setup({ extensions: railItems.of(fakeItem({ run })) });
      editor!.runRail('stamp');
      expect(run).toHaveBeenCalledWith(editor!.view, button('stamp'));
      editor!.runRail('missing');
    });
  });
});

describe('features in the rail', () => {
  it('Word count toggles the pill exactly like Option+Shift+W, and shows when it is up', () => {
    const changes: boolean[] = [];
    setup({ onWordCountChange: v => changes.push(v) });
    const pill = q('.cm-md-wordcount')!;
    button('wordcount').click();
    expect(pill.classList.contains('cm-md-wordcount-shown')).toBe(true);
    expect(button('wordcount').getAttribute('aria-pressed')).toBe('true');
    expect(store.get('marker.wordCount')).toBe('on');
    editor!.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: '„', code: 'KeyW', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(pill.classList.contains('cm-md-wordcount-shown')).toBe(false);
    expect(button('wordcount').getAttribute('aria-pressed')).toBe('false');
    expect(changes).toEqual([true, false]);
  });

  it('has no Word count button when the host owns the shortcut', () => {
    setup({ wordCount: false });
    expect(q('[data-id="wordcount"]')).toBeNull();
  });

  describe('Font', () => {
    it('offers the bundled font only when its files were there at build time', () => {
      expect(documentFonts(false).map(f => f.id)).toEqual(['system', 'serif']);
      expect(documentFonts(true).map(f => f.id)).toEqual(['system', 'serif', 'anthropic']);
    });

    it.skipIf(!MARKER_BUNDLED_FONT)('picks System, New York or Anthropic Sans for this document and reports the choice', () => {
      const onFontChange = vi.fn();
      setup({ rail: { peek: false, onFontChange } });
      button('font').click();
      const tiles = qa<HTMLButtonElement>('.cm-md-rail-pop .cm-md-font-tile');
      expect(tiles.map(t => t.textContent)).toEqual(['AaSystem', 'AaNew York', 'AaAnthropic Sans']);
      expect(tiles[0].getAttribute('aria-checked')).toBe('true');
      tiles[1].click();
      expect(editor!.view.dom.classList.contains('cm-md-font-serif')).toBe(true);
      expect(onFontChange).toHaveBeenCalledWith('serif');
      expect(tiles[1].classList.contains('cm-md-font-tile-on')).toBe(true);
      expect(tiles[0].getAttribute('aria-checked')).toBe('false');
      tiles[2].click();
      expect(editor!.view.dom.classList.contains('cm-md-font-anthropic')).toBe(true);
      expect(editor!.view.dom.classList.contains('cm-md-font-serif')).toBe(false);
      tiles[2].click(); // unchanged: not reported again
      expect(onFontChange).toHaveBeenCalledTimes(2);
      // The popover stays until the button is pressed again.
      expect(q('.cm-md-rail-pop')).not.toBeNull();
      button('font').click();
      expect(q('.cm-md-rail-pop')).toBeNull();
      button('font').click();
      expect(q('.cm-md-rail-pop')).not.toBeNull();
    });

    it.skipIf(!MARKER_BUNDLED_FONT)('opens with the stored font, and a host restoring one is not echoed back', () => {
      const onFontChange = vi.fn();
      setup({ rail: { peek: false, font: 'anthropic', onFontChange } });
      expect(editor!.view.dom.classList.contains('cm-md-font-anthropic')).toBe(true);
      editor!.setFont('system');
      expect(editor!.view.dom.className).not.toMatch(/cm-md-font-/);
      editor!.setFont('bogus' as never);
      expect(editor!.view.dom.className).not.toMatch(/cm-md-font-/);
      expect(onFontChange).not.toHaveBeenCalled();
    });

    it('ignores an unknown stored font', () => {
      setup({ rail: { peek: false, font: 'comic' as never } });
      expect(editor!.view.dom.className).not.toMatch(/cm-md-font-/);
    });
  });

  describe('Contents', () => {
    const items = () => qa<HTMLButtonElement>('.cm-md-rail-panel .cm-md-toc-item');

    it('opens today\'s outline in the panel, never by itself', () => {
      vi.stubGlobal('innerWidth', 1600);
      setup();
      width(1600);
      expect(rail().panelOpen()).toBeNull();
      button('contents').click();
      expect(panel().querySelector('.cm-md-rail-panel-title')!.textContent).toBe('Contents');
      expect(items().map(i => i.textContent)).toEqual(['Notes', 'Evidence', 'Next steps']);
      expect(items().filter(i => i.getAttribute('aria-current') === 'location')).toHaveLength(1);
      expect(button('contents').classList.contains('cm-md-rail-btn-on')).toBe(true);
      button('contents').click();
      expect(rail().panelOpen()).toBeNull();
      expect(items()).toHaveLength(0);
      vi.unstubAllGlobals();
    });

    it('keeps its keyboard behaviour; Escape closes the panel and returns to the document', () => {
      setup();
      width(1200);
      rail().openPanel('contents');
      const links = items();
      links[0].focus();
      links[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(links[1]);
      links[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(links[2]);
      links[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(rail().panelOpen()).toBeNull();
      expect(document.activeElement).toBe(editor!.view.contentDOM);
    });

    it('navigates without moving the caret, closing a panel that lies over the document', () => {
      setup();
      width(700);
      rail().openPanel('contents');
      editor!.view.dispatch({ selection: { anchor: 3 } });
      const dispatch = vi.spyOn(editor!.view, 'dispatch');
      items()[2].click();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(editor!.view.state.selection.main.anchor).toBe(3);
      expect(rail().panelOpen()).toBeNull();
    });

    it('is dimmed with a reason until the document has two headings', () => {
      setup({ content: '# Only\n\nText' });
      expect(button('contents').getAttribute('aria-disabled')).toBe('true');
      button('contents').click();
      expect(rail().panelOpen()).toBeNull();
      editor!.view.dispatch({ changes: { from: editor!.view.state.doc.length, insert: '\n\n## Two' } });
      expect(button('contents').hasAttribute('aria-disabled')).toBe(false);
    });

    it('is absent with contents: false', () => {
      setup({ contents: false });
      expect(q('[data-id="contents"]')).toBeNull();
    });
  });

  describe('Comments', () => {
    const list = () => qa('.cm-md-rail-panel .cm-md-cpanel-item');
    const tabs = () => qa<HTMLButtonElement>('.cm-md-rail-panel .cm-md-rail-seg button');

    it('keeps comment text and quotes selectable without opening or rebuilding the row', () => {
      setup();
      rail().openPanel('comments');
      const text = q<HTMLElement>('.cm-md-cpanel-text')!;
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      text.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(false);
      text.click();
      expect(q('.cm-md-cpanel-text')).toBe(text);
      expect(editor!.view.state.field(commentsField).active).toBeNull();
      q<HTMLElement>('.cm-md-cpanel-head')!.click();
      expect(editor!.view.state.field(commentsField).active).toBe('c1');
    });

    it('lists open threads with their text, first comment and replies', () => {
      setup();
      button('comments').click();
      expect(tabs().map(t => t.textContent)).toEqual(['Open 1', 'Resolved 1']);
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      const [item] = list();
      expect(list()).toHaveLength(1);
      expect(item.querySelector('.cm-md-cpanel-quote')!.textContent).toBe('rate');
      expect(item.querySelector('.cm-md-cpanel-author')!.textContent).toBe('Duncan');
      expect(item.querySelector('.cm-md-cpanel-text')!.textContent).toBe('Weighted?');
      expect(item.querySelector('.cm-md-cpanel-replies')!.textContent).toBe('1 reply');
      expect(item.querySelectorAll('.cm-md-cpanel-faces .cm-md-comment-avatar-claude')).toHaveLength(1);
    });

    it('opens the thread and scrolls to its text when chosen', () => {
      setup();
      width(1200);
      rail().openPanel('comments');
      const dispatch = vi.spyOn(editor!.view, 'dispatch');
      list()[0].click();
      expect(editor!.view.state.field(commentsField).active).toBe('c1');
      expect(dispatch.mock.calls[0][0]).toEqual(expect.objectContaining({ effects: expect.arrayContaining([
        expect.objectContaining({ value: expect.objectContaining({ range: expect.objectContaining({ from: DOC.indexOf('rate') }) }) }),
      ]) }));
      // Redrawn in place: the chosen thread is marked.
      expect(list()[0].classList.contains('cm-md-cpanel-item-on')).toBe(true);
      expect(rail().panelOpen()).toBe('comments');
    });

    it('closes a panel lying over the document once a thread is chosen', () => {
      setup();
      width(700);
      rail().openPanel('comments');
      list()[0].click();
      expect(editor!.view.state.field(commentsField).active).toBe('c1');
      expect(rail().panelOpen()).toBeNull();
    });

    it('shows resolved threads under the Resolved tab, as Show resolved did', () => {
      setup();
      rail().openPanel('comments');
      tabs()[1].click();
      expect(editor!.view.state.field(commentsField).showResolved).toBe(true);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(list().map(i => i.dataset.id)).toEqual(['c2']);
      expect(list()[0].classList.contains('cm-md-cpanel-item-resolved')).toBe(true);
      tabs()[0].click();
      expect(editor!.view.state.field(commentsField).showResolved).toBe(false);
    });

    it('hides the margin cards from its header, keeping count marks so threads stay findable', () => {
      setup();
      // A wide scroller: margin cards.
      Object.defineProperty(editor!.view.scrollDOM, 'clientWidth', { configurable: true, value: 1200 });
      editor!.view.requestMeasure();
      editor!.view.measure();
      editor!.view.measure();
      expect(q('.cm-md-comments-host')!.classList.contains('cm-md-comments-margin')).toBe(true);
      expect(qa('.cm-md-comment-card')).toHaveLength(1);
      expect(q('.cm-md-comment-mark')).toBeNull();

      rail().openPanel('comments');
      const toggle = q<HTMLButtonElement>('.cm-md-rail-panel .cm-md-cpanel-cards')!;
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(toggle.title).toBe('Hide margin cards');
      toggle.click();
      expect(editor!.view.state.field(commentsField).cardsHidden).toBe(true);
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(toggle.title).toBe('Show margin cards');
      editor!.view.measure();
      editor!.view.measure();
      expect(q('.cm-md-comments-host')!.classList.contains('cm-md-comments-compact')).toBe(true);
      expect(qa('.cm-md-comment-card')).toHaveLength(0);

      // With the panel closed the marks still show where the threads are, and open them as popovers.
      rail().closePanel();
      const mark = q<HTMLButtonElement>('.cm-md-comment-mark')!;
      expect(mark).not.toBeNull();
      mark.click();
      editor!.view.measure();
      expect(q('.cm-md-comment-card-on.cm-md-comment-card-pop')?.dataset.id).toBe('c1');
    });

    it('redraws only when what it lists changes, keeping the keyboard on its item', () => {
      setup();
      rail().openPanel('comments');
      const item = list()[0];
      const tabsBefore = tabs()[0];
      item.focus();
      // Typing outside any commented text redraws nothing.
      editor!.view.dispatch({ changes: { from: DOC.indexOf('More text'), insert: 'x' } });
      expect(list()[0]).toBe(item);
      expect(tabs()[0]).toBe(tabsBefore);
      expect(document.activeElement).toBe(item);
      // A reply from disk redraws the list; the keyboard stays on that thread.
      const doc = editor!.view.state.doc.toString();
      editor!.updateContent(doc.replace('Claude 2026-10-31 14:05: No.', 'Claude 2026-10-31 14:05: No.\n  Claude 2026-10-31 14:07: Done.'));
      expect(list()[0]).not.toBe(item);
      expect(list()[0].querySelector('.cm-md-cpanel-replies')!.textContent).toBe('2 replies');
      expect(document.activeElement).toBe(list()[0]);
    });

    it('follows changes from disk and keeps the badge in step', () => {
      setup();
      rail().openPanel('comments');
      const next = DOC.replace('c2 on "gone" (resolved)', 'c2 on "gone"');
      editor!.updateContent(next);
      expect(tabs().map(t => t.textContent)).toEqual(['Open 2', 'Resolved 0']);
      expect(button('comments').querySelector('.cm-md-rail-badge')!.textContent).toBe('2');
    });

    it('says how to comment when there are none', () => {
      setup({ content: '# A\n\n## B\n' });
      rail().openPanel('comments');
      expect(q('.cm-md-rail-panel .cm-md-rail-empty')!.textContent).toBe('No open commentsSelect text and press ⌘⌥M to comment.');
      expect(button('comments').querySelector<HTMLElement>('.cm-md-rail-badge')!.hidden).toBe(true);
    });
  });
});

describe('railGutter', () => {
  // The text must start 70px in (the buttons end at 45px); the column's own
  // inset is 16px, so the margin beside it needs 54px.
  it('needs nothing where the margin beside the text column already leaves the gap', () => {
    expect(railGutter(1400, 0, 800, 16)).toBe(0);
    expect(railGutter(908, 0, 800, 16)).toBe(0);
  });

  it('pads just enough when centring leaves too little margin', () => {
    // Slack 60: padding p moves the text by p/2, so p = 2 * 54 - 60.
    expect(railGutter(860, 0, 800, 16)).toBe(48);
    // The comment margin's 320px on the right leaves 80px of slack.
    expect(railGutter(1200, 320, 800, 16)).toBe(28);
  });

  it('pads the whole gap when the text already fills the width', () => {
    expect(railGutter(700, 44, 800, 16)).toBe(54);
    expect(railGutter(820, 0, 800, 16)).toBe(54);
    expect(railGutter(700, 0, NaN, 16)).toBe(54);
  });

  it('needs nothing when the column is inset far enough already (the changes view)', () => {
    expect(railGutter(700, 0, 800, 106)).toBe(0);
  });
});
