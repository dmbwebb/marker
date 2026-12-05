/**
 * Drawing a comparison on one editor (a "pane"): the main editor when the
 * comparison ends now, or a read-only editor showing an older text, either
 * side of side by side, or the raw Markdown.
 *
 * Styles:
 * - inline: insertions green, deletions struck red in place, whole new lines
 *   tinted with a bar, removed lines drawn where they were, a face in the
 *   margin beside each changed block;
 * - editor: the document stays editable; insertions get a light tint,
 *   deletions a small red wedge, and a bar in the margin marks each block;
 * - left / right: the two halves of side by side (older text with its
 *   deletions, newer text with its insertions).
 */
import { StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type Range, type Text } from '@codemirror/state';
import {
  Decoration, EditorView, RectangleMarker, WidgetType, layer,
  type DecorationSet, type LayerMarker, type ViewUpdate,
} from '@codemirror/view';
import { whoKey, type Who } from './attribution';
import { faceHTML } from './faces';
import { blockHTML, deletedInlineHTML } from './lite';

export type PaneStyle = 'inline' | 'editor' | 'left' | 'right';

export interface PaneItem {
  /** The change's index in its comparison. */
  index: number;
  who: Who;
  /** Its range in this pane's text (empty for text that is only on the other side). */
  from: number;
  to: number;
  /** Its text on the other side: what was deleted, seen from the newer text. */
  other: string;
  /** Whole lines. */
  block: boolean;
}

export interface PaneSpec {
  style: PaneStyle;
  items: readonly PaneItem[];
  /** The change being stepped to (↑/↓), highlighted. */
  cur: number | null;
  /** A Source pane: deleted text keeps its comment markers, which Source shows. */
  raw?: boolean;
}

interface PaneState {
  spec: PaneSpec | null;
  deco: DecorationSet;
}

export const setPane = StateEffect.define<PaneSpec | null>();

/* ---------- widgets ---------- */

/** A widget standing for one change; carries data-chg/data-who for the hover bar. */
abstract class ChangeWidget extends WidgetType {
  constructor(readonly item: PaneItem, readonly cur: boolean, readonly raw = false) { super(); }
  eq(other: ChangeWidget): boolean {
    return other.constructor === this.constructor && other.item.index === this.item.index &&
      other.item.other === this.item.other && whoKey(other.item.who) === whoKey(this.item.who) && other.cur === this.cur &&
      other.raw === this.raw;
  }
  protected tag<T extends HTMLElement>(el: T, className: string): T {
    el.className = className + (this.cur ? ' cm-md-chg-cur' : '');
    el.dataset.chg = String(this.item.index);
    el.dataset.who = whoKey(this.item.who);
    return el;
  }
  ignoreEvent(): boolean { return true; }
}

/** Text removed inside a line, struck through where it was. */
class DeletedText extends ChangeWidget {
  toDOM(): HTMLElement {
    const el = this.tag(document.createElement('del'), 'cm-md-chg-del');
    el.innerHTML = deletedInlineHTML(this.item.other, this.raw);
    selectableDeletion(el);
    return el;
  }
}

/** Whole lines removed, rendered and struck through, with the face of who removed them. */
class DeletedBlock extends ChangeWidget {
  toDOM(): HTMLElement {
    const el = this.tag(document.createElement('div'), 'cm-md-chg-delblock');
    el.innerHTML = `<span class="cm-md-chg-gav cm-md-chg-gav-block">${faceHTML(this.item.who)}</span><div class="cm-md-chg-delblock-body">${blockHTML(this.item.other, this.raw)}</div>`;
    selectableDeletion(el);
    return el;
  }
  get estimatedHeight(): number {
    return Math.max(1, this.item.other.trim().split('\n').length) * 29;
  }
}

/** A deletion is not document text: give its native selection its own copy target. */
function selectableDeletion(el: HTMLElement): void {
  el.tabIndex = -1;
  el.addEventListener('mousedown', () => el.focus({ preventScroll: true }));
}

/** In the editor: a small red wedge where text was removed. */
class Wedge extends ChangeWidget {
  toDOM(): HTMLElement {
    const el = this.tag(document.createElement('span'), 'cm-md-chg-wedge');
    el.setAttribute('aria-label', 'Deleted text');
    return el;
  }
}

