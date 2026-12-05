/**
 * Comparisons: which states lie between the two ends, loading their texts,
 * the attributed word diff, and what each layout shows. No DOM here.
 */
import type { HistoryHost, Version } from '../history-host';
import { hiddenRanges, parseComments } from '../comments/format';
import { attributedDiff, whoKey, type AttributedChange, type ChainState, type Who } from './attribution';

/** The editor's own text, as the newest end of a comparison. */
export const NOW_ID = 'now';
/** The text this editor opened with, when the host has no history at all. */
export const SESSION_OPEN_ID = 'session:open';

/** What this editor saw itself: the text it opened with, and every outside write since. */
export interface SessionLog {
  openText: string;
  openTime: number;
  writes: Array<{ time: number; pre: string; post: string }>;
}

/** A state of the chain before its text is known. */
export interface ChainSpec {
  id: string;
  kind: 'git' | 'held';
  time: number;
  who?: Who;
  outside?: boolean;
  /** For an outside write: the id of its pre-state. */
  preId?: string;
  /** Known already (this editor's states); else host.text(id). */
  text?: string;
  /** One of this editor's own outside writes (dropped when the host kept the same one). */
  session?: boolean;
}

export function versionWho(v: Version): Who {
  return v.author === 'other' ? { author: 'other', name: v.authorName } : { author: v.author };
}

const isGit = (v: Version): boolean => v.kind === 'commit' || v.kind === 'stamp';

/** Every known state, oldest first. */
function allStates(versions: readonly Version[], session: SessionLog | null, nowText: string): ChainSpec[] {
  const out: Array<ChainSpec & { order: number }> = [];
  let order = 0;
  // host.list() is newest first; ties keep the host's order.
  for (const v of [...versions].reverse()) {
    if (isGit(v)) out.push({ id: v.id, kind: 'git', time: v.time, who: versionWho(v), order: order++ });
    else if (v.preId) {
      out.push({ id: v.preId, kind: 'held', time: v.time, order: order++ });
      out.push({ id: v.id, kind: 'held', time: v.time, outside: true, preId: v.preId, order: order++ });
    } else out.push({ id: v.id, kind: 'held', time: v.time, order: order++ });
  }
  if (session) {
    out.push({ id: SESSION_OPEN_ID, kind: 'held', time: session.openTime, text: session.openText, order: order++ });
    session.writes.forEach((w, i) => {
      const preId = `session:w${i}:pre`;
      out.push({ id: preId, kind: 'held', time: w.time, text: w.pre, session: true, order: order++ });
      out.push({ id: `session:w${i}`, kind: 'held', time: w.time, text: w.post, outside: true, preId, session: true, order: order++ });
    });
  }
  out.sort((x, y) => x.time - y.time || x.order - y.order);
  out.push({ id: NOW_ID, kind: 'held', time: Infinity, text: nowText, order: order++ });
  return out.map(({ order: _order, ...spec }) => spec);
}

/**
 * The states from `fromId` to `toId` (a version id, SESSION_OPEN_ID or
 * NOW_ID), oldest first, or null when either end is unknown. Runs of commits
 * by one author keep only their last commit (same attribution, fewer texts).
 */
export function chainSpecs(
  versions: readonly Version[], fromId: string, toId: string,
  session: SessionLog | null, nowText: string,
): ChainSpec[] | null {
  const all = allStates(versions, session, nowText);
  let from = all.findIndex(s => s.id === fromId);
  let to = all.findIndex(s => s.id === toId);
  if (from < 0 || to < 0) return null;
  if (from > to) [from, to] = [to, from];
  // Starting at an outside write starts after it: its pre-state sorts before it.
  const kept = all.slice(from, to + 1);
  const pruned: ChainSpec[] = [];
  for (let i = 0; i < kept.length; i++) {
    const s = kept[i];
    const next = kept[i + 1];
    const middle = i > 0 && i < kept.length - 1;
    if (middle && s.kind === 'git' && next?.kind === 'git' && whoKey(s.who!) === whoKey(next.who!)) continue;
    pruned.push(s);
  }
  return pruned;
}

/** Version texts kept between comparisons (most recently used last). */
export const TEXT_CACHE_SIZE = 12;

export type TextCache = Map<string, Promise<string | null>>;

