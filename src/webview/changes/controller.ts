/**
 * The changes view of one editor: keeps the file's history from the host,
 * runs comparisons, and shows them in the chosen layout with the changes bar,
 * the Changes panel and the hover bar; stamps and reverts.
 */
import { ChangeSet, Compartment, EditorState, Prec, StateEffect, Transaction, type Extension, type Text } from '@codemirror/state';
import { EditorView, ViewPlugin, showPanel, type ViewUpdate } from '@codemirror/view';
import type { HistoryHost, HistoryStatus, Version } from '../history-host';
import { getRail } from '../rail-api';
import { externalChange } from '../change-marks';
import { revealSyntaxMode } from '../reveal';
import { setSourceView } from '../source-view';
import { renderBar, type Layout } from './bar';
import { faceHTML, shortWhen, whenLabel, whoName, ICONS, esc } from './faces';
import { renderHistory, versionLabel, versionTitle } from './history';
import {
  chainSpecs, compareChain, countByWho, defaultFrom, filterChanges, loadChain, readText, shownChanges,
  NOW_ID, SESSION_OPEN_ID, type Comparison, type SessionLog, type TextCache, type ViewChange,
} from './model';
import { setPane, type PaneItem, type PaneStyle } from './pane';
import { alignPanes, alignment, createPane, parseAll, type Alignment } from './panes';
import { applyReplacements, keepComments } from './revert';

/** User edits made by Revert (and its Undo): ordinary edits, saved and undoable. */
export const REVERT_EVENT = 'input.revert';

/** At most this many outside writes are remembered in memory (the host keeps the rest). */
const MAX_WRITES = 40;
const RECOMPUTE_MS = 350;
const DOT_MS = 400;
const HOVER_HIDE_MS = 220;
/**
 * The history panel opens with the view only where the document keeps a
 * comfortable width beside it (as Contents starts open from 1100px); in
 * narrower editors it waits for "Since ▾".
 */
const PANEL_MIN_WIDTH = 1100;

const conf = new Compartment();

/** While a read-only layout shows, the text changes only by outside writes and Revert. */
const readOnlyLayout = EditorState.changeFilter.of(tr => tr.annotation(externalChange) === true || tr.isUserEvent(REVERT_EVENT));

/** Widgets that edit the text on a click (task checkboxes, table cells). */
const EDITING_WIDGETS = '.cm-md-checkbox-widget, .cm-md-table-widget';
const BLOCKED_EVENTS = ['mousedown', 'click', 'dblclick', 'contextmenu', 'paste', 'cut', 'beforeinput', 'keydown'] as const;

type Mapping = Array<[number, number]>;

interface Overlay {
  kind: 'single' | 'side';
  source: boolean;
  root: HTMLElement;
  scroller: HTMLElement;
  left: EditorView | null;
  right: EditorView;
  align: Alignment | null;
  rows: HTMLElement | null;
  mid: HTMLElement | null;
  frame: number | null;
  passes: number;
}

export class ChangesController {
  /* history */
  versions: Version[] = [];
  status: HistoryStatus | null = null;
  /** Version texts, least recently used dropped beyond TEXT_CACHE_SIZE. */
  private texts: TextCache = new Map();
  readonly session: SessionLog;
  private headText: { id: string; text: string } | null = null;
  dot = false;
  stamping = false;
  private loaded = false;

  /* the view */
  on = false;
  layout: Layout = 'inline';
  source = false;
  /** The view was opened from Source view, which comes back when it closes. */
  private returnToSource = false;
  filter = 'all';
  /** null: the default (newest commit or stamp, …). */
  from: string | null = null;
  to = NOW_ID;
  cur: number | null = null;
  comparison: Comparison | null = null;
  busy = false;
  error: string | null = null;
  private token = 0;
  /** Where each change of the comparison sits in the editor now (comparisons ending now). */
  private mapped: Mapping | null = null;
  private capture: { doc: Text; changes: ChangeSet } | null = null;

  /* DOM */
  readonly bar: HTMLElement;
  private historyBody: HTMLElement | null = null;
  private overlay: Overlay | null = null;
  private hoverBar: HTMLElement;
  private hoverFor: number | null = null;
  private hoverTimer: ReturnType<typeof setTimeout> | null = null;
  private recomputeTimer: ReturnType<typeof setTimeout> | null = null;
  private dotTimer: ReturnType<typeof setTimeout> | null = null;
  private keepOnClose = false;
  /** The toast's Undo for the last revert, kept mapped through later edits; dropped by an outside write. */
  private pendingUndo: { inverse: ChangeSet } | null = null;
  private unsubscribe: () => void;
  private resize: ResizeObserver | null = null;
  private destroyed = false;
  /** A historical or overlay layout is showing. */
  private readOnly = false;

