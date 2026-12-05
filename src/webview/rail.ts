/**
 * The side rail (Marker.app): bare icon buttons in the editor's left margin
 * that open flyout panels, toggle the word count and show popovers. It is
 * invisible at rest and appears when the pointer nears the editor's left edge
 * (or the document has just opened); typing hides it until the pointer moves
 * again, and an open panel or popover keeps it showing.
 *
 * Features add buttons and panels through the facets in rail-api.ts and reach
 * this editor's rail through `getRail(view)`. Everything mounts inside
 * `view.dom`, never `document.body`: the embed scopes its styles there.
 */
import { Facet, Prec, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, type PluginValue, type ViewUpdate } from '@codemirror/view';
import {
  railItems,
  railPanels,
  registerRail,
  type RailGroup,
  type RailItem,
  type RailPanel,
  type RailService,
} from './rail-api';

const GROUPS: readonly RailGroup[] = ['nav', 'versions', 'style'];
/**
 * The text starts at least this far from the editor's left edge: the rail's
 * buttons end at 45px, so this leaves the mockup's 25px gap. Narrow layouts are
 * padded to keep it; wide windows already have it.
 */
const TEXT_CLEARANCE = 70;
/** Below this editor width an open panel overlays the document instead of taking room beside it. */
const PANEL_INLINE_MIN_WIDTH = 760;
const RAIL_TOP = 16;
/** The pointer this close to the editor's left edge shows the rail. */
const EDGE_ZONE = 76;
const HIDE_DELAY = 650;
const LEAVE_DELAY = 450;
const PEEK_MS = 1600;
/** A menu command running a button shows the rail long enough to see it react. */
const RUN_PEEK_MS = 2200;
/** After typing, the pointer must move this far (px) before the rail can show again. */
const TYPING_SLOP = 6;
const TIP_DELAY = 420;
/** A tooltip hidden this recently means the pointer is moving along the rail: the next shows at once. */
const TIP_CHAIN = 600;
const TOAST_MS = 4200;
const PRESS_MS = 750;

const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';

interface RailConfig {
  peek: boolean;
}

const railConfig = Facet.define<RailConfig, RailConfig>({
  combine: values => values[0] ?? { peek: false },
});

/**
 * Left padding the scroller needs so the text starts at least
 * `TEXT_CLEARANCE` from the editor's left edge. The text column is centred
 * with at most `maxWidth` (NaN: no limit) in the scroller's width less its
 * right padding; `inset` is the column's own left padding before the text.
 */
export function railGutter(scrollerWidth: number, paddingRight: number, maxWidth: number, inset: number): number {
  const need = TEXT_CLEARANCE - inset;
  if (need <= 0) return 0;
  if (!Number.isFinite(maxWidth)) return Math.ceil(need);
  // Free width beside the column: padding takes half of it from each side
  // until it runs out, then the column itself narrows.
  const slack = scrollerWidth - paddingRight - maxWidth;
  if (slack <= 0) return Math.ceil(need);
  if (slack / 2 >= need) return 0;
  return Math.ceil(slack >= need ? 2 * need - slack : need);
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  return el;
}

function sortItems(items: readonly RailItem[]): RailItem[] {
  const seen = new Set<string>();
  return items
    .filter(item => !seen.has(item.id) && seen.add(item.id))
    .map((item, index) => ({ item, index }))
    .sort((a, b) =>
      GROUPS.indexOf(a.item.group) - GROUPS.indexOf(b.item.group) || a.item.order - b.item.order || a.index - b.index)
    .map(({ item }) => item);
}

interface Button {
  el: HTMLButtonElement;
  item: RailItem;
  badge: HTMLSpanElement;
  dot: HTMLSpanElement;
}

interface Measured {
  inline: boolean;
  gutter: number;
  top: number;
}

