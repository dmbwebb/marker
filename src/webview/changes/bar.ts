/**
 * The changes bar across the top of the editor: "Since <base> ▾", a filter
 * by who made the changes, previous/next with a count, the layout switch,
 * the Source switch and Done.
 */
import { faceHTML, whoName, ICONS, esc } from './faces';
import type { WhoCount } from './model';

export type Layout = 'inline' | 'side' | 'editor';

export interface BarProps {
  /** "Since <b>…</b>", "No changes since …", "<b>A</b> to <b>B</b>", or a loading/error line (HTML). */
  label: string;
  panelOpen: boolean;
  counts: readonly WhoCount[];
  total: number;
  filter: string;
  /** Changes passing the filter, and which one is current (-1: none yet). */
  visible: number;
  current: number;
  layout: Layout;
  source: boolean;
  busy: boolean;
  /** Source only: how many of the changes are in comment markers or the comment block (hidden when rendered). */
  commentOnly: number;
}

export interface BarActions {
  toggleHistory(): void;
  setFilter(key: string): void;
  step(dir: 1 | -1): void;
  setLayout(layout: Layout): void;
  toggleSource(): void;
  done(): void;
}

const LAYOUTS: Array<[Layout, string]> = [['inline', 'Inline'], ['side', 'Side by side'], ['editor', 'In the editor']];

function button(cls: string, title: string, html: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = html;
  // Pressing a bar button leaves the caret where it was.
  b.addEventListener('mousedown', e => e.preventDefault());
  b.addEventListener('click', onClick);
  return b;
}

export function renderBar(root: HTMLElement, p: BarProps, act: BarActions): void {
  const parts: HTMLElement[] = [];
  // Why Source counts more than the rendered layouts.
  const note = p.commentOnly
    ? `${p.commentOnly} of them only in comment markers or the comment block, which the rendered layouts leave out`
    : '';
  const since = button('cm-md-chg-since', p.panelOpen ? 'Hide history' : 'Show history', `<span class="cm-md-chg-since-text">${p.label}</span>${ICONS.chev}`, act.toggleHistory);
  since.setAttribute('aria-expanded', String(p.panelOpen));
  parts.push(since);

  if (p.counts.length > 1) {
    parts.push(spacer());
    const seg = document.createElement('span');
    seg.className = 'cm-md-chg-filter';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Show changes by');
    const chip = (key: string, html: string, title: string): void => {
      const b = button(`cm-md-chg-chip${p.filter === key ? ' cm-md-chg-chip-on' : ''}`, title, html, () => act.setFilter(key));
      b.setAttribute('aria-pressed', String(p.filter === key));
      seg.append(b);
    };
    chip('all', `All <span class="cm-md-chg-n">${p.total}</span>`, `All changes (${p.total})${note ? `, ${note}` : ''}`);
    for (const c of p.counts) {
      const name = whoName(c.who);
      chip(c.key, `${faceHTML(c.who)}<span class="cm-md-chg-chip-name">${esc(name)}</span> <span class="cm-md-chg-n">${c.count}</span>`, `${name} (${c.count})`);
    }
    parts.push(seg);
  }
  parts.push(spacer());

  if (p.visible > 0) {
    const nav = document.createElement('span');
    nav.className = 'cm-md-chg-nav';
    const count = document.createElement('span');
    count.className = 'cm-md-chg-navn';
    count.setAttribute('aria-live', 'polite');
    count.textContent = p.current >= 0 ? `${p.current + 1} of ${p.visible}` : `${p.visible} change${p.visible === 1 ? '' : 's'}`;
    if (note && p.filter === 'all') count.title = `${p.visible} changes, ${note}`;
    nav.append(
      button('cm-md-chg-ib', 'Previous change (↑)', ICONS.up, () => act.step(-1)),
      count,
      button('cm-md-chg-ib', 'Next change (↓)', ICONS.down, () => act.step(1)),
    );
    parts.push(nav);
  } else if (p.busy) {
    const busy = document.createElement('span');
    busy.className = 'cm-md-chg-navn';
    busy.textContent = 'Comparing…';
    parts.push(busy);
  }

  const sep = document.createElement('i');
  sep.className = 'cm-md-chg-vsep';
  parts.push(sep);
  const toggles = document.createElement('span');
  toggles.className = 'cm-md-chg-toggles';
  toggles.setAttribute('role', 'group');
  toggles.setAttribute('aria-label', 'Layout');
  for (const [layout, title] of LAYOUTS) {
    const b = button(`cm-md-chg-ib${p.layout === layout ? ' cm-md-chg-ib-on' : ''}`, title, ICONS[layout], () => act.setLayout(layout));
    b.setAttribute('aria-pressed', String(p.layout === layout));
    toggles.append(b);
  }
  parts.push(toggles);
  if (p.layout !== 'editor') {
    const src = document.createElement('span');
    src.className = 'cm-md-chg-toggles';
    const b = button(`cm-md-chg-ib${p.source ? ' cm-md-chg-ib-on' : ''}`, 'Source', ICONS.source, act.toggleSource);
    b.setAttribute('aria-pressed', String(p.source));
    src.append(b);
    parts.push(src);
  }
  const done = button('cm-md-chg-done', 'Done (Esc)', 'Done', act.done);
  parts.push(done);
  root.replaceChildren(...parts);
}

function spacer(): HTMLElement {
  const s = document.createElement('span');
  s.className = 'cm-md-chg-grow';
  return s;
}