  constructor(readonly view: EditorView, readonly host: HistoryHost) {
    this.session = { openText: view.state.doc.toString(), openTime: Date.now(), writes: [] };
    this.bar = document.createElement('div');
    this.bar.className = 'cm-md-chg-bar';
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Changes');
    this.hoverBar = document.createElement('div');
    this.hoverBar.className = 'cm-md-chg-cbar';
    this.hoverBar.setAttribute('role', 'dialog');
    this.hoverBar.addEventListener('mouseenter', () => this.cancelHide());
    this.hoverBar.addEventListener('mouseleave', () => this.hideHover());
    this.hoverBar.addEventListener('mousedown', e => e.preventDefault());
    view.dom.append(this.hoverBar);
    view.dom.addEventListener('mouseover', this.onOver);
    view.dom.addEventListener('mouseout', this.onOut);
    view.dom.addEventListener('click', this.onClick);
    view.dom.addEventListener('keydown', this.onStampKey, true);
    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resize = new ResizeObserver(() => {
        const w = this.bar.clientWidth;
        this.bar.classList.toggle('cm-md-chg-bar-narrow', w > 0 && w < 860);
        this.bar.classList.toggle('cm-md-chg-bar-tight', w > 0 && w < 600);
        this.placeOverlay();
      });
      this.resize.observe(this.bar);
      this.resize.observe(view.scrollDOM);
    }
    view.dom.ownerDocument.defaultView?.addEventListener('keydown', this.onWindowKey);
    // Ahead of the widgets' own capture listeners on the editor.
    for (const type of BLOCKED_EVENTS) view.dom.ownerDocument.addEventListener(type, this.onEditingWidget, true);
    this.unsubscribe = host.subscribe(() => void this.reloadHistory());
    void this.reloadHistory();
  }

  /** In a read-only layout, task checkboxes and table cells do nothing (no edit, no caret). */
  private onEditingWidget = (e: Event): void => {
    if (!this.on || !this.readOnly) return;
    const target = e.target as Element | null;
    if (!target?.closest || !this.view.contentDOM.contains(target) || !target.closest(EDITING_WIDGETS)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  private onWindowKey = (e: KeyboardEvent): void => {
    // With no field focused, the page still accepts the stamp shortcut.
    const doc = this.view.dom.ownerDocument;
    if (e.target === doc.body || e.target === doc.documentElement || e.target === doc) this.onStampKey(e);
    if (this.onKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  /* ---------- history ---------- */

  async reloadHistory(): Promise<void> {
    let status: HistoryStatus | null = null;
    let versions: Version[] = [];
    try {
      [status, versions] = await Promise.all([this.host.status(), this.host.list()]);
    } catch (error) {
      console.error(error);
    }
    if (this.destroyed) return;
    this.status = status;
    this.versions = Array.isArray(versions) ? versions : [];
    this.loaded = true;
    await this.updateDot();
    if (this.destroyed) return;
    // Stamp may have become possible or impossible (status), whatever the dot did.
    getRail(this.view)?.refresh();
    if (this.on) {
      this.renderHistoryPanel();
      this.recompute();
    }
  }

  private newestGit(): Version | undefined {
    return this.versions.find(v => v.kind === 'commit' || v.kind === 'stamp');
  }

  /** The stamp's dot: the text differs from the newest commit or stamp (or was never stamped). */
  async updateDot(): Promise<void> {
    const git = this.status?.git;
    let dot = false;
    if (git === 'untracked') dot = this.view.state.doc.length > 0;
    else if (git === 'tracked') {
      const head = this.newestGit();
      if (head) {
        if (this.headText?.id !== head.id) {
          const text = await readText(head.id, this.host, this.texts);
          if (this.destroyed) return;
          this.headText = text == null ? null : { id: head.id, text };
        }
        dot = !!this.headText && this.headText.text !== this.view.state.doc.toString();
      } else dot = this.view.state.doc.length > 0;
    }
    if (dot !== this.dot) {
      this.dot = dot;
      getRail(this.view)?.refresh();
    }
  }

  /** Why Stamp is unavailable, as the rail's short lowercase phrase ("not in a git repository"), or null. */
  stampReason(): string | null {
    if (this.stamping) return 'stamping…';
    const s = this.status;
    if (!s) return null;
    if (s.reason) {
      const r = s.reason.trim().replace(/\.$/, '');
      // "Not in a git repository" reads "not in a git repository"; "HEAD is detached" keeps its capitals.
      return /^[A-Z][a-z]/.test(r) ? r[0].toLowerCase() + r.slice(1) : r;
    }
    if (s.git === 'none') return 'not in a git repository';
    if (s.git === 'ignored') return 'ignored by git';
    return null;
  }

  async stamp(): Promise<void> {
    if (this.stamping || this.stampReason()) return;
    const rail = getRail(this.view);
    this.stamping = true;
    rail?.refresh();
    let result: Awaited<ReturnType<HistoryHost['stamp']>>;
    try {
      result = await this.host.stamp();
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (this.destroyed) return;
    this.stamping = false;
    if (result.ok) {
      rail?.pulse('stamp');
      rail?.toast(`Stamped ${result.sha.slice(0, 7)}`);
      // The default comparison follows the new stamp (it is the newest commit now).
      await this.reloadHistory();
    } else {
      rail?.toast(result.error || 'Could not stamp');
    }
    rail?.refresh();
  }

  /* ---------- turning the view on and off ---------- */

  toggle(): void {
    if (this.on) this.close();
    else this.open();
  }

  open(): void {
    if (this.on) return;
    // Opened from Source view: start in the view's own Source layout, and go back to Source view after.
    this.returnToSource = setSourceView(this.view, false);
    if (this.returnToSource && this.layout === 'editor') this.layout = 'inline';
    this.on = true;
    this.from = null;
    this.to = NOW_ID;
    this.filter = 'all';
    this.cur = null;
    this.source = this.returnToSource;
    this.comparison = null;
    this.error = null;
    this.configure();
    const rail = getRail(this.view);
    if (rail && rail.panelOpen() !== 'changes' && this.view.dom.clientWidth >= PANEL_MIN_WIDTH) rail.openPanel('changes');
    this.recompute(true);
    this.render();
  }

  close(): void {
    if (!this.on) return;
    this.on = false;
    this.readOnly = false;
    this.token++;
    this.comparison = null;
    this.mapped = null;
    this.capture = null;
    this.cur = null;
    this.hideHover(0);
    this.removeOverlay();
    if (this.recomputeTimer) clearTimeout(this.recomputeTimer);
    const rail = getRail(this.view);
    if (rail?.panelOpen() === 'changes') {
      this.keepOnClose = true;
      try { rail.closePanel(); } finally { this.keepOnClose = false; }
    }
    this.view.dispatch({ effects: [setPane.of(null), conf.reconfigure([])], selection: this.view.state.selection });
    if (this.returnToSource) {
      this.returnToSource = false;
      setSourceView(this.view, true);
    }
    rail?.refresh();
    this.view.focus();
  }

  /** The bar's Source switch, and the rail's Source button while the view shows. */
  toggleSource(): void {
    // The editable layout has no Source: show the changes inline instead.
    if (!this.source && this.layout === 'editor') this.setLayout('inline');
    this.source = !this.source;
    this.cur = null;
    this.render();
    getRail(this.view)?.refresh();
  }

  /** The history panel was closed by the user (× or Escape): leave the view too. */
  panelClosed(): void {
    if (!this.keepOnClose) this.close();
  }

  private mainShows(): boolean {
    return this.to === NOW_ID && !this.source && this.layout !== 'side';
  }

  /** Inline and quiet editor layouts edit Now; historical/overlay views cannot edit it. */
  private configure(): void {
    const ext: Extension[] = [
      showPanel.of(() => ({ dom: this.bar, top: true })),
      EditorView.editorAttributes.of({ class: 'cm-md-chg-on' }),
    ];
    const editable = this.mainShows();
    this.readOnly = !editable;
    const effects: StateEffect<unknown>[] = [];
    if (!editable) {
      // Not EditorState.readOnly: core's guard would block Revert too. Only
      // outside writes and Revert (and its Undo) may change the text here;
      // checkbox clicks and table cells would otherwise edit and autosave.
      ext.push(Prec.highest([EditorView.editable.of(false), revealSyntaxMode('focused'), readOnlyLayout]));
      if (this.view.hasFocus) this.view.contentDOM.blur();
      // CodeMirror reports a blur in a transaction of its own that it drops
      // when another dispatch comes first (ours do), leaving the editor
      // "focused" and its caret line raw. Report it here instead.
      for (const effect of this.view.state.facet(EditorView.focusChangeEffect)) {
        const e = effect(this.view.state, false);
        if (e) effects.push(e);
      }
    }
    effects.push(conf.reconfigure(ext));
    this.view.dispatch({ effects, selection: this.view.state.selection });
  }

  /* ---------- comparing ---------- */

  effectiveFrom(): string {
    return this.from ?? defaultFrom(this.versions);
  }

  private scheduleRecompute(ms: number): void {
    if (this.recomputeTimer) clearTimeout(this.recomputeTimer);
    this.recomputeTimer = setTimeout(() => {
      this.recomputeTimer = null;
      this.recompute();
    }, ms);
  }

  recompute(initial = false): void {
    if (!this.on) return;
    if (!this.loaded && initial) {
      // reloadHistory recomputes when the list arrives.
      this.busy = true;
      this.renderBar();
      return;
    }
    const token = ++this.token;
    const doc = this.view.state.doc;
    const specs = chainSpecs(this.versions, this.effectiveFrom(), this.to, this.session, doc.toString());
    if (!specs) {
      this.busy = false;
      this.error = 'That version is no longer in the history';
      this.comparison = null;
      this.render();
      return;
    }
    this.capture = { doc, changes: ChangeSet.empty(doc.length) };
    this.busy = true;
    this.renderBar();
    void loadChain(specs, this.host, this.texts).then(chain => {
      if (token !== this.token || !this.on) return;
      this.busy = false;
      if (!chain) {
        this.error = 'Could not read that version';
        this.comparison = null;
        this.render();
        return;
      }
      const comparison = compareChain(chain);
      // The hover bar names a change by its index, which the new comparison may give another change.
      if (this.hoverFor !== null) this.hideHover(0);
      this.error = null;
      this.comparison = comparison;
      this.mapped = null;
      if (this.to === NOW_ID && this.capture) {
        const ch = this.capture.changes;
        this.mapped = comparison.changes.map(c => {
          const from = ch.mapPos(c.bFrom, 1);
          return [from, Math.max(from, ch.mapPos(c.bTo, -1))];
        });
      }
      if (this.cur !== null && !this.visible().some(c => c.index === this.cur)) this.cur = null;
      this.render();
    });
  }

  /** The changes the current layout shows, after the filter, in document order. */
  visible(): ViewChange[] {
    if (!this.comparison) return [];
    return filterChanges(shownChanges(this.comparison, this.source), this.filter);
  }

  /* ---------- editor updates ---------- */

  update(u: ViewUpdate): void {
    if (!u.docChanged) return;
    let external = false;
    let revert = false;
    let history = false;
    for (const tr of u.transactions) {
      if (!tr.docChanged) continue;
      if (tr.annotation(externalChange)) {
        external = true;
        this.session.writes.push({ time: Date.now(), pre: tr.startState.doc.toString(), post: tr.newDoc.toString() });
        if (this.session.writes.length > MAX_WRITES) this.session.writes.shift();
      }
      if (tr.isUserEvent(REVERT_EVENT)) revert = true;
      // ⌘Z or ⌘⇧Z may have undone the revert already; its inverse would then apply twice.
      if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) history = true;
      this.mapThrough(tr.changes);
    }
    if (external || history) this.pendingUndo = null;
    if (this.dotTimer) clearTimeout(this.dotTimer);
    this.dotTimer = setTimeout(() => void this.updateDot(), DOT_MS);
    if (this.on && this.to === NOW_ID) this.scheduleRecompute(external || revert ? 0 : RECOMPUTE_MS);
  }

  private mapThrough(changes: ChangeSet): void {
    if (this.capture) this.capture.changes = this.capture.changes.compose(changes);
    if (this.mapped) {
      this.mapped = this.mapped.map(([f, t]) => {
        const from = changes.mapPos(f, 1);
        return [from, Math.max(from, changes.mapPos(t, -1))];
      });
    }
    if (this.pendingUndo) this.pendingUndo.inverse = this.pendingUndo.inverse.map(changes);
  }

  /* ---------- rendering ---------- */

  render(): void {
    if (this.destroyed) return;
    this.renderBar();
    this.renderHistoryPanel();
    if (!this.on) return;
    const cmp = this.comparison;
    const main = this.mainShows();
    const effects = [];
    if (main) {
      this.removeOverlay();
      effects.push(setPane.of(cmp ? { style: this.layout as PaneStyle, items: this.items('b'), cur: this.cur } : null));
    } else {
      effects.push(setPane.of(null));
    }
    const wantEditable = main;
    const isEditable = this.view.state.facet(EditorView.editable);
    this.view.dispatch({ effects });
    if (wantEditable !== isEditable) this.configure();
    if (!main && cmp) this.showOverlay(cmp);
    else if (!main && this.overlay) {
      // A new comparison is on its way: no highlights on the old text meanwhile.
      for (const pane of [this.overlay.left, this.overlay.right]) pane?.dispatch({ effects: setPane.of(null) });
    }
    getRail(this.view)?.refresh();
  }

  /** Pane items for side 'a' (older text) or 'b' (newer text). */
  private items(side: 'a' | 'b', positions: 'main' | 'text' = 'main'): PaneItem[] {
    const cmp = this.comparison;
    if (!cmp) return [];
    return this.visible().map(c => {
      if (side === 'a') return { index: c.index, who: c.who, from: c.aFrom, to: c.aTo, other: cmp.b.slice(c.bFrom, c.bTo), block: c.block };
      const m = positions === 'main' ? this.mapped?.[c.index] : undefined;
      return { index: c.index, who: c.who, from: m ? m[0] : c.bFrom, to: m ? m[1] : c.bTo, other: cmp.a.slice(c.aFrom, c.aTo), block: c.block };
    });
  }

  private labelHTML(): string {
    if (this.error) return `<span class="cm-md-chg-error">${esc(this.error)}</span>`;
    const from = this.versionById(this.effectiveFrom());
    const fromLabel = esc(this.effectiveFrom() === SESSION_OPEN_ID ? 'Opened' : versionLabel(from));
    if (this.to !== NOW_ID) return `<b>${fromLabel}</b> to <b>${esc(versionLabel(this.versionById(this.to)))}</b>`;
    if (this.comparison && !this.visibleUnfiltered().length) return `No changes since <b>${fromLabel}</b>`;
    return `Since <b>${fromLabel}</b>`;
  }

  private visibleUnfiltered(): ViewChange[] {
    return this.comparison ? shownChanges(this.comparison, this.source) : [];
  }

  versionById(id: string): Version | undefined {
    return this.versions.find(v => v.id === id);
  }

  renderBar(): void {
    if (!this.on) return;
    const all = this.visibleUnfiltered();
    const counts = countByWho(all);
    // A filter whose author has no changes left (all reverted) shows everything again.
    if (this.comparison && this.filter !== 'all' && !counts.some(c => c.key === this.filter)) this.filter = 'all';
    const vis = this.visible();
    const rail = getRail(this.view);
    renderBar(this.bar, {
      label: this.labelHTML(),
      panelOpen: rail?.panelOpen() === 'changes',
      counts,
      total: all.length,
      filter: this.filter,
      visible: vis.length,
      current: this.cur === null ? -1 : vis.findIndex(c => c.index === this.cur),
      layout: this.layout,
      source: this.source,
      busy: this.busy,
      commentOnly: this.source ? all.filter(c => c.hidden).length : 0,
    }, {
      toggleHistory: () => this.toggleHistory(),
      setFilter: key => { this.filter = key; this.cur = null; this.render(); },
      step: dir => this.step(dir),
      setLayout: layout => this.setLayout(layout),
      toggleSource: () => this.toggleSource(),
      done: () => this.close(),
    });
  }

  setLayout(layout: Layout): void {
    if (layout === this.layout) return;
    const top = this.topPos();
    this.layout = layout;
    if (layout === 'editor') this.source = false;
    this.render();
    this.configure();
    this.scrollTo(top);
  }

  toggleHistory(): void {
    const rail = getRail(this.view);
    if (!rail) return;
    if (rail.panelOpen() === 'changes') {
      this.keepOnClose = true;
      try { rail.closePanel(); } finally { this.keepOnClose = false; }
    } else {
      rail.openPanel('changes');
    }
    this.renderBar();
  }

  /* ---------- the Changes panel ---------- */

  mountHistory(body: HTMLElement): () => void {
    this.historyBody = body;
    // The panel is the view's history: restored on its own (⌘/ reopens the
    // last panel), it brings the view back rather than lying dead beside it.
    if (!this.on) this.open();
    this.renderHistoryPanel();
    this.renderBar();
    return () => {
      if (this.historyBody === body) this.historyBody = null;
      queueMicrotask(() => this.renderBar());
    };
  }

  private renderHistoryPanel(): void {
    const body = this.historyBody;
    if (!body) return;
    renderHistory(body, {
      versions: this.versions,
      status: this.status,
      from: this.effectiveFrom(),
      to: this.to,
      nowMeta: this.nowMeta(),
      sessionOpen: this.versions.length ? null : this.session.openTime,
    }, (id, other) => this.pick(id, other));
  }

  private nowMeta(): string {
    const git = this.status?.git;
    if (git === 'untracked') return 'Not stamped yet';
    if (git !== 'tracked') return 'This file, as it is';
    const head = this.headText;
    if (!head) return '';
    const doc = this.view.state.doc.toString();
    if (head.text === doc) return 'Nothing unstamped';
    const n = compareChain([{ id: head.id, text: head.text, kind: 'git' }, { id: NOW_ID, text: doc, kind: 'held' }]).changes.filter(c => !c.hidden).length;
    return n ? `${n} unstamped change${n === 1 ? '' : 's'}` : 'Nothing unstamped';
  }

  private timeOf(id: string): number {
    if (id === NOW_ID) return Infinity;
    if (id === SESSION_OPEN_ID) return this.session.openTime;
    return this.versionById(id)?.time ?? 0;
  }

  /** A click in the timeline: compare from it to now; ⌘-click: make it the other end. */
  pick(id: string, otherEnd: boolean): void {
    let from = this.effectiveFrom();
    let to = this.to;
    if (otherEnd) {
      if (id === from) return;
      to = id;
    } else if (id === NOW_ID) {
      to = NOW_ID;
    } else {
      from = id;
      if (this.timeOf(to) <= this.timeOf(from)) to = NOW_ID;
    }
    if (this.timeOf(from) > this.timeOf(to)) [from, to] = [to, from];
    if (from === to) to = NOW_ID;
    // Choosing the default end explicitly keeps it the default (it follows new stamps).
    if (from !== this.effectiveFrom()) this.from = from;
    const toChanged = to !== this.to;
    this.to = to;
    this.filter = 'all';
    this.cur = null;
    this.comparison = null;
    this.mapped = null;
    if (toChanged) this.configure();
    this.recompute();
    this.render();
  }

  /* ---------- stepping ---------- */

  step(dir: 1 | -1): void {
    const vis = this.visible();
    if (!vis.length) return;
    let i = this.cur === null ? -1 : vis.findIndex(c => c.index === this.cur);
    i = i < 0 ? (dir > 0 ? 0 : vis.length - 1) : (i + dir + vis.length) % vis.length;
    this.cur = vis[i].index;
    this.render();
    this.revealChange(vis[i]);
  }

  private revealChange(c: ViewChange): void {
    if (this.mainShows()) {
      const m = this.mapped?.[c.index];
      const pos = m ? m[0] : c.bFrom;
      this.view.dispatch({ effects: EditorView.scrollIntoView(Math.min(pos, this.view.state.doc.length), { y: 'center' }) });
    } else if (this.overlay) {
      const pane = this.overlay.right;
      pane.dispatch({ effects: EditorView.scrollIntoView(Math.min(c.bFrom, pane.state.doc.length), { y: 'center' }) });
    }
    // Show the hover bar on the change (its Revert in reach), once it is drawn.
    setTimeout(() => {
      const sel = `[data-chg="${c.index}"]`;
      const el = this.view.dom.querySelector<HTMLElement>(`.cm-content ${sel}`) ?? this.view.dom.querySelector<HTMLElement>(sel);
      if (el && this.on && this.cur === c.index) this.showHover(c.index, el);
    }, 60);
  }

  /** The document position at the top of whichever editor is showing. */
  private topPos(): number {
    const v = this.overlay ? this.overlay.right : this.view;
    try {
      const rect = v.scrollDOM.getBoundingClientRect();
      const scroller = this.overlay?.kind === 'side' ? this.overlay.scroller : v.scrollDOM;
      const top = scroller.getBoundingClientRect().top - rect.top + scroller.scrollTop;
      return v.lineBlockAtHeight(Math.max(0, top - (v.documentTop - rect.top))).from;
    } catch {
      return 0;
    }
  }

  /** Scrolls whichever editor is showing (after a layout switch has drawn it) to `pos`. */
  private scrollTo(pos: number): void {
    if (!pos) return;
    requestAnimationFrame(() => {
      if (!this.on) return;
      const target = this.overlay ? this.overlay.right : this.view;
      target.dispatch({ effects: EditorView.scrollIntoView(Math.min(pos, target.state.doc.length), { y: 'start', yMargin: 24 }) });
    });
  }

  /* ---------- overlays: older texts, Source, side by side ---------- */

  private showOverlay(cmp: Comparison): void {
    const kind = this.layout === 'side' ? 'side' : 'single';
    let o = this.overlay;
    if (o && (o.kind !== kind || o.source !== this.source)) {
      this.removeOverlay();
      o = null;
    }
    const style: PaneStyle = kind === 'side' ? 'right' : this.layout === 'editor' ? 'editor' : 'inline';
    const fresh = !o || o.right.state.doc.toString() !== cmp.b || (o.left !== null && o.left.state.doc.toString() !== cmp.a);
    if (!o) {
      o = this.buildOverlay(kind, cmp);
      this.overlay = o;
    } else {
      setText(o.right, cmp.b);
      if (o.left) setText(o.left, cmp.a);
    }
    const raw = this.source;
    o.right.dispatch({ effects: setPane.of({ style, items: this.items('b', 'text'), cur: this.cur, raw }) });
    if (o.left) o.left.dispatch({ effects: setPane.of({ style: 'left', items: this.items('a'), cur: this.cur, raw }) });
    if (kind === 'side') {
      if (fresh && o.left) {
        parseAll(o.left);
        parseAll(o.right);
      }
      // Every change shapes the alignment; only the ones shown get a row.
      const shown = new Set(this.visible().map(c => c.index));
      const al = alignment(cmp.a, cmp.b, cmp.changes);
      al.rows = al.rows
        .map(row => ({ ...row, indices: row.indices.filter(i => shown.has(i)) }))
        .filter(row => row.indices.length > 0);
      o.align = al;
      this.fillHeads(o);
      this.scheduleAlign();
    }
    this.placeOverlay();
  }

  private buildOverlay(kind: 'single' | 'side', cmp: Comparison): Overlay {
    const root = document.createElement('div');
    root.className = `cm-md-chg-overlay cm-md-chg-overlay-${kind}${this.source ? ' cm-md-chg-overlay-source' : ''}`;
    this.view.dom.append(root);
    const listen = EditorView.updateListener.of(u => {
      if (u.geometryChanged || u.heightChanged) this.scheduleAlign();
    });
    if (kind === 'single') {
      const holder = document.createElement('div');
      holder.className = 'cm-md-chg-pane cm-md-chg-pane-single';
      root.append(holder);
      const right = createPane({ parent: holder, text: cmp.b, source: this.source });
      right.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
      return { kind, source: this.source, root, scroller: right.scrollDOM, left: null, right, align: null, rows: null, mid: null, frame: null, passes: 0 };
    }
    const scroller = document.createElement('div');
    scroller.className = 'cm-md-chg-side-scroll';
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    const head = document.createElement('div');
    head.className = 'cm-md-chg-side-head';
    const grid = document.createElement('div');
    grid.className = 'cm-md-chg-side-grid';
    const rows = document.createElement('div');
    rows.className = 'cm-md-chg-side-rows';
    const leftHolder = document.createElement('div');
    leftHolder.className = 'cm-md-chg-pane cm-md-chg-pane-left';
    const mid = document.createElement('div');
    mid.className = 'cm-md-chg-side-mid';
    const rightHolder = document.createElement('div');
    rightHolder.className = 'cm-md-chg-pane cm-md-chg-pane-right';
    grid.append(rows, leftHolder, mid, rightHolder);
    scroller.append(head, grid);
    root.append(scroller);
    const left = createPane({ parent: leftHolder, text: cmp.a, source: this.source, extensions: listen });
    const right = createPane({ parent: rightHolder, text: cmp.b, source: this.source, extensions: listen });
    grid.addEventListener('mousemove', this.onSideMove);
    grid.addEventListener('mouseleave', () => this.markRow(null));
    return { kind, source: this.source, root, scroller, left, right, align: null, rows, mid, frame: null, passes: 0 };
  }

  private fillHeads(o: Overlay): void {
    const head = o.root.querySelector('.cm-md-chg-side-head');
    if (!head) return;
    // "Stamp · Today, 11:58" over the older text, "Now" (or the newer version) over the other.
    const label = (id: string): string => {
      if (id === NOW_ID) return '<b>Now</b>';
      const v = this.versionById(id);
      const time = id === SESSION_OPEN_ID ? this.session.openTime : v?.time;
      return `<b>${esc(versionTitle(v))}</b>${time ? `<span>· ${esc(whenLabel(time))}</span>` : ''}`;
    };
    head.innerHTML = `<div class="cm-md-chg-hd">${label(this.effectiveFrom())}</div><div></div><div class="cm-md-chg-hd">${label(this.to)}</div>`;
  }

  private scheduleAlign(): void {
    const o = this.overlay;
    if (!o || o.kind !== 'side' || o.frame !== null) return;
    o.passes = 0;
    o.frame = requestAnimationFrame(() => this.runAlign());
  }

  private runAlign(): void {
    const o = this.overlay;
    if (!o || !o.left || !o.align) return;
    o.frame = null;
    const changed = alignPanes(o.left, o.right, o.align);
    if (changed && ++o.passes < 6) {
      o.frame = requestAnimationFrame(() => this.runAlign());
      return;
    }
    this.placeRows();
  }

  /** Light row backgrounds behind changed rows and a Revert button per row in the middle. */
  private placeRows(): void {
    const o = this.overlay;
    if (!o || !o.align || !o.rows || !o.mid || !o.left) return;
    const gridTop = o.rows.getBoundingClientRect().top;
    const yOf = (v: EditorView, pos: number): number => v.documentTop - gridTop + v.lineBlockAt(Math.min(pos, v.state.doc.length)).top;
    const endOf = (v: EditorView): number => v.documentTop - gridTop + v.contentHeight - 16;
    const rows: string[] = [];
    const buttons: string[] = [];
    const canRevert = this.to === NOW_ID;
    o.align.rows.forEach((row, i) => {
      const top = Math.min(yOf(o.left!, row.a), yOf(o.right, row.b));
      const anchor = row.end >= 0 ? o.align!.anchors[row.end] : null;
      const bottom = anchor ? Math.max(yOf(o.left!, anchor.a), yOf(o.right, anchor.b)) : Math.max(endOf(o.left!), endOf(o.right));
      rows.push(`<div class="cm-md-chg-row" data-row="${i}" style="top:${Math.round(top)}px;height:${Math.max(8, Math.round(bottom - top))}px"></div>`);
      if (canRevert) {
        const label = row.indices.length > 1 ? 'Revert the changes in this block' : 'Revert this change';
        buttons.push(`<button type="button" class="cm-md-chg-ib cm-md-chg-rowrevert" data-row="${i}" title="${label}" aria-label="${label}" style="top:${Math.round(top + 6)}px">${ICONS.revert}</button>`);
      }
    });
    o.rows.innerHTML = rows.join('');
    o.mid.innerHTML = buttons.join('');
  }

  private onSideMove = (e: MouseEvent): void => {
    const o = this.overlay;
    if (!o?.rows) return;
    const y = e.clientY;
    let hit: string | null = null;
    for (const el of Array.from(o.rows.children) as HTMLElement[]) {
      const r = el.getBoundingClientRect();
      if (y >= r.top && y <= r.bottom) hit = el.dataset.row ?? null;
    }
    this.markRow(hit);
  };

  private markRow(row: string | null): void {
    const o = this.overlay;
    if (!o?.root) return;
    for (const el of Array.from(o.root.querySelectorAll<HTMLElement>('[data-row]'))) {
      el.classList.toggle('cm-md-chg-row-hover', el.dataset.row === row);
    }
  }

  private placeOverlay(): void {
    const o = this.overlay;
    if (!o) return;
    const s = this.view.scrollDOM;
    o.root.style.top = `${s.offsetTop}px`;
    o.root.style.left = `${s.offsetLeft}px`;
    o.root.style.width = `${s.offsetWidth}px`;
    o.root.style.height = `${s.offsetHeight}px`;
    o.root.style.paddingLeft = s.style.paddingLeft;
  }

  private removeOverlay(): void {
    const o = this.overlay;
    if (!o) return;
    this.overlay = null;
    if (o.frame !== null) cancelAnimationFrame(o.frame);
    o.left?.destroy();
    o.right.destroy();
    o.root.remove();
  }

  /* ---------- hover bar and reverting ---------- */

  private changeAt(index: number): ViewChange | undefined {
    return this.comparison?.changes[index];
  }

  private onOver = (e: MouseEvent): void => {
    if (!this.on) return;
    const el = (e.target as Element).closest?.<HTMLElement>('[data-chg]');
    if (!el || !this.view.dom.contains(el) || this.hoverBar.contains(el)) return;
    const index = Number(el.dataset.chg);
    if (!Number.isInteger(index)) return;
    if (this.hoverFor === index && this.hoverBar.classList.contains('cm-md-chg-cbar-shown')) {
      this.cancelHide();
      return;
    }
    this.showHover(index, el);
  };

  private onOut = (e: MouseEvent): void => {
    if (!this.on) return;
    const el = (e.target as Element).closest?.('[data-chg]');
    if (el && !this.hoverBar.contains(e.relatedTarget as Node)) this.hideHover();
  };

  private onClick = (e: MouseEvent): void => {
    if (!this.on) return;
    const target = e.target as Element;
    const rv = target.closest?.<HTMLButtonElement>('.cm-md-chg-rv');
    if (rv && this.hoverBar.contains(rv) && !rv.disabled && this.hoverFor !== null) {
      this.revert([this.hoverFor]);
      return;
    }
    const rowBtn = target.closest?.<HTMLElement>('.cm-md-chg-rowrevert');
    if (rowBtn && this.overlay?.align) {
      const row = this.overlay.align.rows[Number(rowBtn.dataset.row)];
      if (row) this.revert(row.indices);
    }
  };

  private onScroll = (): void => {
    if (this.hoverBar.classList.contains('cm-md-chg-cbar-shown')) this.hideHover(0);
  };

  private cancelHide(): void {
    if (this.hoverTimer) clearTimeout(this.hoverTimer);
    this.hoverTimer = null;
  }

  hideHover(ms = HOVER_HIDE_MS): void {
    this.cancelHide();
    const hide = (): void => {
      this.hoverBar.classList.remove('cm-md-chg-cbar-shown');
      this.hoverFor = null;
    };
    if (ms <= 0) hide();
    else this.hoverTimer = setTimeout(hide, ms);
  }

  showHover(index: number, anchor: HTMLElement): void {
    const c = this.changeAt(index);
    if (!c || !this.comparison) return;
    this.cancelHide();
    this.hoverFor = index;
    const restore = c.bTo === c.bFrom;
    const canRevert = this.to === NOW_ID;
    const time = c.time;
    const git = this.status?.git;
    const when = time === undefined ? '' : time === Infinity ? (git === 'tracked' || git === 'untracked' ? 'Unstamped' : 'Now') : shortWhen(time);
    const old = this.comparison.a.slice(c.aFrom, c.aTo);
    const was = this.layout === 'editor' && old.trim() && !c.block
      ? `<span class="cm-md-chg-was">was <s>${esc(old.replace(/<!--\/?c\d+-->/g, '').slice(0, 80))}</s></span>` : '';
    const label = restore ? 'Restore' : 'Revert';
    const title = canRevert ? (restore ? 'Put the deleted text back' : 'Undo this change') : 'Only changes up to now can be reverted';
    this.hoverBar.innerHTML = `${faceHTML(c.who)}<span class="cm-md-chg-who">${esc(whoName(c.who))}</span>${when ? `<span class="cm-md-chg-when">${esc(when)}</span>` : ''}${was}<button type="button" class="cm-md-chg-rv" title="${title}"${canRevert ? '' : ' disabled'}>${ICONS.revert}${label}</button>`;
    this.hoverBar.dataset.chg = String(index);
    this.hoverBar.classList.add('cm-md-chg-cbar-shown');
    // Anchor on the change itself rather than its face or margin bar.
    let target = anchor;
    if (anchor.closest('.cm-md-chg-layer, .cm-md-chg-gav')) {
      const editor = anchor.closest('.cm-editor');
      const inText = editor?.querySelector<HTMLElement>(`.cm-content [data-chg="${index}"]`);
      if (inText) target = inText;
    }
    this.placeHover(target, index);
  }

  /**
   * Puts the hover bar where it covers no text and no other change: above
   * the hovered range (6px clear of it), else below its block, else in the
   * margin right of the text, else below the range. Never over another change.
   */
  private placeHover(target: HTMLElement, index: number): void {
    const root = this.view.dom.getBoundingClientRect();
    const sx = this.view.scaleX || 1;
    const sy = this.view.scaleY || 1;
    const w = this.hoverBar.offsetWidth * sx;
    const h = (this.hoverBar.offsetHeight || 32) * sy;
    const rects = Array.from(target.getClientRects());
    const first = rects[0] ?? target.getBoundingClientRect();
    const last = rects[rects.length - 1] ?? first;
    const editor = target.closest<HTMLElement>('.cm-editor') ?? this.view.dom;
    const block = (target.closest('.cm-line, .cm-md-chg-delblock') ?? target).getBoundingClientRect();
    const content = editor.querySelector('.cm-content')?.getBoundingClientRect();
    const minTop = this.bar.getBoundingClientRect().bottom + 4;
    const maxBottom = root.bottom - 4;
    const clampX = (x: number): number => Math.max(root.left + 8, Math.min(x, root.right - w - 8));
    const GAP = 6;
    const spots: Array<{ x: number; y: number }> = [
      { x: clampX(first.left), y: first.top - GAP - h },
      { x: clampX(first.left), y: block.bottom + GAP },
    ];
    if (content && content.right + 12 + w <= root.right - 8) spots.push({ x: content.right + 12, y: first.top + (first.height - h) / 2 });
    spots.push({ x: clampX(first.left), y: last.bottom + GAP });

    const hits = (x: number, y: number, r: DOMRect): boolean =>
      r.width > 0 && r.height > 0 && r.left < x + w && r.right > x && r.top < y + h && r.bottom > y;
    // What is showing: the overlay's editors when there is one (the document under it is hidden).
    const shown = this.overlay?.root ?? this.view.scrollDOM;
    const otherChanges = Array.from(shown.querySelectorAll<HTMLElement>('[data-chg]'))
      .filter(el => el.dataset.chg !== String(index))
      .flatMap(el => Array.from(el.getClientRects()));
    const textRects = (y: number): DOMRect[] => {
      const out: DOMRect[] = [];
      for (const el of Array.from(shown.querySelectorAll<HTMLElement>('.cm-content > *'))) {
        const r = el.getBoundingClientRect();
        if (r.bottom <= y || r.top >= y + h) continue;
        if (el.classList.contains('cm-line')) {
          const range = document.createRange();
          range.selectNodeContents(el);
          out.push(...Array.from(range.getClientRects()));
        } else out.push(r);
      }
      return out;
    };
    const fits = (s: { y: number }): boolean => s.y >= minTop && s.y + h <= maxBottom;
    const clearOfChanges = (s: { x: number; y: number }): boolean => !otherChanges.some(r => hits(s.x, s.y, r));
    const clearOfText = (s: { x: number; y: number }): boolean => !textRects(s.y).some(r => hits(s.x, s.y, r));
    const spot = spots.find(s => fits(s) && clearOfChanges(s) && clearOfText(s))
      ?? spots.find(s => fits(s) && clearOfChanges(s))
      ?? spots.find(fits)
      ?? spots[0];
    this.hoverBar.style.left = `${Math.round((spot.x - root.left) / sx)}px`;
    this.hoverBar.style.top = `${Math.round((spot.y - root.top) / sy)}px`;
  }

  /**
   * Puts the older text back for these changes, in the editor, as the user's
   * own edit (saved, ⌘Z-undoable), with Undo in a toast.
   */
  revert(indices: number[]): void {
    const cmp = this.comparison;
    if (!cmp || this.to !== NOW_ID || !this.mapped) return;
    const specs: Array<{ from: number; to: number; insert: string }> = [];
    let restored = 0;
    for (const i of [...new Set(indices)].sort((x, y) => x - y)) {
      const c = cmp.changes[i];
      const m = this.mapped[i];
      if (!c || !m) continue;
      if (c.bTo === c.bFrom) restored++;
      specs.push({ from: m[0], to: m[1], insert: cmp.a.slice(c.aFrom, c.aTo) });
    }
    if (!specs.length) return;
    this.hideHover(0);
    const before = this.view.state.doc;
    const text = before.toString();
    // Comment markers inside the reverted text stay (the comment then sits on
    // the older words). The edit must come out exactly as planned: if another
    // filter (comment protection) would alter it, nothing is changed.
    const kept = keepComments(text, specs);
    const tr = kept && this.view.state.update({ changes: kept, userEvent: REVERT_EVENT, scrollIntoView: false });
    if (!kept || !tr || tr.newDoc.toString() !== applyReplacements(text, kept)) {
      getRail(this.view)?.toast('Could not revert: it would break a comment');
      return;
    }
    this.view.dispatch(tr);
    const label = specs.length > 1 ? `Reverted ${specs.length} changes` : restored ? 'Restored' : 'Reverted';
    const undo = { inverse: tr.changes.invert(before) };
    this.pendingUndo = undo;
    getRail(this.view)?.toast(label, {
      label: 'Undo',
      run: () => {
        if (this.pendingUndo !== undo) return;
        this.pendingUndo = null;
        this.view.dispatch({ changes: undo.inverse, userEvent: `${REVERT_EVENT}.undo`, scrollIntoView: false });
      },
    });
  }

  /* ---------- keys ---------- */

  private onStampKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || !e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey) return;
    // Option+Shift+S types Í on a Mac. Match the layout's letter, not that
    // character; code is the fallback for hosts without legacy keyCode.
    if (e.keyCode ? e.keyCode !== 83 : e.code !== 'KeyS') return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) getRail(this.view)?.run('stamp');
  };

  /** ↑/↓ step through changes when nothing has the keyboard; Escape leaves unless another text field has it. */
  onKey(e: KeyboardEvent): boolean {
    if (!this.on || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return false;
    const active = document.activeElement as HTMLElement | null;
    if (e.key === 'Escape') {
      const typing = !!active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
      if (typing && active !== this.view.contentDOM) return false;
      this.close();
      return true;
    }
    // Arrows step only when nothing has the keyboard: a history row, a tab or
    // a font tile keeps its own arrow keys.
    const idle = !active || active === document.body || active === document.documentElement;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && idle && !e.shiftKey) {
      this.step(e.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    return false;
  }

  destroy(): void {
    this.destroyed = true;
    // Pending frames and timers (scrollTo, revealChange) check this before dispatching.
    this.on = false;
    this.token++;
    this.unsubscribe();
    for (const t of [this.hoverTimer, this.recomputeTimer, this.dotTimer]) if (t) clearTimeout(t);
    this.resize?.disconnect();
    this.removeOverlay();
    this.view.dom.removeEventListener('mouseover', this.onOver);
    this.view.dom.removeEventListener('mouseout', this.onOut);
    this.view.dom.removeEventListener('click', this.onClick);
    this.view.dom.removeEventListener('keydown', this.onStampKey, true);
    this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
    this.view.dom.ownerDocument.defaultView?.removeEventListener('keydown', this.onWindowKey);
    for (const type of BLOCKED_EVENTS) this.view.dom.ownerDocument.removeEventListener(type, this.onEditingWidget, true);
    this.hoverBar.remove();
  }
}

/** Replaces a read-only pane's text (as an external update: read-only editors refuse anything else). */
function setText(view: EditorView, text: string): void {
  if (view.state.doc.toString() === text) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
  });
}

/** The compartment the controller fills while the view is on (bar, read-only, class). */
export const changesConf = conf;

const controllers = new WeakMap<EditorView, ChangesController>();

export function controllerPlugin(host: HistoryHost): ViewPlugin<ChangesController> {
  return ViewPlugin.define(view => {
    const c = new ChangesController(view, host);
    controllers.set(view, c);
    return c;
  });
}

/** The changes view of an editor, if it has one (tests, menu commands). */
export function changesController(view: EditorView): ChangesController | null {
  return controllers.get(view) ?? null;
}
