/**
 * The comment margin, Google Docs style. Wide editors reserve a column right
 * of the text where every thread is a card level with its text; the open one
 * steps forward and the others make room. Narrow editors show a small mark at
 * the right of each commented line, and the thread opens under its text.
 *
 * Everything mounts inside the editor (popups outside `view.dom` would lose the
 * embed's scoped styles). The cards sit in the scroller so they scroll with
 * the document; the pill, menus and toast sit on `view.dom`.
 */
import { ChangeSet, Transaction } from '@codemirror/state';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { externalChange } from '../change-marks';
import { findThread, type CommentEntry, type CommentThread } from './format';
import {
  cancelDraft,
  commentOp,
  commentsConfig,
  commentsField,
  commentsInRail,
  deleteComment,
  editComment,
  openThread,
  replyTo,
  setResolved,
  setShowResolved,
  stepThread,
  submitDraft,
  visibleThreads,
  type CommentsState,
} from './state';

/** Below this scroller width the margin gives way to marks and a popover. */
// Symmetric gutters keep the text centred; below this width the remaining
// text column would be too narrow, so use marks and a popover instead.
const MARGIN_MIN_WIDTH = 1120;
const CARD_WIDTH = 284;
const CARD_GAP = 10;
const ACTIVE_SHIFT = 16;
const POPOVER_WIDTH = 320;
const DRAFT = '__draft';

type Mode = 'none' | 'margin' | 'compact';

