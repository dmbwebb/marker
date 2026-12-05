/**
 * The Changes panel: the file's history as a timeline, newest first. A click
 * compares from that version to now; ⌘-click sets the other end.
 */
import type { HistoryStatus, Version } from '../history-host';
import { faceHTML, shortWhen, whenLabel, whoName, ICONS, esc } from './faces';
import { versionWho, NOW_ID, SESSION_OPEN_ID } from './model';

export interface HistoryProps {
  versions: readonly Version[];
  status: HistoryStatus | null;
  /** The ends of the comparison (NOW_ID for now). */
  from: string | null;
  to: string;
  /** "n unstamped changes" and the like. */
  nowMeta: string;
  /** When the host has no history at all: the text this editor opened with. */
  sessionOpen: number | null;
  now?: number;
}

interface Row {
  id: string;
  kind: 'now' | 'commit' | 'stamp' | 'checkpoint';
  title: string;
  meta: string;
}

/** The title a version goes by in the panel (stamps all read "Stamp"). */
export function versionTitle(v: Version | undefined): string {
  if (!v) return 'Opened';
  if (v.kind === 'stamp') return 'Stamp';
  return v.title || (v.kind === 'checkpoint' ? 'Checkpoint' : 'Commit');
}

/** "Stamp, 11:58"-style names for the bar, where a bare "Stamp" would be ambiguous. */
export function versionLabel(v: Version | undefined, now = Date.now()): string {
  if (!v) return 'Opened';
  if (v.kind === 'commit') return v.title;
  return `${versionTitle(v)}, ${shortWhen(v.time, now)}`;
}

function rows(p: HistoryProps): Row[] {
  const now = p.now ?? Date.now();
  const out: Row[] = [{ id: NOW_ID, kind: 'now', title: 'Now', meta: esc(p.nowMeta) }];
  for (const v of p.versions) {
    const when = esc(whenLabel(v.time, now));
    if (v.kind === 'checkpoint') {
      const face = v.preId ? faceHTML({ author: 'outside' }, 'cm-md-chg-face-s') : '';
      out.push({ id: v.id, kind: 'checkpoint', title: v.title || 'Checkpoint', meta: `${face}Checkpoint · ${when}` });
    } else {
      const who = versionWho(v);
      const sha = v.sha ? ` · <code>${esc(v.sha)}</code>` : '';
      out.push({ id: v.id, kind: v.kind, title: versionTitle(v), meta: `${faceHTML(who, 'cm-md-chg-face-s')}${esc(whoName(who))} · ${when}${sha}` });
    }
  }
  if (p.sessionOpen != null && !p.versions.length) {
    out.push({ id: SESSION_OPEN_ID, kind: 'checkpoint', title: 'Opened', meta: `This session · ${esc(whenLabel(p.sessionOpen, now))}` });
  }
  return out;
}

const NODES: Record<Row['kind'], string> = {
  now: '<i class="cm-md-chg-n-now"></i>',
  commit: '<i class="cm-md-chg-n-commit"></i>',
  stamp: `<span class="cm-md-chg-n-stamp">${ICONS.stamp}</span>`,
  checkpoint: '<i class="cm-md-chg-n-cp"></i>',
};

/** The row last chosen with Enter or Space, per panel body. */
const keyboardPicks = new WeakMap<HTMLElement, string>();

function keyboardFocus(el: HTMLElement): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return false;
  }
}

/** Draws the timeline into `body`. `pick(id, otherEnd)` hears clicks (⌘-click: otherEnd). */
export function renderHistory(body: HTMLElement, p: HistoryProps, pick: (id: string, otherEnd: boolean) => void): void {
  const list = rows(p);
  const index = (id: string | null): number => (id == null ? -1 : list.findIndex(r => r.id === id));
  // The list is newest first: the newer end has the smaller index.
  const fromAt = index(p.from);
  const toAt = index(p.to);
  const hi = Math.min(fromAt, toAt);
  const lo = Math.max(fromAt, toAt);
  const inRange = (i: number): boolean => fromAt >= 0 && toAt >= 0 && i >= hi && i <= lo;
  const tl = document.createElement('div');
  tl.className = 'cm-md-chg-tl';
  tl.setAttribute('role', 'list');
  list.forEach((r, i) => {
    const el = document.createElement('div');
    const cls = ['cm-md-chg-tr', `cm-md-chg-tr-${r.kind}`];
    if (i === fromAt) cls.push('cm-md-chg-tr-from');
    if (i === toAt && r.id !== NOW_ID) cls.push('cm-md-chg-tr-to');
    if (i === toAt && r.id === NOW_ID) cls.push('cm-md-chg-tr-to-now');
    if (i > 0 && inRange(i) && inRange(i - 1)) cls.push('cm-md-chg-tr-up');
    if (i < list.length - 1 && inRange(i) && inRange(i + 1)) cls.push('cm-md-chg-tr-down');
    el.className = cls.join(' ');
    el.setAttribute('role', 'listitem');
    el.tabIndex = 0;
    el.dataset.version = r.id;
    const tag = i === fromAt ? '<span class="cm-md-chg-tag">From</span>'
      : i === toAt && r.id !== NOW_ID ? '<span class="cm-md-chg-tag">To</span>' : '';
    el.innerHTML = `<span class="cm-md-chg-node">${NODES[r.kind]}</span><span class="cm-md-chg-tx"><span class="cm-md-chg-tt">${esc(r.title)}</span><span class="cm-md-chg-mt">${r.meta}</span></span>${tag}`;
    el.title = r.id === NOW_ID ? 'Compare to now' : 'Compare from here to now (⌘-click: to here)';
    el.addEventListener('click', e => {
      keyboardPicks.delete(body);
      pick(r.id, e.metaKey || e.ctrlKey);
    });
    el.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      keyboardPicks.set(body, r.id);
      pick(r.id, e.metaKey || e.ctrlKey);
    });
    tl.append(el);
  });
  const parts: HTMLElement[] = [tl];
  if (p.status?.git === 'none') {
    const note = document.createElement('div');
    note.className = 'cm-md-chg-note';
    // Say the host's own reason when git is unreachable for another cause (an old app, no git).
    const reason = p.status.reason?.trim();
    note.textContent = reason && !/not in a git repository/i.test(reason)
      ? reason
      : 'Not in a git repository, so stamps and commits are off. Marker still keeps checkpoints while the file is open.';
    parts.push(note);
  }
  // A row that has the keyboard (chosen with Enter) keeps it across the redraw.
  // One merely clicked does not (WebKit focuses clicked rows, but not :focus-visible),
  // so ↑/↓ still step through the changes after a click.
  const focused = body.ownerDocument.activeElement;
  const keep = focused instanceof HTMLElement && body.contains(focused) &&
    (keyboardFocus(focused) || focused.dataset.version === keyboardPicks.get(body)) ? focused.dataset.version : undefined;
  body.replaceChildren(...parts);
  if (keep !== undefined) ([...tl.children] as HTMLElement[]).find(el => el.dataset.version === keep)?.focus();
}