class RailView implements PluginValue {
  private rail = element('nav', 'cm-md-rail');
  private tip = element('div', 'cm-md-rail-tip');
  private panel = element('aside', 'cm-md-rail-panel');
  private panelTitle = element('b', 'cm-md-rail-panel-title');
  private panelExtra = element('span', 'cm-md-rail-panel-extra');
  private panelBody = element('div', 'cm-md-rail-panel-body');
  private toastEl = element('div', 'cm-md-rail-toast');
  private buttons = new Map<string, Button>();
  private open: { panel: RailPanel; cleanup?: () => void } | null = null;
  private lastPanel = 'contents';
  private pop: { id: string; el: HTMLElement; detach: () => void } | null = null;
  private inline = false;
  private gutter = 0;

  // Reveal state: shown while any of these holds (see sync()).
  private hover = false;
  private peeking = false;
  private typing = false;
  private typedAt: [number, number] | null = null;
  private lastPointer: [number, number] | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private peekTimer: ReturnType<typeof setTimeout> | null = null;

  private tipTimer: ReturnType<typeof setTimeout> | null = null;
  private tipFor: string | null = null;
  private tipHiddenAt = -Infinity;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private unregister: () => void;
  readonly service: RailService;

  constructor(private view: EditorView) {
    // One tab stop (arrow keys move along it), just before the document:
    // Shift+Tab from the text (outside list lines) or Option+F10 reaches it.
    this.rail.setAttribute('role', 'toolbar');
    this.rail.setAttribute('aria-orientation', 'vertical');
    this.rail.setAttribute('aria-label', 'Document tools');
    this.rail.addEventListener('mousedown', e => {
      // The document keeps focus (and its caret) when a button is pressed.
      if ((e.target as Element).closest('.cm-md-rail-btn')) e.preventDefault();
    });
    this.rail.addEventListener('click', this.onRailClick);
    this.rail.addEventListener('mouseover', this.onRailOver);
    this.rail.addEventListener('mouseout', this.onRailOut);
    this.rail.addEventListener('keydown', this.onRailKeyDown);
    this.rail.addEventListener('focusin', this.onRailFocus);
    this.rail.addEventListener('focusout', e => {
      if (this.rail.contains(e.relatedTarget as Node | null)) return; // moving along the rail
      if (!this.hover) this.hideTip();
      this.sync();
    });

    this.tip.setAttribute('role', 'tooltip');
    this.tip.setAttribute('aria-hidden', 'true');

    const head = element('div', 'cm-md-rail-panel-head');
    const close = element('button', 'cm-md-rail-icon-btn cm-md-rail-panel-close');
    close.type = 'button';
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close');
    close.innerHTML = CLOSE_ICON;
    close.addEventListener('mousedown', e => e.preventDefault());
    close.addEventListener('click', () => this.closePanel(true));
    head.append(this.panelTitle, this.panelExtra, close);
    this.panel.append(head, this.panelBody);
    this.panel.hidden = true;
    this.panel.addEventListener('keydown', this.onPanelKeyDown);

    this.toastEl.setAttribute('role', 'status');

    // Rail and panel first, so the tab order runs rail, panel, document.
    view.dom.prepend(this.rail, this.panel);
    view.dom.append(this.tip, this.toastEl);
    view.dom.addEventListener('mousemove', this.onPointerMove);
    view.dom.addEventListener('mouseleave', this.onPointerLeave);
    view.contentDOM.addEventListener('keydown', this.onTyping);
    view.scrollDOM.addEventListener('pointerdown', this.onDocumentPress);

    this.service = {
      openPanel: id => this.openPanel(id),
      closePanel: () => this.closePanel(true),
      togglePanel: id => (this.open?.panel.id === id ? this.closePanel(true) : this.openPanel(id)),
      panelOpen: () => this.open?.panel.id ?? null,
      refresh: () => this.refresh(),
      run: id => this.runFromHost(id),
      showPopover: (id, content, options) => this.showPopover(id, content, options),
      toast: (message, action) => this.showToast(message, action),
      pulse: id => this.pulse(id),
    };
    this.unregister = registerRail(view, this.service);

    this.draw();
    this.schedule();
    if (view.state.facet(railConfig).peek) this.peek(PEEK_MS);
  }