/** A line break inserted with nothing else visible: a small green ¶. */
class InsertedBreak extends ChangeWidget {
  toDOM(): HTMLElement {
    const el = this.tag(document.createElement('ins'), 'cm-md-chg-ins cm-md-chg-pilcrow');
    el.textContent = '¶';
    return el;
  }
}

/** A line break removed with nothing else visible: a small struck ¶. */
class DeletedBreak extends ChangeWidget {
  toDOM(): HTMLElement {
    const el = this.tag(document.createElement('del'), 'cm-md-chg-del cm-md-chg-pilcrow');
    el.textContent = '¶';
    return el;
  }
}

/* ---------- decorations ---------- */

const onlySpace = (s: string): boolean => !s.trim();
/** Only line breaks and spaces, at least one break: nothing to highlight but a ¶. */
const onlyBreaks = (s: string): boolean => onlySpace(s) && s.includes('\n');

/** Whether a block widget can sit before (-1) or after (1) `pos`. */
function blockSide(doc: Text, pos: number, other: string): -1 | 1 {
  const line = doc.lineAt(pos);
  if (pos === line.from && !other.startsWith('\n')) return -1;
  return pos === line.to ? 1 : -1;
}

function build(state: EditorState, spec: PaneSpec | null): DecorationSet {
  if (!spec) return Decoration.none;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  const { style } = spec;
  for (const item of spec.items) {
    const cur = spec.cur === item.index;
    const from = Math.max(0, Math.min(doc.length, item.from));
    const to = Math.max(from, Math.min(doc.length, item.to));
    const curCls = cur ? ' cm-md-chg-cur' : '';
    const markAttrs = { 'data-chg': String(item.index), 'data-who': whoKey(item.who) };
    const inserted = doc.sliceString(from, to);
    const hasIns = to > from;
    const hasDel = item.other.length > 0;

    if (style === 'left') {
      // The older text: what is gone from the newer one.
      if (hasIns && onlyBreaks(inserted)) {
        out.push(Decoration.widget({ widget: new DeletedBreak(item, cur), side: -1 }).range(from));
      } else if (hasIns) {
        out.push(Decoration.mark({ class: `cm-md-chg-gone${item.block ? ' cm-md-chg-blk' : ''}${curCls}`, attributes: markAttrs }).range(from, to));
      }
      continue;
    }

    if (hasIns) {
      if (onlyBreaks(inserted)) {
        if (style !== 'editor') out.push(Decoration.widget({ widget: new InsertedBreak(item, cur), side: 1 }).range(from));
      } else {
        const cls = style === 'editor'
          ? `cm-md-chg-soft ${hasDel ? 'cm-md-chg-soft-mod' : 'cm-md-chg-soft-add'}`
          : `cm-md-chg-ins${item.block ? ' cm-md-chg-blk' : ''}`;
        out.push(Decoration.mark({ class: cls + curCls, attributes: markAttrs }).range(from, to));
      }
    }
    if (!hasDel || style === 'right') continue;
    const raw = spec.raw === true;
    const widget = style === 'editor' ? new Wedge(item, cur)
      : item.block && !onlySpace(item.other) ? new DeletedBlock(item, cur, raw)
      : onlyBreaks(item.other) ? new DeletedBreak(item, cur)
      : new DeletedText(item, cur, raw);
    out.push(widget instanceof DeletedBlock
      ? Decoration.widget({ widget, block: true, side: blockSide(doc, from, item.other) }).range(from)
      : Decoration.widget({ widget, side: -1 }).range(from));
  }
  return Decoration.set(out, true);
}

function mapSpec(spec: PaneSpec, changes: ChangeDesc): PaneSpec {
  return {
    ...spec,
    items: spec.items.map(item => {
      const from = changes.mapPos(item.from, 1);
      const to = Math.max(from, changes.mapPos(item.to, -1));
      return { ...item, from, to };
    }),
  };
}

