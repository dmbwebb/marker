/**
 * In-flow contents navigation, scoped to its editor. Wide editors reserve a
 * sidebar column; compact editors put the outline above the document. Toggling
 * is explicit, never triggered by a pointer crossing the text margin.
 *
 * With the side rail (`contentsInRail`), the same outline is the rail's
 * Contents panel instead: no toggle is drawn and it never opens by itself.
 */
import { EditorState, Facet, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import type { Tree } from '@lezer/common';
import { getRail, railItems, railPanels, type RailItem, type RailPanel } from './rail-api';

interface Heading {
  pos: number;
  level: 1 | 2;
  text: string;
}

const HEADING_LEVELS: Record<string, 1 | 2> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
};

const SCROLL_ANCHOR_OFFSET = 100;
const MIN_HEADINGS_TO_SHOW = 2;

/** How many H1/H2 headings a document needs before it shows contents. */
export const tocMinHeadings = Facet.define<number, number>({
  combine: values => values[0] ?? MIN_HEADINGS_TO_SHOW,
});
/** The outline lives in the side rail's Contents panel. */
const tocInRail = Facet.define<boolean, boolean>({
  combine: values => values.some(Boolean),
});
const DEFAULT_OPEN_WIDTH = 1100;
const COMPACT_WIDTH = 760;
let nextPanelId = 0;

// Syntax inside a heading that the reader never sees: the `#` marks (opening
// and closing), inline marks, and link destinations, titles and labels.
const HIDDEN_HEADING_SYNTAX = new Set([
  'HeaderMark', 'EmphasisMark', 'CodeMark', 'StrikethroughMark', 'HighlightMark',
  'LinkMark', 'LinkTitle', 'LinkLabel',
]);

/** The heading's text as rendered, from the node's own range (not its line, which may carry `>` or `- `). */
function headingText(state: EditorState, tree: Tree, from: number, to: number): string {
  const hidden: Array<{ from: number; to: number }> = [];
  tree.iterate({
    from, to,
    enter(node) {
      if (node.from < from || node.to > to) return;
      const parent = node.node.parent?.name;
      if (HIDDEN_HEADING_SYNTAX.has(node.name) || (node.name === 'URL' && (parent === 'Link' || parent === 'Image'))) {
        hidden.push({ from: node.from, to: node.to });
        return false;
      }
      // `\#` reads as `#`.
      if (node.name === 'Escape') hidden.push({ from: node.from, to: node.from + 1 });
    },
  });
  let text = '';
  let pos = from;
  for (const range of hidden.sort((a, b) => a.from - b.from)) {
    if (range.from > pos) text += state.sliceDoc(pos, range.from);
    pos = Math.max(pos, range.to);
  }
  text += state.sliceDoc(pos, to);
  // Comment markers (`<!--c1-->`) are hidden in the heading too.
  return text.replace(/<!--\/?c\d+-->/g, '').replace(/\s+/g, ' ').trim();
}

export function extractHeadings(state: EditorState): Heading[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const headings: Heading[] = [];
  tree.iterate({
    enter(node) {
      const level = HEADING_LEVELS[node.name];
      if (level === undefined) return;
      const text = headingText(state, tree, node.from, node.to);
      if (!text) return false;
      headings.push({ pos: node.from, level, text });
      return false;
    },
  });
  return headings;
}

class TocController {
  private host: HTMLDivElement;
  private toggle: HTMLButtonElement;
  private panel: HTMLElement;
  private headings: Heading[] = [];
  private activeIndex = -1;
  private openPreference: boolean | null = null;
  private expanded = false;
  private compact = false;
  private resizeObserver?: ResizeObserver;
  private scrollHandler: () => void;
  private resizeHandler: () => void;
  /** Shown as the rail's Contents panel rather than in its own column. */
  readonly inRail: boolean;