/** A version's text, from the cache or the host (line breaks normalised); failures are not cached. */
export function readText(id: string, host: HistoryHost, cache: TextCache): Promise<string | null> {
  let pending = cache.get(id);
  if (pending) {
    cache.delete(id);
    cache.set(id, pending);
    return pending;
  }
  pending = host.text(id).then(t => (t == null ? null : t.replace(/\r\n?/g, '\n')), () => null);
  cache.set(id, pending);
  pending.then(t => { if (t == null && cache.get(id) === pending) cache.delete(id); });
  while (cache.size > TEXT_CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  return pending;
}

/** Loads the chain's texts (cached by id; NOW and session texts are given). Null if any is missing. */
export async function loadChain(specs: readonly ChainSpec[], host: HistoryHost, cache: TextCache): Promise<ChainState[] | null> {
  const texts = await Promise.all(specs.map(s => s.text ?? readText(s.id, host, cache)));
  const chain: ChainState[] = [];
  for (let i = 0; i < specs.length; i++) {
    const text = texts[i];
    const s = specs[i];
    if (text == null) {
      // Ends must be readable; a missing middle state just merges two steps.
      if (i === 0 || i === specs.length - 1) return null;
      continue;
    }
    chain.push({ id: s.id, text, kind: s.kind, who: s.who, outside: s.outside, preId: s.preId, session: s.session, time: s.time });
  }
  return dedupeSession(chain);
}

/**
 * Drops this editor's own record of an outside write when the host kept the
 * same write as a checkpoint (same text before and after). An outside state
 * left without its pre-state just before it counts as a held state.
 */
export function dedupeSession(items: ChainState[]): ChainState[] {
  const hostPairs = new Set<string>();
  for (let i = 1; i < items.length; i++) {
    const s = items[i];
    if (s.outside && !s.session && items[i - 1].id === s.preId) hostPairs.add(`${items[i - 1].text}\u0000${s.text}`);
  }
  const drop = new Set<number>();
  for (let i = 1; i < items.length; i++) {
    const s = items[i];
    if (!s.outside || !s.session || items[i - 1].id !== s.preId) continue;
    if (hostPairs.has(`${items[i - 1].text}\u0000${s.text}`)) {
      drop.add(i - 1);
      drop.add(i);
    }
  }
  const kept = items.filter((_, i) => !drop.has(i));
  // An outside state must follow its own pre-state, or it is just a held state.
  return kept.map((s, i) => (s.outside && kept[i - 1]?.id !== s.preId ? { ...s, outside: false } : s));
}

/* ---------- the comparison ---------- */

export interface ViewChange extends AttributedChange {
  /** Index in the comparison (document order). */
  index: number;
  /** Only Marker's hidden comment markers or comment block changed: shown in Source only. */
  hidden: boolean;
}

export interface Comparison {
  a: string;
  b: string;
  changes: ViewChange[];
  coarse: boolean;
}

type Range = [number, number];

function hiddenExtents(text: string): Range[] {
  if (text.indexOf('<!--') < 0) return [];
  return hiddenRanges(parseComments(text)).map(r => [r.from, r.lines ? Math.min(text.length, r.to + 1) : r.to] as Range);
}

/** Whether [from, to) is all hidden text: covered by hidden ranges, side by side (an empty anchor's two markers). */
function inside(ranges: readonly Range[], from: number, to: number): boolean {
  let pos = from;
  for (let grew = true; pos < to && grew;) {
    grew = false;
    for (const [f, t] of ranges) {
      if (f <= pos && t > pos) {
        pos = t;
        grew = true;
      }
    }
  }
  return pos >= to;
}

/** The attributed changes from the chain's first text to its last. */
export function compareChain(chain: readonly ChainState[]): Comparison {
  const a = chain[0].text;
  const b = chain[chain.length - 1].text;
  const diff = attributedDiff(chain);
  const changes = diff.changes;
  const ha = hiddenExtents(a);
  const hb = hiddenExtents(b);
  return {
    a,
    b,
    coarse: diff.coarse,
    changes: changes.map((c, index) => ({ ...c, index, hidden: inside(ha, c.aFrom, c.aTo) && inside(hb, c.bFrom, c.bTo) })),
  };
}

/** The changes a layout shows: rendered layouts leave out hidden comment changes. */
export function shownChanges(comparison: Comparison, source: boolean): ViewChange[] {
  return source ? comparison.changes : comparison.changes.filter(c => !c.hidden);
}

export interface WhoCount {
  key: string;
  who: Who;
  count: number;
}

const ORDER = ['outside', 'claude', 'codex', 'other', 'you'];

/** Changes per author, in a stable order (outside edits and agents first, You last). */
export function countByWho(changes: readonly ViewChange[]): WhoCount[] {
  const map = new Map<string, WhoCount>();
  for (const c of changes) {
    const key = whoKey(c.who);
    const entry = map.get(key);
    if (entry) entry.count++;
    else map.set(key, { key, who: c.who, count: 1 });
  }
  return [...map.values()].sort((x, y) =>
    ORDER.indexOf(x.who.author) - ORDER.indexOf(y.who.author) || x.key.localeCompare(y.key));
}

/** The changes passing the filter ('all' or a who key). */
export function filterChanges(changes: readonly ViewChange[], filter: string): ViewChange[] {
  return filter === 'all' ? [...changes] : changes.filter(c => whoKey(c.who) === filter);
}

/* ---------- the default comparison ---------- */

/**
 * Where a comparison starts by default: the newest commit or stamp; for a
 * file outside git the newest 'Opened' checkpoint, else the oldest
 * checkpoint; with no history at all, the text this editor opened with.
 */
export function defaultFrom(versions: readonly Version[]): string {
  const git = versions.find(isGit);
  if (git) return git.id;
  const opened = versions.find(v => v.kind === 'checkpoint' && !v.preId);
  if (opened) return opened.id;
  const last = versions[versions.length - 1];
  return last ? last.id : SESSION_OPEN_ID;
}