  update(u: ViewUpdate): void {
    if (u.startState.facet(railItems) !== u.state.facet(railItems)) this.draw();
    else if (u.transactions.length || u.focusChanged) this.refresh();
    if (this.open && !u.state.facet(railPanels).some(p => p.id === this.open!.panel.id)) this.takeDownPanel();
    if (u.geometryChanged) this.schedule();
  }

  destroy(): void {
    // Unregister first: a panel's cleanup can tell the editor is going away.
    this.unregister();
    this.closePopover();
    this.takeDownPanel();
    for (const timer of [this.hideTimer, this.peekTimer, this.tipTimer, this.toastTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    this.view.dom.removeEventListener('mousemove', this.onPointerMove);
    this.view.dom.removeEventListener('mouseleave', this.onPointerLeave);
    this.view.contentDOM.removeEventListener('keydown', this.onTyping);
    this.view.scrollDOM.removeEventListener('pointerdown', this.onDocumentPress);
    this.view.scrollDOM.style.paddingLeft = '';
    for (const el of [this.panel, this.rail, this.tip, this.toastEl]) el.remove();
  }

  /** Toggle the sidebar, restoring the last panel when reopened. */
  toggleSidebar(): boolean {
    if (this.open) {
      this.lastPanel = this.open.panel.id;
      this.closePanel(true);
    } else {
      this.openPanel(this.lastPanel);
    }
    return true;
  }

  /** Escape in the document: closes a popover, then a panel. */
  escape(): boolean {
    if (this.pop) {
      this.closePopover();
      return true;
    }
    if (this.open) {
      this.closePanel(true);
      return true;
    }
    return false;
  }

  /** Option+F10 or Shift+Tab: moves the keyboard into the rail, on the button it last left. */
  focusRail(): boolean {
    const el = this.rovingButton();
    if (!el) return false;
    el.focus();
    return true;
  }

  /* ---------- buttons ---------- */

  private draw(): void {
    const roving = this.rovingButton()?.dataset.id;
    this.hideTip();
    this.rail.replaceChildren();
    this.buttons.clear();
    let group: RailGroup | null = null;
    for (const item of sortItems(this.view.state.facet(railItems))) {
      if (group !== null && item.group !== group) this.rail.append(element('span', 'cm-md-rail-sep'));
      group = item.group;
      const el = element('button', 'cm-md-rail-btn');
      el.type = 'button';
      el.dataset.id = item.id;
      el.setAttribute('aria-label', item.label);
      const icon = element('span', 'cm-md-rail-ico');
      icon.innerHTML = item.icon;
      const badge = element('span', 'cm-md-rail-badge');
      const dot = element('span', 'cm-md-rail-dot');
      el.append(icon, badge, dot);
      this.rail.append(el);
      this.buttons.set(item.id, { el, item, badge, dot });
    }
    const first = (roving && this.buttons.get(roving)) || this.buttons.values().next().value;
    if (first) this.setRoving(first.el);
    this.refresh();
  }

  /** The rail is one tab stop: only this button takes Tab; arrows move along. */
  private setRoving(el: HTMLButtonElement): void {
    for (const b of this.buttons.values()) b.el.tabIndex = b.el === el ? 0 : -1;
  }

  /** The button that holds the rail's tab stop. */
  private rovingButton(): HTMLButtonElement | null {
    return this.rail.querySelector<HTMLButtonElement>('.cm-md-rail-btn[tabindex="0"]');
  }

  private onRailFocus = (e: FocusEvent): void => {
    const el = (e.target as Element).closest<HTMLButtonElement>('.cm-md-rail-btn');
    if (el) this.setRoving(el);
    this.sync();
    // A button reached by keyboard says what it is.
    if (el && this.pop?.id !== el.dataset.id) this.showTip(el.dataset.id ?? '');
  };

  private onRailKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const els = [...this.buttons.values()].map(b => b.el);
    const i = els.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    let next: number;
    switch (e.key) {
      case 'ArrowDown': next = (i + 1) % els.length; break;
      case 'ArrowUp': next = (i - 1 + els.length) % els.length; break;
      case 'Home': next = 0; break;
      case 'End': next = els.length - 1; break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        // A popover first, then back to the document.
        if (this.pop) this.closePopover();
        else this.view.focus();
        return;
      default: return;
    }
    e.preventDefault();
    els[next].focus();
  };

  private refresh(): void {
    for (const { el, item, badge, dot } of this.buttons.values()) {
      const reason = this.reason(item);
      const on = !reason && (this.pop?.id === item.id || this.ask(item, item.active, false));
      el.classList.toggle('cm-md-rail-btn-on', on);
      el.classList.toggle('cm-md-rail-btn-off', !!reason);
      el.setAttribute('aria-pressed', String(on));
      if (reason) el.setAttribute('aria-disabled', 'true');
      else el.removeAttribute('aria-disabled');
      const count = this.ask(item, item.badge, null);
      badge.textContent = count ?? '';
      badge.hidden = !count;
      dot.hidden = !this.ask(item, item.dot, false);
    }
    if (this.tipFor) this.fillTip(this.tipFor);
  }

  /** Reads a button's state without letting one faulty feature break the rail. */
  private ask<T>(item: RailItem, read: ((view: EditorView) => T) | undefined, fallback: T): T {
    if (!read) return fallback;
    try {
      return read.call(item, this.view);
    } catch (error) {
      console.error(error);
      return fallback;
    }
  }

  private reason(item: RailItem): string | null {
    return this.ask(item, item.disabled, null);
  }

  private onRailClick = (e: MouseEvent): void => {
    const el = (e.target as Element).closest<HTMLButtonElement>('.cm-md-rail-btn');
    const button = el && this.buttons.get(el.dataset.id ?? '');
    if (!button) return;
    this.hideTip();
    if (this.reason(button.item)) return;
    button.item.run(this.view, button.el);
    this.refresh();
  };

  /** A menu command: runs the button as a click would, showing the rail so its reaction is seen. */
  private runFromHost(id: string): void {
    const button = this.buttons.get(id);
    if (!button) return;
    this.peek(RUN_PEEK_MS);
    const reason = this.reason(button.item);
    if (reason) {
      this.showToast(`${button.item.label}: ${reason}`);
      return;
    }
    button.item.run(this.view, button.el);
    this.refresh();
  }

  private pulse(id: string): void {
    const el = this.buttons.get(id)?.el;
    if (!el) return;
    this.peek(RUN_PEEK_MS);
    el.classList.remove('cm-md-rail-press');
    void el.offsetWidth; // restart the animation
    el.classList.add('cm-md-rail-press');
    setTimeout(() => el.classList.remove('cm-md-rail-press'), PRESS_MS);
  }

  /* ---------- reveal ---------- */

  private shown(): boolean {
    return this.hover || this.peeking || !!this.open || !!this.pop || this.rail.contains(document.activeElement);
  }

  private sync(): void {
    const shown = this.shown();
    this.rail.classList.toggle('cm-md-rail-shown', shown);
    if (!shown) this.hideTip();
  }

  private clearHide(): void {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private hideAfter(ms: number): void {
    if (!this.hover || this.hideTimer !== null) return;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.hover = false;
      this.sync();
    }, ms);
  }