export const paneField = StateField.define<PaneState>({
  create: () => ({ spec: null, deco: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPane)) return { spec: effect.value, deco: build(tr.state, effect.value) };
    }
    if (tr.docChanged && value.spec) {
      return { spec: mapSpec(value.spec, tr.changes), deco: value.deco.map(tr.changes) };
    }
    return value;
  },
  provide: f => EditorView.decorations.from(f, v => v.deco),
});

export function paneSpec(state: EditorState): PaneSpec | null {
  return state.field(paneField, false)?.spec ?? null;
}

/* ---------- margin: block tints, faces, gutter bars ---------- */

interface Group {
  firstLine: number;
  lastLine: number;
  whos: Who[];
  index: number;
  kinds: Set<'add' | 'mod' | 'rem'>;
  /** A removed block drawn as a widget: its face is inside the widget. */
  widgetOnly: boolean;
}

function visibleLines(doc: Text, from: number, to: number): [number, number] {
  let first = doc.lineAt(from);
  let last = doc.lineAt(Math.max(from, to > from && doc.lineAt(to).from === to ? to - 1 : to));
  while (first.number < last.number && !first.text.trim()) first = doc.line(first.number + 1);
  while (last.number > first.number && !last.text.trim()) last = doc.line(last.number - 1);
  return [first.number, last.number];
}

function groups(state: EditorState, spec: PaneSpec): Group[] {
  const doc = state.doc;
  const byLine = new Map<number, Group>();
  for (const item of spec.items) {
    const from = Math.min(item.from, doc.length);
    const to = Math.min(item.to, doc.length);
    const hasIns = to > from && !!doc.sliceString(from, to).trim();
    const hasDel = !!item.other.trim();
    if (!hasIns && !hasDel && to === from && !item.other) continue;
    const [firstLine, lastLine] = hasIns ? visibleLines(doc, from, to) : [doc.lineAt(from).number, doc.lineAt(from).number];
    const widgetOnly = !hasIns && item.block && hasDel && spec.style === 'inline';
    const key = widgetOnly ? -from - 1 : firstLine;
    let g = byLine.get(key);
    if (!g) {
      g = { firstLine, lastLine, whos: [], index: item.index, kinds: new Set(), widgetOnly };
      byLine.set(key, g);
    }
    g.lastLine = Math.max(g.lastLine, lastLine);
    if (!g.whos.some(w => whoKey(w) === whoKey(item.who))) g.whos.push(item.who);
    g.kinds.add(hasIns && hasDel ? 'mod' : hasIns ? 'add' : 'rem');
  }
  return [...byLine.values()];
}

class HtmlMarker implements LayerMarker {
  constructor(readonly className: string, readonly left: number, readonly top: number,
    readonly height: number | null, readonly html: string, readonly data: Record<string, string>) {}
  eq(other: LayerMarker): boolean {
    return other instanceof HtmlMarker && other.className === this.className && other.left === this.left &&
      other.top === this.top && other.height === this.height && other.html === this.html &&
      JSON.stringify(other.data) === JSON.stringify(this.data);
  }
  draw(): HTMLElement {
    const el = document.createElement('div');
    this.apply(el);
    return el;
  }
  update(dom: HTMLElement): boolean {
    this.apply(dom);
    return true;
  }
  private apply(el: HTMLElement): void {
    el.className = this.className;
    el.style.left = `${this.left}px`;
    el.style.top = `${this.top}px`;
    if (this.height != null) el.style.height = `${this.height}px`;
    el.innerHTML = this.html;
    for (const k of Object.keys(el.dataset)) delete el.dataset[k];
    Object.assign(el.dataset, this.data);
  }
}

/** Room left of the text for tints, as Marker's change marks use. */
const TINT_OUTSET = 8;
const LINE_PAD = 6;