  constructor(private view: EditorView) {
    this.inRail = view.state.facet(tocInRail);
    this.host = document.createElement('div');
    this.host.className = 'cm-md-toc-host';

    this.panel = document.createElement('nav');
    this.panel.className = 'cm-md-toc-panel';
    this.panel.id = `cm-md-toc-${++nextPanelId}`;
    this.panel.setAttribute('aria-label', 'Table of contents');

    this.toggle = document.createElement('button');
    this.toggle.type = 'button';
    this.toggle.className = 'cm-md-toc-toggle';
    this.toggle.setAttribute('aria-controls', this.panel.id);
    this.toggle.innerHTML = '<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M7.5 4v12M11 7h3M11 10h3M11 13h3"/></svg><span>Contents</span><svg class="cm-md-toc-chevron" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m6 4 4 4-4 4"/></svg>';
    this.toggle.addEventListener('click', () => this.setOpen(!this.expanded));
    if (this.inRail) {
      this.panel.addEventListener('keydown', event => this.onKeyDown(event));
    } else {
      this.host.addEventListener('keydown', event => this.onKeyDown(event));
      this.host.append(this.toggle, this.panel);
      view.dom.prepend(this.host);
    }

    this.scrollHandler = this.updateActive.bind(this);
    this.resizeHandler = this.updateLayout.bind(this);
    view.scrollDOM.addEventListener('scroll', this.scrollHandler, { passive: true });
    window.addEventListener('resize', this.resizeHandler);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.resizeHandler);
      this.resizeObserver.observe(view.dom);
    }

    this.rebuild();
  }

  destroy(): void {
    this.view.scrollDOM.removeEventListener('scroll', this.scrollHandler);
    window.removeEventListener('resize', this.resizeHandler);
    this.resizeObserver?.disconnect();
    this.host.remove();
    this.panel.remove();
  }

  get headingCount(): number {
    return this.headings.length;
  }

  rebuild(): void {
    this.headings = extractHeadings(this.view.state);
    this.renderPanel();
    this.host.hidden = this.headings.length < this.view.state.facet(tocMinHeadings);
    this.updateLayout();
    this.activeIndex = -1;
    this.updateActive();
  }

  /** Shows the outline in the rail's panel body; returns the cleanup that takes it out. */
  mountInRail(body: HTMLElement): () => void {
    body.append(this.panel);
    this.expanded = true;
    this.panel.hidden = false;
    this.activeIndex = -1;
    this.updateActive();
    return () => {
      this.expanded = false;
      this.panel.remove();
    };
  }

  updateActive(): void {
    if (this.headings.length === 0) return;
    const anchor = this.view.scrollDOM.scrollTop + SCROLL_ANCHOR_OFFSET;
    let active = 0;
    for (let i = 0; i < this.headings.length; i++) {
      const top = this.lineTop(this.headings[i].pos);
      if (top === null) continue;
      if (top <= anchor) {
        active = i;
      } else {
        break;
      }
    }
    if (active === this.activeIndex) return;
    this.activeIndex = active;

    const items = this.panel.querySelectorAll<HTMLElement>('.cm-md-toc-item');
    items.forEach((el, i) => {
      el.classList.toggle('cm-md-toc-active', i === active);
      if (i === active) el.setAttribute('aria-current', 'location');
      else el.removeAttribute('aria-current');
    });
    // Follow the reading position, but don't fight someone browsing the
    // outline with the pointer or keyboard. Scroll only this list, not a parent.
    if (this.expanded && !this.panel.matches(':hover') && !this.panel.contains(document.activeElement)) {
      const item = items[active].getBoundingClientRect();
      const panel = this.panel.getBoundingClientRect();
      if (item.top < panel.top) this.panel.scrollTop -= panel.top - item.top;
      else if (item.bottom > panel.bottom) this.panel.scrollTop += item.bottom - panel.bottom;
    }
  }

  private renderPanel(): void {
    // Rebuilding drops the focused entry; keep keyboard browsing where it was.
    const focused = Array.from(this.panel.querySelectorAll('.cm-md-toc-item')).indexOf(document.activeElement as Element);
    this.panel.replaceChildren();
    this.headings.forEach((heading, i) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `cm-md-toc-item cm-md-toc-item-h${heading.level}`;
      item.textContent = heading.text;
      item.title = heading.text;
      item.addEventListener('click', (event) => {
        event.preventDefault();
        this.jumpTo(i);
      });
      this.panel.appendChild(item);
    });
    if (this.inRail && this.headings.length === 0) {
      this.panel.appendChild(Object.assign(document.createElement('p'), { className: 'cm-md-rail-empty', textContent: 'No headings' }));
    }
    if (focused >= 0) {
      const items = this.panel.querySelectorAll<HTMLElement>('.cm-md-toc-item');
      (items[Math.min(focused, items.length - 1)] ?? this.panel).focus({ preventScroll: true });
    }
  }

  private lineTop(pos: number): number | null {
    try {
      return this.view.lineBlockAt(pos).top;
    } catch {
      return null;
    }
  }

  private jumpTo(index: number): void {
    const heading = this.headings[index];
    if (!heading) return;
    // CodeMirror handles virtualized headings and remeasures after compact
    // navigation closes. Keep the editing selection (and document) unchanged.
    if (this.inRail) {
      // A rail panel lying over the document closes once a section is chosen.
      if (this.panel.closest('.cm-md-rail-panel-overlay')) getRail(this.view)?.closePanel();
    } else if (this.compact) {
      this.setOpen(false);
    }
    this.view.dispatch({ effects: EditorView.scrollIntoView(heading.pos, { y: 'start', yMargin: 32 }) });
  }

  private setOpen(open: boolean): void {
    this.openPreference = open;
    this.updateLayout();
  }

  private updateLayout(): void {
    const width = this.view.dom.clientWidth || window.innerWidth;
    this.compact = width < COMPACT_WIDTH;
    // The rail opens and closes its panel; only compactness matters here.
    if (this.inRail) return;
    this.expanded = !this.host.hidden && (this.openPreference ?? width >= DEFAULT_OPEN_WIDTH);
    if (!this.expanded && this.panel.contains(document.activeElement)) this.toggle.focus();
    this.panel.hidden = !this.expanded;
    this.toggle.setAttribute('aria-expanded', String(this.expanded));
    this.toggle.setAttribute('aria-label', `${this.expanded ? 'Hide' : 'Show'} table of contents`);
    this.toggle.title = this.expanded ? 'Hide contents' : 'Show contents';
    // CodeMirror owns (and rewrites) its root class attribute. Keep layout
    // state on our own host; CSS :has() reserves space on the editor root.
    this.host.classList.toggle('cm-md-toc-open', this.expanded);
    this.host.classList.toggle('cm-md-toc-compact', this.compact);
  }

  private onKeyDown(event: KeyboardEvent): void {
    // In the rail, Escape reaches the panel, which closes itself.
    if (event.key === 'Escape' && this.expanded && !this.inRail) {
      event.preventDefault();
      event.stopPropagation();
      this.setOpen(false);
      return;
    }
    const items = Array.from(this.panel.querySelectorAll<HTMLButtonElement>('button'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = Math.min(index + 1, items.length - 1); break;
      case 'ArrowUp': next = Math.max(index - 1, 0); break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    items[next].focus();
  }
}

export const tableOfContents = ViewPlugin.fromClass(
  class {
    controller: TocController;

    constructor(view: EditorView) {
      this.controller = new TocController(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged) {
        this.controller.rebuild();
      } else if (update.viewportChanged || update.geometryChanged) {
        this.controller.updateActive();
      }
    }

    destroy(): void {
      this.controller.destroy();
    }
  }
);

const CONTENTS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="6.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="9.2" cy="17.5" r="1.1" fill="currentColor" stroke="none"/><path d="M9 6.5h10.5M9 12h10.5M13.2 17.5h6.3"/></svg>';

const contentsRailItem: RailItem = {
  id: 'contents',
  label: 'Contents',
  icon: CONTENTS_ICON,
  group: 'nav',
  order: 1,
  active: view => getRail(view)?.panelOpen() === 'contents',
  disabled(view) {
    const count = view.plugin(tableOfContents)?.controller.headingCount ?? 0;
    // An open outline stays usable while headings are being edited away.
    if (count >= view.state.facet(tocMinHeadings) || getRail(view)?.panelOpen() === 'contents') return null;
    return count === 0 ? 'No headings' : count === 1 ? 'Only one heading' : `Only ${count} headings`;
  },
  run: view => getRail(view)?.togglePanel('contents'),
};

const contentsRailPanel: RailPanel = {
  id: 'contents',
  title: 'Contents',
  render: (view, body) => view.plugin(tableOfContents)?.controller.mountInRail(body),
};

/** Moves the outline into the side rail: its button and its panel. */
export const contentsInRail: Extension = [
  tocInRail.of(true),
  railItems.of(contentsRailItem),
  railPanels.of(contentsRailPanel),
];