  private peek(ms: number): void {
    if (this.peekTimer !== null) clearTimeout(this.peekTimer);
    this.peeking = true;
    this.sync();
    this.peekTimer = setTimeout(() => {
      this.peekTimer = null;
      this.peeking = false;
      this.sync();
    }, ms);
  }

  private onPointerMove = (e: MouseEvent): void => {
    const at: [number, number] = [e.clientX, e.clientY];
    if (this.typing) {
      // After typing the rail stays away until the pointer really moves.
      if (!this.typedAt) { this.typedAt = at; return; }
      if (Math.abs(at[0] - this.typedAt[0]) + Math.abs(at[1] - this.typedAt[1]) < TYPING_SLOP) return;
      this.typing = false;
      this.typedAt = null;
    }
    this.lastPointer = at;
    const left = this.view.dom.getBoundingClientRect().left;
    const near = (e.clientX - left) / (this.view.scaleX || 1) < EDGE_ZONE ||
      !!(e.target as Element).closest?.('.cm-md-rail, .cm-md-rail-pop, .cm-md-rail-panel');
    if (near) {
      this.clearHide();
      if (!this.hover) {
        this.hover = true;
        this.sync();
      }
    } else {
      this.hideAfter(HIDE_DELAY);
    }
  };

  private onPointerLeave = (): void => {
    this.clearHide();
    this.hideAfter(LEAVE_DELAY);
  };