function marginMarkers(view: EditorView): LayerMarker[] {
  const spec = paneSpec(view.state);
  if (!spec || !spec.items.length) return [];
  const doc = view.state.doc;
  const scroller = view.scrollDOM.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const style = getComputedStyle(view.contentDOM);
  const baseLeft = scroller.left - view.scrollDOM.scrollLeft * view.scaleX;
  const baseTop = scroller.top - view.scrollDOM.scrollTop * view.scaleY;
  const padLeft = (parseFloat(style.paddingLeft) || 0) * view.scaleX;
  const padRight = (parseFloat(style.paddingRight) || 0) * view.scaleX;
  const textLeft = content.left - baseLeft + padLeft;
  const width = Math.max(0, content.width - padLeft - padRight + TINT_OUTSET);
  const docTop = view.documentTop - baseTop;
  const { from: vFrom, to: vTo } = view.viewport;
  const out: LayerMarker[] = [];

  // Tints behind whole new (or, on the left, removed) lines.
  for (const item of spec.items) {
    if (!item.block || item.to <= item.from || item.to < vFrom || item.from > vTo) continue;
    if (spec.style === 'editor') continue;
    const [first, last] = visibleLines(doc, item.from, item.to);
    const top = view.lineBlockAt(doc.line(first).from).top;
    const bottom = view.lineBlockAt(doc.line(last).from).bottom;
    const cls = `cm-md-chg-tint ${spec.style === 'left' ? 'cm-md-chg-tint-del' : 'cm-md-chg-tint-ins'}${spec.cur === item.index ? ' cm-md-chg-cur' : ''}`;
    out.push(new RectangleMarker(cls, textLeft - TINT_OUTSET, docTop + top * view.scaleY, width, (bottom - top) * view.scaleY));
  }

  if (spec.style !== 'inline' && spec.style !== 'editor') return out;
  for (const g of groups(view.state, spec)) {
    if (g.widgetOnly) continue;
    const line = doc.line(g.firstLine);
    if (line.to < vFrom || line.from > vTo) continue;
    const block = view.lineBlockAt(line.from);
    if (spec.style === 'inline') {
      let center = docTop + (block.top + Math.min(block.height, view.defaultLineHeight) / 2) * view.scaleY;
      let coords: { top: number; bottom: number } | null = null;
      try {
        coords = view.coordsAtPos(line.from, 1);
      } catch {
        // No layout (tests): the line block's middle will do.
      }
      if (coords && coords.bottom > coords.top) center = (coords.top + coords.bottom) / 2 - baseTop;
      const n = g.whos.length;
      // Stacked faces overlap by 3px (17px apart), the last one nearest the text.
      out.push(new HtmlMarker('cm-md-chg-gav', textLeft + LINE_PAD - 36 - (n - 1) * 17, center - 10, null,
        g.whos.map(w => faceHTML(w)).join(''), { chg: String(g.index), who: whoKey(g.whos[0]) }));
    } else {
      const last = view.lineBlockAt(doc.line(g.lastLine).from);
      const kind = g.kinds.size === 1 ? [...g.kinds][0] : 'mod';
      const top = docTop + block.top * view.scaleY;
      const height = (last.bottom - block.top) * view.scaleY;
      const data = { chg: String(g.index), who: whoKey(g.whos[0]) };
      if (kind === 'rem') {
        const mid = top + Math.min(block.height, view.defaultLineHeight) / 2 * view.scaleY;
        out.push(new HtmlMarker('cm-md-chg-gbar cm-md-chg-gbar-rem', textLeft + LINE_PAD - 20, mid - 5, null, '', data));
      } else {
        out.push(new HtmlMarker(`cm-md-chg-gbar cm-md-chg-gbar-${kind}`, textLeft + LINE_PAD - 18, top + 4, Math.max(12, height - 8), '', data));
      }
    }
  }
  return out;
}

const tintLayer = layer({
  above: false,
  class: 'cm-md-chg-layer-below',
  update: (update: ViewUpdate) => paneChanged(update),
  markers: view => marginMarkers(view).filter(m => m instanceof RectangleMarker),
});

const marginLayer = layer({
  above: true,
  class: 'cm-md-chg-layer',
  update: (update: ViewUpdate) => paneChanged(update),
  markers: view => marginMarkers(view).filter(m => !(m instanceof RectangleMarker)),
});

function paneChanged(update: ViewUpdate): boolean {
  return update.docChanged || update.viewportChanged ||
    update.startState.field(paneField, false) !== update.state.field(paneField, false);
}

/** What a pane needs: the decorations, the tints and the margin. */
export const paneExtension: Extension = [paneField, tintLayer, marginLayer];
