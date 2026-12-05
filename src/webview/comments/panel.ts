/**
 * The side rail's Comments panel: one item per thread (its commented text,
 * first comment and replies) under Open and Resolved tabs. Choosing an item
 * scrolls to the commented text and opens its thread. A header button hides
 * or shows the margin cards (hidden, threads keep the narrow layout's count
 * marks beside their text); the rail button's badge counts open threads.
 *
 * The Resolved tab is the old pill's "Show resolved": it shows resolved
 * threads in the document too, until the Open tab is chosen again.
 */
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import type { EditorState, Extension } from '@codemirror/state';
import { getRail, railItems, railPanels, type RailItem, type RailPanel } from '../rail-api';
import { plainQuote, type CommentThread } from './format';
import { commentsConfig, commentsField, commentsInRail, openThread, setCardsHidden, setShowResolved } from './state';
import { avatar, BUBBLE, displayTime } from './ui';

const svg = (inner: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

const ICON = {
  comments: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true">${BUBBLE}</svg>`,
  cards: svg('<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M14.5 5v14M16.7 9h1.6M16.7 12h1.6"/>'),
  cardsOff: svg('<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M14.5 5v14M4 4l16 16"/>'),
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Every thread, in document order (threads whose text is gone last). */
function allThreads(state: EditorState): CommentThread[] {
  const { parsed } = state.field(commentsField);
  const pos = (t: CommentThread) => parsed.anchors.get(t.id)?.from ?? Number.MAX_SAFE_INTEGER;
  return [...(parsed.block?.threads ?? [])].sort((a, b) => pos(a) - pos(b));
}

function openCount(state: EditorState): number {
  return (state.field(commentsField).parsed.block?.threads ?? []).filter(t => !t.resolved).length;
}

class CommentsPanel {
  private seg = document.createElement('div');
  private list = document.createElement('div');
  private cards = document.createElement('button');
  private lastActive: string | null = null;
  /** What the tabs and the list last showed: typing elsewhere redraws nothing. */
  private segShown = '';
  private listShown = '';

  constructor(private view: EditorView, private body: HTMLElement, header: HTMLElement) {
    this.cards.type = 'button';
    this.cards.className = 'cm-md-rail-icon-btn cm-md-cpanel-cards';
    this.cards.addEventListener('mousedown', e => e.preventDefault());
    this.cards.addEventListener('click', () => {
      view.dispatch({ effects: setCardsHidden.of(!view.state.field(commentsField).cardsHidden) });
    });
    header.append(this.cards);

    const tabs = document.createElement('div');
    tabs.className = 'cm-md-cpanel-tabs';
    this.seg.className = 'cm-md-rail-seg';
    this.seg.setAttribute('role', 'tablist');
    this.seg.addEventListener('mousedown', e => e.preventDefault());
    this.seg.addEventListener('click', e => {
      const tab = (e.target as Element).closest<HTMLElement>('[data-tab]');
      const resolved = tab?.dataset.tab === 'resolved';
      if (tab && resolved !== view.state.field(commentsField).showResolved) {
        view.dispatch({ effects: setShowResolved.of(resolved) });
      }
    });
    tabs.append(this.seg);

    this.list.className = 'cm-md-cpanel-list';
    this.list.addEventListener('mousedown', e => {
      const text = (e.target as Element).closest<HTMLElement>('.cm-md-cpanel-text, .cm-md-cpanel-quote');
      if (text) {
        e.stopPropagation();
        text.focus({ preventScroll: true });
      }
      else if ((e.target as Element).closest('.cm-md-cpanel-item')) e.preventDefault();
    });
    this.list.addEventListener('click', e => {
      // Text selects; the item's header, padding and keyboard action open it.
      // Opening on the first click rebuilds the row before a double-click ends.
      if ((e.target as Element).closest('.cm-md-cpanel-text, .cm-md-cpanel-quote')) return;
      const item = (e.target as Element).closest<HTMLElement>('.cm-md-cpanel-item');
      if (item) this.choose(item.dataset.id!);
    });
    this.list.addEventListener('keydown', e => this.onKeyDown(e));
    body.append(tabs, this.list);
    this.render();
  }

  render(): void {
    const view = this.view;
    const cs = view.state.field(commentsField);
    const self = view.state.facet(commentsConfig).author;
    const threads = allThreads(view.state);
    const open = threads.filter(t => !t.resolved);
    const resolved = threads.filter(t => t.resolved);
    const tab = cs.showResolved ? 'resolved' : 'open';

    this.cards.innerHTML = cs.cardsHidden ? ICON.cardsOff : ICON.cards;
    this.cards.title = cs.cardsHidden ? 'Show margin cards' : 'Hide margin cards';
    this.cards.setAttribute('aria-label', this.cards.title);
    this.cards.setAttribute('aria-pressed', String(cs.cardsHidden));

    const seg = [['open', `Open ${open.length}`], ['resolved', `Resolved ${resolved.length}`]]
      .map(([id, label]) => `<button type="button" role="tab" data-tab="${id}" aria-selected="${id === tab}">${label}</button>`)
      .join('');
    if (seg !== this.segShown) this.seg.innerHTML = this.segShown = seg;

    const shown = tab === 'open' ? open : resolved;
    let list: string;
    if (shown.length) list = shown.map(t => this.itemHTML(t, self)).join('');
    else if (tab === 'open') list = '<p class="cm-md-rail-empty">No open comments<small>Select text and press ⌘⌥M to comment.</small></p>';
    else list = '<p class="cm-md-rail-empty">No resolved comments</p>';
    if (list !== this.listShown) {
      // A thread item with the keyboard keeps it across the redraw.
      const focused = this.list.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).closest<HTMLElement>('.cm-md-cpanel-item')?.dataset.id
        : undefined;
      this.list.innerHTML = this.listShown = list;
      if (focused) {
        [...this.list.querySelectorAll<HTMLElement>('.cm-md-cpanel-item')].find(el => el.dataset.id === focused)?.focus({ preventScroll: true });
      }
    }

    if (cs.active !== this.lastActive) {
      this.lastActive = cs.active;
      const item = this.list.querySelector<HTMLElement>('.cm-md-cpanel-item-on');
      if (item) this.reveal(item);
    }
  }

  private itemHTML(t: CommentThread, self: string): string {
    const cs = this.view.state.field(commentsField);
    const anchor = cs.parsed.anchors.get(t.id);
    const live = anchor && anchor.to > anchor.from ? plainQuote(this.view.state.sliceDoc(anchor.from, anchor.to)) : '';
    const quote = live || t.quote;
    const first = t.comments[0];
    const replies = t.comments.slice(1);
    const faces = [...new Set(replies.map(c => c.author))].slice(0, 3).map(a => avatar(a, self)).join('');
    const cls = ['cm-md-cpanel-item', cs.active === t.id ? 'cm-md-cpanel-item-on' : '', t.resolved ? 'cm-md-cpanel-item-resolved' : ''];
    return `<div class="${cls.filter(Boolean).join(' ')}" data-id="${esc(t.id)}" role="button" tabindex="0">`
      + (quote ? `<div class="cm-md-cpanel-quote${live ? '' : ' cm-md-cpanel-quote-gone'}" tabindex="-1"${live ? '' : ' title="Commented text was removed"'}>${esc(quote)}</div>` : '')
      + (first ? `<div class="cm-md-cpanel-head">${avatar(first.author, self)}<span class="cm-md-cpanel-author">${esc(first.author)}</span>`
        + `<span class="cm-md-cpanel-time" title="${esc(first.time)}">${esc(displayTime(first.time))}</span>`
        + (cs.unseen.has(t.id) ? '<span class="cm-md-cpanel-new">New</span>' : '')
        + `</div><div class="cm-md-cpanel-text" tabindex="-1">${esc(first.text)}</div>` : '')
      + (replies.length ? `<div class="cm-md-cpanel-replies"><span class="cm-md-cpanel-faces">${faces}</span>${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}</div>` : '')
      + '</div>';
  }

  /** Scrolls the commented text into view and opens its thread; the document keeps the keyboard. */
  private choose(id: string): void {
    const view = this.view;
    openThread(view, id, true);
    // A panel lying over the document would hide the thread it just opened.
    if (this.body.closest('.cm-md-rail-panel-overlay')) getRail(view)?.closePanel();
    view.focus();
  }

  private onKeyDown(e: KeyboardEvent): void {
    const items = [...this.list.querySelectorAll<HTMLElement>('.cm-md-cpanel-item')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (i < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    let next = i;
    switch (e.key) {
      case 'ArrowDown': next = Math.min(i + 1, items.length - 1); break;
      case 'ArrowUp': next = Math.max(i - 1, 0); break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        this.choose(items[i].dataset.id!);
        return;
      default: return;
    }
    e.preventDefault();
    items[next].focus();
  }

  /** Scrolls only the panel, never the page, to show an item. */
  private reveal(item: HTMLElement): void {
    const box = this.body.getBoundingClientRect();
    const r = item.getBoundingClientRect();
    if (r.top < box.top) this.body.scrollTop -= box.top - r.top + 8;
    else if (r.bottom > box.bottom) this.body.scrollTop += r.bottom - box.bottom + 8;
  }
}

const panels = new WeakMap<EditorView, CommentsPanel>();

/** Redraws an open panel whenever the comments change (a reply from disk, the caret entering a thread). */
const panelSync = ViewPlugin.define(() => ({
  update(u: ViewUpdate) {
    if (u.startState.field(commentsField) !== u.state.field(commentsField)) panels.get(u.view)?.render();
  },
}));

const commentsRailItem: RailItem = {
  id: 'comments',
  label: 'Comments',
  icon: ICON.comments,
  group: 'nav',
  order: 2,
  badge: view => {
    const n = openCount(view.state);
    return n ? String(n) : null;
  },
  active: view => getRail(view)?.panelOpen() === 'comments',
  run: view => getRail(view)?.togglePanel('comments'),
};

const commentsRailPanel: RailPanel = {
  id: 'comments',
  title: 'Comments',
  render(view, body, header) {
    panels.set(view, new CommentsPanel(view, body, header));
    return () => panels.delete(view);
  },
};

/** Lists the comments in the side rail instead of the count pill. */
export const commentsRail: Extension = [
  commentsInRail.of(true),
  railItems.of(commentsRailItem),
  railPanels.of(commentsRailPanel),
  panelSync,
];