  private onTyping = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey) return;
    if (e.key.length !== 1 && e.key !== 'Backspace' && e.key !== 'Delete' && e.key !== 'Enter' && e.key !== 'Tab') return;
    this.typing = true;
    this.typedAt = this.lastPointer;
    this.clearHide();
    this.hover = false;
    if (this.peekTimer !== null) clearTimeout(this.peekTimer);
    this.peekTimer = null;
    this.peeking = false;
    this.sync();
  };

  /* ---------- tooltips ---------- */

  private onRailOver = (e: MouseEvent): void => {
    const el = (e.target as Element).closest<HTMLElement>('.cm-md-rail-btn');
    if (!el || el.dataset.id === this.tipFor) return;
    if (this.tipTimer !== null) clearTimeout(this.tipTimer);
    const id = el.dataset.id ?? '';
    const delay = Date.now() - this.tipHiddenAt < TIP_CHAIN ? 0 : TIP_DELAY;
    this.tipTimer = setTimeout(() => { this.tipTimer = null; this.showTip(id); }, delay);
  };

  private onRailOut = (e: MouseEvent): void => {
    const el = (e.target as Element).closest<HTMLElement>('.cm-md-rail-btn');
    if (el && !el.contains(e.relatedTarget as Node | null)) this.hideTip();
  };

  private fillTip(id: string): void {
    const button = this.buttons.get(id);
    if (!button) return;
    const { label, shortcut } = button.item;
    const reason = this.reason(button.item);
    // Why a button is unavailable is the point of its tooltip: said in full, not muted like a shortcut.
    this.tip.replaceChildren(reason ? `${label}: ${reason}` : label);
    if (!reason && shortcut) this.tip.append(Object.assign(element('span', 'cm-md-rail-tip-note'), { textContent: shortcut }));
  }

  private showTip(id: string): void {
    const button = this.buttons.get(id);
    if (!button || this.pop?.id === id || !this.shown()) return;
    this.fillTip(id);
    this.tipFor = id;
    const root = this.view.dom.getBoundingClientRect();
    const rail = this.rail.getBoundingClientRect();
    const b = button.el.getBoundingClientRect();
    const sx = this.view.scaleX || 1, sy = this.view.scaleY || 1;
    this.tip.style.left = `${Math.round((rail.right - root.left) / sx + 8)}px`;
    this.tip.style.top = `${Math.round((b.top + b.height / 2 - root.top) / sy - this.tip.offsetHeight / 2)}px`;
    this.tip.classList.add('cm-md-rail-tip-shown');
  }

  private hideTip(): void {
    if (this.tipTimer !== null) clearTimeout(this.tipTimer);
    this.tipTimer = null;
    if (this.tipFor === null) return;
    this.tipFor = null;
    this.tipHiddenAt = Date.now();
    this.tip.classList.remove('cm-md-rail-tip-shown');
  }

  /* ---------- panels ---------- */

  private openPanel(id: string): void {
    if (this.open?.panel.id === id) return;
    const panel = this.view.state.facet(railPanels).find(p => p.id === id);
    if (!panel) return;
    this.lastPanel = id;
    this.closePopover();
    this.takeDownPanel();
    this.panel.dataset.panel = id;
    this.panel.setAttribute('aria-label', panel.title);
    this.panelTitle.textContent = panel.title;
    this.panel.hidden = false;
    this.open = { panel };
    this.layoutPanel(this.view.dom.clientWidth >= PANEL_INLINE_MIN_WIDTH);
    const cleanup = panel.render(this.view, this.panelBody, this.panelExtra);
    if (this.open?.panel === panel && typeof cleanup === 'function') this.open.cleanup = cleanup;
    this.hideTip();
    this.refresh();
    this.sync();
    this.schedule();
  }

  /** Closes the open panel; `byUser` (the close button, Escape) also runs its onClose. */
  private closePanel(byUser: boolean): void {
    const open = this.open;
    if (!open) return;
    const hadFocus = this.panel.contains(document.activeElement);
    this.takeDownPanel();
    if (byUser) open.panel.onClose?.(this.view);
    if (hadFocus) this.view.focus();
  }

  /** Takes the open panel down (its cleanup runs) without counting as the user closing it. */
  private takeDownPanel(): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    this.panel.hidden = true;
    this.layoutPanel(false);
    delete this.panel.dataset.panel;
    try {
      open.cleanup?.();
    } finally {
      this.panelExtra.replaceChildren();
      this.panelBody.replaceChildren();
      this.panelBody.scrollTop = 0;
      this.refresh();
      this.sync();
      this.schedule();
    }
  }

  private layoutPanel(inline: boolean): void {
    this.inline = inline;
    this.panel.classList.toggle('cm-md-rail-panel-open', !!this.open);
    this.panel.classList.toggle('cm-md-rail-panel-inline', !!this.open && inline);
    this.panel.classList.toggle('cm-md-rail-panel-overlay', !!this.open && !inline);
  }

  private onPanelKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    this.closePanel(true);
  };

  /**
   * A panel lying over the document (below 760px) gives way to a press on the
   * text it covers. Like a replaced panel, it is taken down without onClose:
   * the user dismissed it rather than closing its feature.
   */
  private onDocumentPress = (): void => {
    if (this.open && !this.inline) this.takeDownPanel();
  };

  /* ---------- popovers and toasts ---------- */

  private showPopover(id: string, content: HTMLElement, options: { width?: number } = {}): () => void {
    this.closePopover();
    this.hideTip();
    const el = element('div', 'cm-md-rail-pop');
    el.setAttribute('role', 'dialog');
    const button = this.buttons.get(id);
    if (button) el.setAttribute('aria-label', button.item.label);
    if (options.width) el.style.width = `${options.width}px`;
    el.append(content);
    this.view.dom.append(el);

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      // Its own button toggles it in its click handler.
      if (el.contains(target) || button?.el.contains(target)) return;
      this.closePopover();
    };
    // Opened from the keyboard (a focused rail button): the keyboard follows it in, and comes back.
    const fromKeyboard = !!button && button.el === document.activeElement;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      this.closePopover();
      if (fromKeyboard && button?.el.isConnected) button.el.focus();
      else this.view.focus();
    };
    el.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown, true);
    const pop = { id, el, detach: () => document.removeEventListener('mousedown', onDown, true) };
    this.pop = pop;
    this.placePopover(el, button?.el ?? null);
    this.refresh();
    this.sync();
    // The checked choice first (one selector list would take whichever comes first in the popover).
    if (fromKeyboard) (el.querySelector<HTMLElement>('[aria-checked="true"]') ?? el.querySelector<HTMLElement>('button, input, [tabindex]'))?.focus();
    return () => {
      if (this.pop === pop) this.closePopover();
    };
  }

  private placePopover(el: HTMLElement, anchor: HTMLElement | null): void {
    const root = this.view.dom.getBoundingClientRect();
    const rail = this.rail.getBoundingClientRect();
    const sx = this.view.scaleX || 1, sy = this.view.scaleY || 1;
    const b = anchor?.getBoundingClientRect() ?? rail;
    const center = (b.top + Math.min(b.height, 32) / 2 - root.top) / sy;
    const room = this.view.dom.clientHeight - el.offsetHeight - 12;
    const top = Math.max(8, Math.min(center - 23, room));
    el.style.left = `${Math.round((rail.right - root.left) / sx + 12)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.setProperty('--cm-md-rail-arrow', `${Math.round(center - top - 5)}px`);
  }

  private closePopover(): void {
    const pop = this.pop;
    if (!pop) return;
    this.pop = null;
    pop.detach();
    pop.el.remove();
    this.refresh();
    this.sync();
  }

  private showToast(message: string, action?: { label: string; run(): void }): void {
    const text = element('span', 'cm-md-rail-toast-text');
    text.textContent = message;
    this.toastEl.replaceChildren(text);
    this.toastEl.classList.toggle('cm-md-rail-toast-solo', !action);
    if (action) {
      const b = element('button', 'cm-md-rail-toast-action');
      b.type = 'button';
      b.textContent = action.label;
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', () => {
        this.hideToast();
        action.run();
      });
      this.toastEl.append(b);
    }
    // Restart the entrance when a toast replaces another.
    this.toastEl.classList.remove('cm-md-rail-toast-shown');
    void this.toastEl.offsetWidth;
    this.toastEl.classList.add('cm-md-rail-toast-shown');
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.hideToast(), TOAST_MS);
  }

  private hideToast(): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = null;
    this.toastEl.classList.remove('cm-md-rail-toast-shown');
  }

  /* ---------- layout ---------- */

  private schedule(): void {
    this.view.requestMeasure({ key: this, read: () => this.measure(), write: m => this.place(m) });
  }

  private measure(): Measured {
    const view = this.view;
    const inline = view.dom.clientWidth >= PANEL_INLINE_MIN_WIDTH;
    // An open panel beside the document holds the rail; nothing else needs room.
    if (this.open && inline) return { inline, gutter: 0, top: RAIL_TOP };
    const scroller = getComputedStyle(view.scrollDOM);
    const content = getComputedStyle(view.contentDOM);
    const gutter = railGutter(
      view.scrollDOM.clientWidth,
      parseFloat(scroller.paddingRight) || 0,
      parseFloat(content.maxWidth),
      parseFloat(content.paddingLeft) || 0,
    );
    // A find bar docked across the top pushes the document, and the rail, down.
    const docked = view.scrollDOM.getBoundingClientRect().top - view.dom.getBoundingClientRect().top;
    return { inline, gutter, top: RAIL_TOP + Math.max(0, Math.round(docked / (view.scaleY || 1))) };
  }

  private place(m: Measured): void {
    if (m.gutter !== this.gutter) {
      this.gutter = m.gutter;
      this.view.scrollDOM.style.paddingLeft = m.gutter ? `${m.gutter}px` : '';
    }
    if (this.open && m.inline !== this.inline) this.layoutPanel(m.inline);
    this.rail.style.top = `${m.top}px`;
    if (this.pop) this.placePopover(this.pop.el, this.buttons.get(this.pop.id)?.el ?? null);
  }
}

const railPlugin = ViewPlugin.fromClass(RailView);

/**
 * The rail itself: draws every `railItems` button and hosts `railPanels`.
 * `peek` shows it for a moment when the editor opens.
 */
export function rail(options: { peek?: boolean } = {}): Extension {
  return [
    railConfig.of({ peek: options.peek !== false }),
    railPlugin,
    Prec.high(keymap.of([
      { key: 'Mod-/', run: view => view.plugin(railPlugin)?.toggleSidebar() ?? false },
    ])),
    // After the comments' and default keymaps (a thread, multiple cursors,
    // list outdenting), before the word count's lowest-precedence Escape.
    Prec.low(keymap.of([
      { key: 'Escape', run: view => view.plugin(railPlugin)?.escape() ?? false },
      // The keyboard's way into the rail. WebKit's Tab skips buttons unless
      // Full Keyboard Access is on, so these move focus there themselves.
      { key: 'Alt-F10', run: view => view.plugin(railPlugin)?.focusRail() ?? false },
      { key: 'Shift-Tab', run: view => !onListLine(view) && (view.plugin(railPlugin)?.focusRail() ?? false) },
    ])),
  ];
}

/** Shift+Tab on a list line belongs to the list (outdenting), even when there is nothing to outdent. */
function onListLine(view: EditorView): boolean {
  return /^\s*(?:>\s*)*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(view.state.doc.lineAt(view.state.selection.main.head).text);
}