export const BUBBLE = '<path d="M2.6 4.1c0-.9.7-1.6 1.6-1.6h7.6c.9 0 1.6.7 1.6 1.6v5.3c0 .9-.7 1.6-1.6 1.6H7.3L4.6 13.3V11h-.4c-.9 0-1.6-.7-1.6-1.6z"/>';
const ICON = {
  bubble: `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round">${BUBBLE}</svg>`,
  bubbleFill: `<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round">${BUBBLE}</svg>`,
  check: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.5l3 3 6.6-7.1"/></svg>',
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.4" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.6" cy="8" r="1.3"/></svg>',
  claude: (() => {
    let rays = '';
    for (let i = 0; i < 10; i++) {
      const a = i * Math.PI / 5 + 0.12, r2 = i % 2 ? 5 : 6.3;
      rays += `<line x1="${(8 + 1.5 * Math.cos(a)).toFixed(2)}" y1="${(8 + 1.5 * Math.sin(a)).toFixed(2)}" x2="${(8 + r2 * Math.cos(a)).toFixed(2)}" y2="${(8 + r2 * Math.sin(a)).toFixed(2)}"/>`;
    }
    return `<svg viewBox="0 0 16 16" aria-hidden="true"><g stroke="#fff" stroke-width="1.55" stroke-linecap="round">${rays}</g></svg>`;
  })(),
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function translate(x: number, y: number): string {
  return `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

/** Removes the elements whose keys are no longer wanted. */
function prune(elements: Map<string, HTMLElement>, wanted: Set<string>): void {
  for (const [key, el] of elements) {
    if (!wanted.has(key)) { el.remove(); elements.delete(key); }
  }
}

const PALETTE = ['#5b6ee1', '#2f855a', '#b7791f', '#c05621', '#6b46c1', '#2c7a7b', '#b83280'];

export function avatar(author: string, self: string): string {
  const name = author.trim() || '?';
  if (/^claude\b/i.test(name)) return `<span class="cm-md-comment-avatar cm-md-comment-avatar-claude" title="${esc(name)}">${ICON.claude}</span>`;
  let colour = '#59636e';
  if (name !== self) {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    colour = /^codex\b/i.test(name) ? '#1f2328' : PALETTE[h % PALETTE.length];
  }
  return `<span class="cm-md-comment-avatar" style="background:${colour}" title="${esc(name)}">${esc(name[0].toUpperCase())}</span>`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "14:02" today, "Yesterday", "28 Oct", "28 Oct 2025". */
export function displayTime(time: string, now = new Date()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(time);
  if (!m) return time;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((today.getTime() - d.getTime()) / 86400000);
  if (days === 0) return m[4] ? `${m[4]}:${m[5]}` : 'Today';
  if (days === 1) return 'Yesterday';
  const day = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? day : `${day} ${d.getFullYear()}`;
}

interface Measured {
  mode: Mode;
  /** Per card, mark or bar key: where it goes, in scroller coordinates. */
  place: Map<string, { x: number; y: number; caret?: number; h?: number }>;
}

interface PendingUndo {
  changes: ChangeSet;
}

type MenuItem = { label: string; run: () => void; danger?: boolean; checked?: boolean; key?: string } | '-';

class CommentsUI implements PluginValue {
  private host = document.createElement('div');
  private pill = document.createElement('button');
  private layer = document.createElement('div');
  private toast = document.createElement('div');
  private menu: HTMLDivElement | null = null;
  private cards = new Map<string, HTMLDivElement>();
  private marks = new Map<string, HTMLButtonElement>();
  private bars = new Map<string, HTMLDivElement>();
  private mode: Mode = 'none';
  /**
   * The comment being edited, by who wrote it and when, so a reply added or
   * removed meanwhile cannot shift it; its index tells apart comments one
   * author wrote in the same minute.
   */
  private editing: { id: string; author: string; time: string; index: number } | null = null;
  private replyText = new Map<string, string>();
  private draftText = '';
  private draftFocused = false;
  private hovered: string | null = null;
  private menuCleanup: (() => void) | null = null;
  private undo: PendingUndo | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeObserver?: ResizeObserver;

  constructor(private view: EditorView) {
    this.host.className = 'cm-md-comments-host';
    this.pill.type = 'button';
    this.pill.className = 'cm-md-comments-pill';
    this.pill.addEventListener('mousedown', e => e.preventDefault());
    this.pill.addEventListener('click', () => this.openPillMenu());
    // With the side rail, its Comments button carries the count instead.
    if (!view.state.facet(commentsInRail)) this.host.append(this.pill);
    view.dom.append(this.host);

    this.layer.className = 'cm-md-comments-layer';
    // Clicks in the margin are ours: CodeMirror would otherwise move the caret.
    // Written comments keep native text selection; action buttons leave the
    // caret with the document so Escape and comment shortcuts keep working.
    this.layer.addEventListener('mousedown', e => {
      e.stopPropagation();
      const text = (e.target as HTMLElement).closest<HTMLElement>('.cm-md-comment-text');
      if (text) text.focus({ preventScroll: true });
      else if (!(e.target as HTMLElement).closest('textarea')) e.preventDefault();
    });
    this.layer.addEventListener('click', e => this.onClick(e));
    this.layer.addEventListener('input', e => this.onInput(e));
    this.layer.addEventListener('keydown', e => this.onKeyDown(e));
    this.layer.addEventListener('focusin', e => this.onFocus(e, true));
    this.layer.addEventListener('focusout', e => this.onFocus(e, false));
    this.layer.addEventListener('mouseover', e => this.hover((e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id ?? null));
    this.layer.addEventListener('mouseleave', () => this.hover(null));
    view.scrollDOM.append(this.layer);

    view.contentDOM.addEventListener('mouseover', this.onTextHover);
    view.contentDOM.addEventListener('mouseleave', this.onTextLeave);

    this.toast.className = 'cm-md-comments-toast';
    this.toast.setAttribute('role', 'status');
    view.dom.append(this.toast);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.schedule());
      this.resizeObserver.observe(view.scrollDOM);
    }
    this.render();
    this.schedule();
  }

  private get state(): CommentsState {
    return this.view.state.field(commentsField);
  }

  private get self(): string {
    return this.view.state.facet(commentsConfig).author;
  }

  private editIndex(t: CommentThread): number {
    const e = this.editing;
    if (!e || e.id !== t.id) return -1;
    const same = (c: CommentEntry | undefined) => !!c && c.author === e.author && c.time === e.time;
    return same(t.comments[e.index]) ? e.index : t.comments.findIndex(same);
  }

  update(u: ViewUpdate): void {
    const before = u.startState.field(commentsField);
    const after = u.state.field(commentsField);
    if (u.docChanged && this.undo) {
      // Another writer may have rewritten the very lines Undo would restore.
      if (u.transactions.some(tr => tr.annotation(externalChange))) this.dropUndo();
      // What Undo restores was there first: it goes before anything inserted at the same place since (a newer reply).
      else this.undo.changes = this.undo.changes.map(u.changes, true);
    }
    if (before !== after || u.docChanged || u.startState.readOnly !== u.state.readOnly) this.render();
    // A selection elsewhere abandons an empty composer.
    if (after.draft && u.selectionSet && !u.docChanged && !this.draftText.trim() &&
        u.transactions.some(tr => tr.isUserEvent('select'))) {
      const sel = u.state.selection.main;
      if (sel.from < after.draft.from || sel.to > after.draft.to) queueMicrotask(() => cancelDraft(this.view));
    }
    if (before !== after || u.docChanged || u.selectionSet || u.focusChanged || u.geometryChanged || u.viewportChanged) this.schedule();
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    this.view.contentDOM.removeEventListener('mouseover', this.onTextHover);
    this.view.contentDOM.removeEventListener('mouseleave', this.onTextLeave);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.host.remove();
    this.layer.remove();
    this.toast.remove();
    this.closeMenu();
  }

  /* ---------- rendering ---------- */

  private render(): void {
    const cs = this.state;
    const threads = visibleThreads(this.view.state);
    const all = cs.parsed.block?.threads ?? [];
    const open = all.filter(t => !t.resolved).length;
    this.pill.hidden = all.length === 0;
    this.pill.innerHTML = `${ICON.bubble}<span>${open}</span>`;
    this.pill.title = `${open} open ${open === 1 ? 'comment' : 'comments'}`;
    this.pill.setAttribute('aria-label', this.pill.title);
    this.pill.classList.toggle('cm-md-comments-pill-on', cs.showResolved);

    const wanted = new Set<string>();
    const cardFor = (key: string, html: string, cls: string) => {
      wanted.add(key);
      let el = this.cards.get(key);
      if (!el) {
        el = document.createElement('div');
        el.dataset.id = key;
        el.classList.add('cm-md-comment-card', 'cm-md-comment-enter');
        this.layer.append(el);
        this.cards.set(key, el);
      }
      const sig = cls + '\u0000' + html;
      if (el.dataset.sig !== sig) {
        // An agent can write the file while Duncan types here: carry what he
        // typed, where his caret was, and focus across the rebuild.
        const kept = [...el.querySelectorAll('textarea')].map(ta => ({
          role: ta.dataset.role, value: ta.value, start: ta.selectionStart, end: ta.selectionEnd, focused: ta === document.activeElement,
        }));
        el.className = cls;
        el.innerHTML = html;
        el.dataset.sig = sig;
        for (const k of kept) {
          const ta = el.querySelector<HTMLTextAreaElement>(`textarea[data-role="${k.role}"]`);
          if (!ta) continue;
          ta.value = k.value;
          const primary = ta.parentElement?.querySelector<HTMLButtonElement>('.cm-md-comment-btn-primary');
          if (primary) primary.disabled = !k.value.trim();
          if (k.focused) { ta.focus({ preventScroll: true }); ta.setSelectionRange(k.start, k.end); }
        }
        el.querySelectorAll('textarea').forEach(ta => this.autosize(ta));
      }
    };

    const showCards = this.mode === 'margin';
    for (const t of threads) {
      if (showCards || cs.active === t.id) cardFor(t.id, this.cardHTML(t), this.cardClass(t));
    }
    if (cs.draft) {
      cardFor(DRAFT, this.composerHTML(), `cm-md-comment-card cm-md-comment-card-on cm-md-comment-card-draft${this.mode === 'compact' ? ' cm-md-comment-card-pop' : ''}`);
    }
    prune(this.cards, wanted);

    const wantedMarks = new Set<string>();
    if (this.mode === 'compact') {
      for (const t of threads) {
        wantedMarks.add(t.id);
        let mark = this.marks.get(t.id);
        if (!mark) {
          mark = document.createElement('button');
          mark.type = 'button';
          mark.dataset.id = t.id;
          mark.dataset.act = 'mark';
          this.layer.append(mark);
          this.marks.set(t.id, mark);
        }
        const on = cs.active === t.id;
        mark.className = ['cm-md-comment-mark', on ? 'cm-md-comment-mark-on' : '', t.resolved ? 'cm-md-comment-mark-resolved' : '',
          cs.unseen.has(t.id) ? 'cm-md-comment-mark-new' : ''].filter(Boolean).join(' ');
        mark.innerHTML = `${on ? ICON.bubbleFill : ICON.bubble}<span>${t.comments.length}</span>`;
        mark.setAttribute('aria-label', `Comment by ${t.comments[0]?.author ?? 'someone'}`);
        mark.setAttribute('aria-expanded', String(on));
      }
    }
    prune(this.marks, wantedMarks);

    // Commented tables, code, maths and diagrams: a bar in the left margin,
    // since a text wash cannot paint over those widgets.
    const wantedBars = new Set<string>();
    for (const t of threads) {
      const a = cs.parsed.anchors.get(t.id);
      if (!a?.block || a.to <= a.from) continue;
      wantedBars.add(t.id);
      let bar = this.bars.get(t.id);
      if (!bar) {
        bar = document.createElement('div');
        bar.dataset.id = t.id;
        bar.dataset.act = 'mark';
        this.layer.append(bar);
        this.bars.set(t.id, bar);
      }
      bar.className = ['cm-md-comment-bar', cs.active === t.id ? 'cm-md-comment-bar-on' : '', t.resolved ? 'cm-md-comment-bar-resolved' : ''].filter(Boolean).join(' ');
    }
    prune(this.bars, wantedBars);
    if (cs.draft) {
      const ta = this.cards.get(DRAFT)?.querySelector<HTMLTextAreaElement>('textarea');
      if (ta && document.activeElement !== ta && !this.draftFocused) {
        this.draftFocused = true;
        ta.value = this.draftText;
        queueMicrotask(() => ta.focus({ preventScroll: true }));
      }
    } else {
      this.draftFocused = false;
      this.draftText = '';
    }
  }

  private cardClass(t: CommentThread): string {
    const cs = this.state;
    return ['cm-md-comment-card', cs.active === t.id ? 'cm-md-comment-card-on' : '',
      t.resolved ? 'cm-md-comment-card-resolved' : '', cs.unseen.has(t.id) ? 'cm-md-comment-card-new' : '',
      this.mode === 'compact' ? 'cm-md-comment-card-pop' : ''].filter(Boolean).join(' ');
  }

  private cardHTML(t: CommentThread): string {
    const cs = this.state;
    const on = cs.active === t.id;
    const readOnly = this.view.state.readOnly;
    const anchor = cs.parsed.anchors.get(t.id);
    let html = '';
    if (!anchor || anchor.to <= anchor.from) {
      html += `<div class="cm-md-comment-detached">Commented text was removed${t.quote ? `: “${esc(t.quote)}”` : ''}</div>`;
    }
    if (t.resolved) {
      html += `<div class="cm-md-comment-resolved-tag">${ICON.check}Resolved${readOnly ? '' : '<button type="button" class="cm-md-comment-link" data-act="reopen">Reopen</button>'}</div>`;
    }
    const shown = on ? t.comments : t.comments.slice(0, 1);
    shown.forEach((c, i) => { html += this.commentHTML(t, c, i, on); });
    if (!on && t.comments.length > 1) {
      const n = t.comments.length - 1;
      const fresh = cs.unseen.has(t.id);
      html += `<div class="cm-md-comment-replies${fresh ? ' cm-md-comment-replies-new' : ''}">${n} ${fresh ? 'new ' : ''}${n === 1 ? 'reply' : 'replies'}</div>`;
    }
    if (on && !t.resolved && !readOnly) {
      const draft = this.replyText.get(t.id) ?? '';
      html += `<div class="cm-md-comment-reply${draft ? ' cm-md-comment-typing' : ''}"><textarea data-role="reply" rows="1" placeholder="Reply" aria-label="Reply">${esc(draft)}</textarea>`
        + `<div class="cm-md-comment-buttons"><button type="button" class="cm-md-comment-btn" data-act="reply-cancel">Cancel</button>`
        + `<button type="button" class="cm-md-comment-btn cm-md-comment-btn-primary" data-act="reply"${draft.trim() ? '' : ' disabled'}>Reply</button></div></div>`;
    }
    return html;
  }

  private commentHTML(t: CommentThread, c: CommentEntry, index: number, on: boolean): string {
    const readOnly = this.view.state.readOnly;
    const editing = this.editIndex(t) === index;
    // A new thread is badged on its comment; new replies on the replies line.
    const isNew = index === 0 && t.comments.length === 1 && this.state.unseen.has(t.id);
    const actions = readOnly ? '' : (index === 0 && !t.resolved
      ? `<button type="button" class="cm-md-comment-icon cm-md-comment-resolve" data-act="resolve" title="Resolve" aria-label="Resolve">${ICON.check}</button>` : '')
      + `<button type="button" class="cm-md-comment-icon" data-act="more" data-index="${index}" title="More" aria-label="More actions">${ICON.more}</button>`;
    const body = editing
      ? `<div class="cm-md-comment-edit"><textarea data-role="edit" rows="1" aria-label="Edit comment">${esc(c.text)}</textarea>`
        + `<div class="cm-md-comment-buttons cm-md-comment-buttons-shown"><button type="button" class="cm-md-comment-btn" data-act="edit-cancel">Cancel</button>`
        + `<button type="button" class="cm-md-comment-btn cm-md-comment-btn-primary" data-act="edit-save">Save</button></div></div>`
      : `<div class="cm-md-comment-text" tabindex="-1">${esc(c.text)}</div>`;
    return `<div class="cm-md-comment-entry">`
      + `<div class="cm-md-comment-head">${avatar(c.author, this.self)}<span class="cm-md-comment-author">${esc(c.author)}</span>`
      + `<span class="cm-md-comment-time" title="${esc(c.time)}">${esc(displayTime(c.time))}</span>`
      + (isNew ? '<span class="cm-md-comment-new" title="New">New</span>' : '')
      + `<span class="cm-md-comment-actions${on ? ' cm-md-comment-actions-shown' : ''}">${actions}</span></div>`
      + body + '</div>';
  }

  private composerHTML(): string {
    return `<div class="cm-md-comment-head">${avatar(this.self, this.self)}<span class="cm-md-comment-author">${esc(this.self)}</span></div>`
      + `<div class="cm-md-comment-compose"><textarea data-role="draft" rows="2" placeholder="Add a comment" aria-label="New comment"></textarea>`
      + `<div class="cm-md-comment-buttons cm-md-comment-buttons-shown"><button type="button" class="cm-md-comment-btn" data-act="draft-cancel">Cancel</button>`
      + `<button type="button" class="cm-md-comment-btn cm-md-comment-btn-primary" data-act="draft-send" disabled>Comment</button></div></div>`;
  }

  /* ---------- placement ---------- */

  private schedule(): void {
    this.view.requestMeasure({ key: this, read: () => this.measure(), write: m => this.place(m) });
  }

  private measure(): Measured {
    const view = this.view;
    const cs = this.state;
    const threads = visibleThreads(view.state);
    const hasAny = threads.length > 0 || !!cs.draft;
    const scrollerWidth = view.scrollDOM.clientWidth;
    const wide = scrollerWidth >= MARGIN_MIN_WIDTH;
    let mode: Mode = 'none';
    // Cards hidden from the rail's Comments panel: the narrow layout's count
    // marks keep threads findable while the text stays clear.
    if (hasAny) mode = wide && !cs.cardsHidden ? 'margin' : 'compact';
    const place: Measured['place'] = new Map();
    const scroller = view.scrollDOM.getBoundingClientRect();
    const content = view.contentDOM.getBoundingClientRect();
    const contentStyle = getComputedStyle(view.contentDOM);
    const sx = view.scaleX || 1, sy = view.scaleY || 1;
    const originX = scroller.left - view.scrollDOM.scrollLeft * sx;
    const originY = scroller.top - view.scrollDOM.scrollTop * sy;
    const docTop = (view.documentTop - originY) / sy;
    const textRight = (content.right - originX) / sx - (parseFloat(contentStyle.paddingRight) || 0);
    const textLeft = (content.left - originX) / sx + (parseFloat(contentStyle.paddingLeft) || 0);

    const lineTop = (pos: number): number => {
      const rect = this.safeCoords(pos, 1);
      if (rect) return (rect.top - originY) / sy;
      return docTop + view.lineBlockAt(pos).top;
    };
    const lineBottom = (pos: number): number => {
      const rect = this.safeCoords(pos, -1);
      if (rect) return (rect.bottom - originY) / sy;
      return docTop + view.lineBlockAt(pos).bottom;
    };
    const anchorTop = (id: string): number => {
      const a = cs.parsed.anchors.get(id);
      return a ? lineTop(a.from) : docTop;
    };

    if (mode === 'margin') {
      const x0 = textRight + 40;
      const items: Array<{ key: string; want: number; h: number }> = [];
      for (const t of threads) {
        const el = this.cards.get(t.id);
        if (el) items.push({ key: t.id, want: anchorTop(t.id) - 6, h: el.offsetHeight });
      }
      const draftEl = this.cards.get(DRAFT);
      if (cs.draft && draftEl) items.push({ key: DRAFT, want: lineTop(cs.draft.from) - 6, h: draftEl.offsetHeight });
      items.sort((a, b) => a.want - b.want);
      const activeKey = cs.draft ? DRAFT : cs.active;
      const ai = items.findIndex(it => it.key === activeKey);
      const ys: number[] = [];
      if (ai < 0) {
        let y = -Infinity;
        items.forEach((it, i) => { ys[i] = Math.max(it.want, y); y = ys[i] + it.h + CARD_GAP; });
      } else {
        // The open card sits level with its text. Cards above it stack down
        // from their own text; where they would run into it they move up, and
        // only when the top of the document leaves no room does the open card
        // move down instead.
        const top = docTop + 8;
        const packed: number[] = [];
        let end = top;
        for (let i = 0; i < ai; i++) { packed[i] = Math.max(items[i].want, end); end = packed[i] + items[i].h + CARD_GAP; }
        ys[ai] = items[ai].want;
        if (end > ys[ai]) {
          for (let i = ai - 1; i >= 0; i--) ys[i] = Math.min(packed[i], ys[i + 1] - items[i].h - CARD_GAP);
          if (ai > 0 && ys[0] < top) ys[ai] = end;
        }
        for (let i = 0; i < ai; i++) if (ys[i] === undefined || ys[ai] === end) ys[i] = packed[i];
        for (let i = ai + 1; i < items.length; i++) ys[i] = Math.max(items[i].want, ys[i - 1] + items[i - 1].h + CARD_GAP);
      }
      items.forEach((it, i) => place.set(it.key, { x: x0 - (it.key === activeKey ? ACTIVE_SHIFT : 0), y: ys[i] }));
    } else if (mode === 'compact') {
      const x = textRight + 8;
      // Marks for comments on one line stack downwards; there is no room across.
      let lastY = -Infinity;
      for (const t of threads) {
        if (!this.marks.get(t.id)) continue;
        const y = Math.max(anchorTop(t.id) + 1, lastY + 30);
        lastY = y;
        place.set(`mark:${t.id}`, { x, y });
      }
      const key = cs.draft ? DRAFT : cs.active;
      const range = cs.draft ?? (cs.active ? cs.parsed.anchors.get(cs.active) : undefined);
      if (key && this.cards.get(key)) {
        const width = Math.min(POPOVER_WIDTH, scrollerWidth - 24);
        const startRect = range ? this.safeCoords(range.from, 1) : null;
        const left = startRect ? (startRect.left - originX) / sx : textLeft;
        const y = range ? lineBottom(range.to) + 10 : docTop + 8;
        const minX = 12, maxX = scrollerWidth - width - 12;
        const px = Math.max(minX, Math.min(left - 24, maxX));
        place.set(key, { x: px, y, caret: Math.max(14, Math.min(width - 28, left + 10 - px)) });
      }
    }

    for (const id of this.bars.keys()) {
      const a = cs.parsed.anchors.get(id);
      if (!a) continue;
      const top = docTop + view.lineBlockAt(a.from).top;
      place.set(`bar:${id}`, { x: textLeft - 14, y: top, h: Math.max(8, docTop + view.lineBlockAt(a.to).bottom - top) });
    }

    return { mode, place };
  }

  private safeCoords(pos: number, side: -1 | 1) {
    try {
      const { from, to } = this.view.viewport;
      return pos >= from && pos <= to ? this.view.coordsAtPos(pos, side) : null;
    } catch {
      return null;
    }
  }

  private place(m: Measured): void {
    if (m.mode !== this.mode) {
      this.mode = m.mode;
      this.host.classList.toggle('cm-md-comments-margin', m.mode === 'margin');
      this.host.classList.toggle('cm-md-comments-compact', m.mode === 'compact');
      this.render();
      // The text column moves when the margin opens or closes: measure again.
      this.schedule();
      return;
    }
    for (const [key, el] of this.cards) {
      const p = m.place.get(key);
      el.style.visibility = p ? '' : 'hidden';
      if (!p) continue;
      // Follow text reflow immediately; only the horizontal active-card step
      // belongs to the transform transition, not the document's vertical layout.
      el.style.top = `${Math.round(p.y)}px`;
      el.style.transform = translate(p.x, 0);
      if (this.mode === 'compact') {
        el.style.width = `${Math.min(POPOVER_WIDTH, this.view.scrollDOM.clientWidth - 24)}px`;
        if (p.caret !== undefined) el.style.setProperty('--cm-md-comment-caret', `${Math.round(p.caret)}px`);
      } else {
        el.style.width = `${CARD_WIDTH}px`;
      }
      if (el.classList.contains('cm-md-comment-enter')) requestAnimationFrame(() => el.classList.remove('cm-md-comment-enter'));
    }
    for (const [id, el] of this.marks) {
      const p = m.place.get(`mark:${id}`);
      el.style.visibility = p ? '' : 'hidden';
      if (p) el.style.transform = translate(p.x, p.y);
    }
    for (const [id, el] of this.bars) {
      const p = m.place.get(`bar:${id}`);
      el.style.visibility = p ? '' : 'hidden';
      if (!p) continue;
      el.style.transform = translate(p.x, p.y);
      el.style.height = `${Math.round(p.h ?? 0)}px`;
    }
  }

  /* ---------- events ---------- */

  private onClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    // Text presses select text. Opening/rebuilding a collapsed card on the
    // first click would also swallow the second half of a double-click.
    if (target.closest('.cm-md-comment-text')) return;
    const actEl = target.closest<HTMLElement>('[data-act]');
    const card = target.closest<HTMLElement>('.cm-md-comment-card');
    const id = actEl?.dataset.id ?? card?.dataset.id ?? '';
    if (actEl) {
      e.stopPropagation();
      this.act(actEl.dataset.act!, id, actEl);
      return;
    }
    if (card && id !== DRAFT && !target.closest('textarea')) {
      if (this.state.active !== id) openThread(this.view, id);
      if (!this.view.hasFocus) this.view.focus();
    }
  }

  private act(act: string, id: string, el: HTMLElement): void {
    const view = this.view;
    const card = this.cards.get(id);
    const field = (role: string) => card?.querySelector<HTMLTextAreaElement>(`textarea[data-role="${role}"]`);
    switch (act) {
      case 'mark':
        openThread(view, this.state.active === id ? null : id);
        break;
      case 'resolve':
        this.withUndo(() => setResolved(view, id, true), 'Comment resolved');
        break;
      case 'reopen':
        setResolved(view, id, false);
        break;
      case 'draft-send': {
        const text = field('draft')?.value ?? '';
        if (text.trim() && submitDraft(view, text)) { this.draftText = ''; view.focus(); }
        break;
      }
      case 'draft-cancel':
        this.draftText = '';
        cancelDraft(view);
        view.focus();
        break;
      case 'reply': {
        const text = field('reply')?.value ?? '';
        if (text.trim() && replyTo(view, id, text)) this.clearReply(id);
        this.render();
        break;
      }
      case 'reply-cancel':
        this.clearReply(id);
        this.render();
        break;
      case 'more':
        this.openCommentMenu(el, id, Number(el.dataset.index));
        break;
      case 'edit-save': {
        const text = field('edit')?.value ?? '';
        const t = findThread(this.state.parsed, id);
        const index = t ? this.editIndex(t) : -1;
        this.editing = null;
        if (text.trim() && index >= 0) editComment(view, id, index, text);
        this.render();
        view.focus();
        break;
      }
      case 'edit-cancel':
        this.editing = null;
        this.render();
        break;
    }
    this.schedule();
  }

  /** Forgets a reply's text, in the box too: rebuilding a card carries a box's words over. */
  private clearReply(id: string): void {
    this.replyText.delete(id);
    const ta = this.cards.get(id)?.querySelector<HTMLTextAreaElement>('textarea[data-role="reply"]');
    if (ta) ta.value = '';
  }

  private onInput(e: Event): void {
    const ta = e.target as HTMLTextAreaElement;
    if (ta.tagName !== 'TEXTAREA') return;
    this.autosize(ta);
    const id = ta.closest<HTMLElement>('[data-id]')?.dataset.id ?? '';
    if (ta.dataset.role === 'reply') {
      if (ta.value) this.replyText.set(id, ta.value); else this.replyText.delete(id);
    } else if (ta.dataset.role === 'draft') {
      this.draftText = ta.value;
    }
    const primary = ta.parentElement?.querySelector<HTMLButtonElement>('.cm-md-comment-btn-primary');
    if (primary) primary.disabled = !ta.value.trim();
    this.schedule();
  }

  private onFocus(e: FocusEvent, focused: boolean): void {
    const ta = e.target as HTMLTextAreaElement;
    if (ta.dataset?.role !== 'reply') return;
    const box = ta.parentElement!;
    if (focused) box.classList.add('cm-md-comment-typing');
    else if (!ta.value.trim()) setTimeout(() => { box.classList.remove('cm-md-comment-typing'); this.schedule(); }, 150);
    this.schedule();
  }

  private onKeyDown(e: KeyboardEvent): void {
    const ta = e.target as HTMLTextAreaElement;
    if (ta.tagName !== 'TEXTAREA') return;
    e.stopPropagation();
    const id = ta.closest<HTMLElement>('[data-id]')?.dataset.id ?? '';
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const primary = ta.parentElement?.querySelector<HTMLButtonElement>('.cm-md-comment-btn-primary');
      if (primary && !primary.disabled) this.act(primary.dataset.act!, id, primary);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (ta.dataset.role === 'draft') {
        if (!ta.value.trim()) this.act('draft-cancel', id, ta); else this.view.focus();
      } else if (ta.dataset.role === 'edit') {
        this.act('edit-cancel', id, ta);
      } else {
        this.replyText.delete(id);
        openThread(this.view, null);
        this.view.focus();
      }
    }
  }

  private autosize(ta: HTMLTextAreaElement): void {
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
  }

  private onTextHover = (e: Event): void => {
    const mark = (e.target as HTMLElement).closest?.('[data-comment]') as HTMLElement | null;
    this.hover(mark ? mark.dataset.comment! : null);
  };

  private onTextLeave = (): void => this.hover(null);

  private hover(id: string | null): void {
    if (id === DRAFT) id = null;
    if (id === this.hovered) return;
    this.hovered = id;
    this.view.contentDOM.querySelectorAll<HTMLElement>('[data-comment]').forEach(el =>
      el.classList.toggle('cm-md-comment-hover', el.dataset.comment === id));
    for (const [key, el] of this.cards) el.classList.toggle('cm-md-comment-card-hover', key === id);
    for (const [key, el] of this.marks) el.classList.toggle('cm-md-comment-mark-hover', key === id);
    for (const [key, el] of this.bars) el.classList.toggle('cm-md-comment-bar-hover', key === id);
  }

  /* ---------- menus and the toast ---------- */

  private openMenu(anchor: HTMLElement, items: MenuItem[]): void {
    this.closeMenu();
    const menu = document.createElement('div');
    menu.className = 'cm-md-comments-menu';
    menu.setAttribute('role', 'menu');
    items.forEach(item => {
      if (item === '-') {
        menu.append(Object.assign(document.createElement('div'), { className: 'cm-md-comments-menu-sep' }));
        return;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
      if (item.checked !== undefined) b.setAttribute('aria-checked', String(item.checked));
      b.className = item.danger ? 'cm-md-comments-menu-danger' : '';
      b.innerHTML = `${item.checked !== undefined ? `<span class="cm-md-comments-menu-tick">${item.checked ? '✓' : ''}</span>` : ''}${esc(item.label)}${item.key ? `<span class="cm-md-comments-menu-key">${esc(item.key)}</span>` : ''}`;
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', e => {
        e.stopPropagation();
        this.closeMenu();
        item.run();
        // Unless the item took focus itself (Edit), the document keeps the keyboard.
        if (!this.layer.contains(document.activeElement) && !this.view.hasFocus) this.view.focus();
      });
      menu.append(b);
    });
    this.view.dom.append(menu);
    const root = this.view.dom.getBoundingClientRect();
    const r = anchor.getBoundingClientRect();
    const sx = this.view.scaleX || 1, sy = this.view.scaleY || 1;
    const left = Math.max(8, Math.min((r.right - root.left) / sx - menu.offsetWidth, this.view.dom.clientWidth - menu.offsetWidth - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${(r.bottom - root.top) / sy + 4}px`;
    this.menu = menu;
    const returnTo = document.activeElement as HTMLElement | null;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          // Arrow keys move through the items, wrapping.
          const buttons = [...menu.querySelectorAll('button')];
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
          buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
      }
      if (e.type === 'mousedown' && menu.contains(e.target as Node)) return;
      this.closeMenu();
      // Focus goes back where it was, or to the document.
      if (e.type !== 'mousedown') {
        if (returnTo && returnTo.isConnected && returnTo !== document.body) returnTo.focus({ preventScroll: true });
        else this.view.focus();
      }
    };
    setTimeout(() => {
      // Closed already: its cleanup has run, so listeners added now would stay.
      if (this.menu !== menu) return;
      document.addEventListener('mousedown', close, true);
      document.addEventListener('keydown', close, true);
      this.view.scrollDOM.addEventListener('scroll', close, { once: true });
    });
    this.menuCleanup = () => {
      document.removeEventListener('mousedown', close, true);
      document.removeEventListener('keydown', close, true);
      this.view.scrollDOM.removeEventListener('scroll', close);
    };
    (menu.querySelector('button') as HTMLButtonElement | null)?.focus({ preventScroll: true });
  }

  /** Copies through the async clipboard, or a hidden text box where that is missing (file:// WebKit). */
  private async copy(text: string): Promise<void> {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { /* fall back */ }
    if (!ok) {
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      this.view.dom.append(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      this.view.focus();
    }
    this.showToast(ok ? 'Copied' : 'Could not copy');
  }

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = null;
    this.menuCleanup?.();
    this.menuCleanup = null;
  }

  private openCommentMenu(anchor: HTMLElement, id: string, index: number): void {
    const t = findThread(this.state.parsed, id);
    const c = t?.comments[index];
    if (!t || !c) return;
    const items: MenuItem[] = [];
    if (c.author === this.self) {
      items.push({ label: 'Edit', run: () => {
        this.editing = { id, author: c.author, time: c.time, index };
        openThread(this.view, id);
        this.render();
        const ta = this.cards.get(id)?.querySelector<HTMLTextAreaElement>('textarea[data-role="edit"]');
        if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
        this.schedule();
      } });
    }
    items.push({ label: 'Copy text', run: () => { void this.copy(c.text); } });
    items.push('-');
    items.push({
      label: index === 0 ? 'Delete thread' : 'Delete reply',
      danger: true,
      run: () => this.withUndo(() => deleteComment(this.view, id, index), index === 0 ? 'Thread deleted' : 'Reply deleted'),
    });
    this.openMenu(anchor, items);
  }

  private openPillMenu(): void {
    const all = this.state.parsed.block?.threads ?? [];
    const resolved = all.filter(t => t.resolved).length;
    this.openMenu(this.pill, [
      { label: `Show resolved (${resolved})`, checked: this.state.showResolved, run: () => {
        this.view.dispatch({ effects: setShowResolved.of(!this.state.showResolved) });
      } },
      '-',
      { label: 'Next comment', key: '⌘⌥↓', run: () => { stepThread(this.view, 1); } },
      { label: 'Previous comment', key: '⌘⌥↑', run: () => { stepThread(this.view, -1); } },
    ]);
  }

  /** Runs a comment write and offers to take it back from the toast. */
  private withUndo(run: () => Transaction | null, message: string): void {
    const tr = run();
    if (!tr) return;
    // Later edits map this through, so Undo still lands where the write was.
    this.undo = { changes: tr.changes.invert(tr.startState.doc) };
    this.showToast(message, true);
  }

  private dropUndo(): void {
    this.undo = null;
    this.toast.querySelector('button')?.remove();
  }

  private showToast(message: string, withUndo = false): void {
    this.toast.replaceChildren(Object.assign(document.createElement('span'), { textContent: message }));
    if (withUndo) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Undo';
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', () => {
        const undo = this.undo;
        this.undo = null;
        this.toast.classList.remove('cm-md-comments-toast-shown');
        if (undo && !this.view.state.readOnly) {
          this.view.dispatch({
            changes: undo.changes,
            annotations: [commentOp.of(true), Transaction.userEvent.of('comment.undo'), Transaction.addToHistory.of(false)],
          });
        }
      });
      this.toast.append(b);
    }
    this.toast.classList.add('cm-md-comments-toast-shown');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast.classList.remove('cm-md-comments-toast-shown');
      this.undo = null;
    }, 6000);
  }
}

export const commentsUI = ViewPlugin.fromClass(CommentsUI);
