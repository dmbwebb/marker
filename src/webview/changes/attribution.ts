/**
 * Who made each change in a comparison.
 *
 * A comparison runs from an older state of the file to a newer one; between
 * them sit the other states Marker knows (commits and stamps, the checkpoints
 * Marker kept around outside writes, the text when this editor opened it, the
 * outside writes it saw since). Consecutive states are diffed and every
 * character is traced: who inserted it, who deleted it. Each step's author:
 *
 * - a checkpoint's pre -> post: 'outside' (another program wrote the file);
 * - commit -> commit with no Marker state between: the later commit's author;
 * - any other step touches a state Marker held, so Marker saw it happen or
 *   at least ended it: 'you'.
 *
 * With more than one author the changes are composed from that history rather
 * than diffed afresh, so a change is what one author actually did: reverting
 * it undoes exactly their edit. Text deleted and put back in between drops
 * out. Changes whose characters came from several authors are split, so every
 * change has exactly one author (filters and counts add up).
 */
import type { Author } from '../history-host';
import { cleanupEdits, diffTexts, finalizeEdits, trimEdit, type DiffChange, type Edit } from './diff';

export interface Who {
  author: Author;
  /** Display name for 'other'. */
  name?: string;
}

export const whoKey = (who: Who): string => (who.author === 'other' ? `other:${who.name ?? ''}` : who.author);

export interface ChainState {
  id: string;
  text: string;
  /** git: a commit or stamp. held: Marker had the file open (checkpoint, opened, now). */
  kind: 'git' | 'held';
  /** The commit's author (git states). */
  who?: Who;
  /** This state is the result of an outside write whose pre-state is the one just before it. */
  outside?: boolean;
  /** For an outside write: the id of its pre-state. */
  preId?: string;
  /** Recorded by this editor rather than kept by the host. */
  session?: boolean;
  /** When the state was reached (ms since the epoch; Infinity for now). */
  time?: number;
}

export interface AttributedChange extends DiffChange {
  who: Who;
  /** When it was made, as far as the history tells (the state it first appears in). */
  time?: number;
}

export interface AttributedDiff {
  changes: AttributedChange[];
  /** Some of it was compared line by line only. */
  coarse: boolean;
}

const YOU: Who = { author: 'you' };
const OUTSIDE: Who = { author: 'outside' };

/** Who made the step from `p` to `q`. */
export function stepAuthor(p: ChainState, q: ChainState): Who {
  if (q.outside) return OUTSIDE;
  if (p.kind === 'git' && q.kind === 'git') return q.who ?? YOU;
  return YOU;
}

interface Step {
  who: Who;
  key: string;
  edits: Edit[];
  time?: number;
}

interface Provenance {
  /** For each character of the last state: the step that inserted it, or -1 (it was in the first). */
  origin: Int32Array;
  /** For each character of the last state: its index in the first state, or -1. */
  source: Int32Array;
  /** For each character of the first state: the step that deleted it, or -1 (never deleted). */
  deletedBy: Int32Array;
}

function trace(first: string, steps: readonly Step[]): Provenance {
  const deletedBy = new Int32Array(first.length).fill(-1);
  let origin = new Int32Array(first.length).fill(-1);
  let source = Int32Array.from({ length: first.length }, (_, i) => i);
  steps.forEach((step, s) => {
    let size = origin.length;
    for (const e of step.edits) size += (e.bTo - e.bFrom) - (e.aTo - e.aFrom);
    const nextOrigin = new Int32Array(size);
    const nextSource = new Int32Array(size);
    let pa = 0;
    let pb = 0;
    const copy = (to: number): void => {
      nextOrigin.set(origin.subarray(pa, to), pb);
      nextSource.set(source.subarray(pa, to), pb);
      pb += to - pa;
      pa = to;
    };
    for (const e of step.edits) {
      copy(e.aFrom);
      for (let k = e.aFrom; k < e.aTo; k++) {
        const src = source[k];
        if (src >= 0 && deletedBy[src] < 0) deletedBy[src] = s;
      }
      pa = e.aTo;
      const len = e.bTo - e.bFrom;
      nextOrigin.fill(s, pb, pb + len);
      nextSource.fill(-1, pb, pb + len);
      pb += len;
    }
    copy(origin.length);
    origin = nextOrigin;
    source = nextSource;
  });
  return { origin, source, deletedBy };
}

/** The edits the history adds up to: everything between characters kept from the first state. */
function compose(aLength: number, bLength: number, p: Provenance): Edit[] {
  const edits: Edit[] = [];
  let lastA = -1;
  let lastB = -1;
  for (let k = 0; k < bLength; k++) {
    if (p.origin[k] !== -1) continue;
    const s = p.source[k];
    if (s !== lastA + 1 || k !== lastB + 1) edits.push({ aFrom: lastA + 1, aTo: s, bFrom: lastB + 1, bTo: k });
    lastA = s;
    lastB = k;
  }
  if (lastA + 1 < aLength || lastB + 1 < bLength) edits.push({ aFrom: lastA + 1, aTo: aLength, bFrom: lastB + 1, bTo: bLength });
  return edits;
}

interface Run {
  from: number;
  to: number;
  key: string;
}

/** Runs of one author over [from, to); unknown characters (moved text) join a known neighbour. */
function runs(stepOf: Int32Array, from: number, to: number, keys: readonly string[]): Run[] {
  const out: Run[] = [];
  for (let k = from; k < to; k++) {
    const s = stepOf[k];
    const key = s >= 0 ? keys[s] : '';
    const last = out[out.length - 1];
    if (last && last.key === key) last.to = k + 1;
    else out.push({ from: k, to: k + 1, key });
  }
  for (let i = 0; i < out.length; i++) if (!out[i].key) out[i].key = out[i - 1]?.key || out[i + 1]?.key || '';
  const merged: Run[] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && last.key === r.key) last.to = r.to;
    else merged.push({ ...r });
  }
  return merged;
}

/**
 * One change per author run: a deletion and an insertion by the same author
 * pair up (a replacement); the rest stand alone, deletions first. Ascending
 * on both sides.
 */
function splitByAuthor(c: Edit, del: Run[], ins: Run[]): Array<Edit & { key: string }> {
  const out: Array<Edit & { key: string }> = [];
  let aPos = c.aFrom;
  let bPos = c.bFrom;
  let i = 0;
  let j = 0;
  while (i < del.length || j < ins.length) {
    const d = del[i];
    const n = ins[j];
    let piece: Edit & { key: string };
    if (d && n && d.key === n.key) {
      piece = { aFrom: d.from, aTo: d.to, bFrom: n.from, bTo: n.to, key: d.key };
      i++;
      j++;
    } else if (d) {
      piece = { aFrom: d.from, aTo: d.to, bFrom: bPos, bTo: bPos, key: d.key };
      i++;
    } else {
      piece = { aFrom: aPos, aTo: aPos, bFrom: n.from, bTo: n.to, key: n.key };
      j++;
    }
    out.push(piece);
    aPos = piece.aTo;
    bPos = piece.bTo;
  }
  return out;
}

/**
 * The changes from the first state of `chain` to its last, each with the one
 * author who made it.
 */
export function attributedDiff(chain: readonly ChainState[]): AttributedDiff {
  if (!chain.length) return { changes: [], coarse: false };
  const a = chain[0].text;
  const b = chain[chain.length - 1].text;
  if (a === b) return { changes: [], coarse: false };
  let coarse = false;
  const steps: Step[] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    const p = chain[i];
    const q = chain[i + 1];
    if (p.text === q.text) continue;
    const who = stepAuthor(p, q);
    const diff = diffTexts(p.text, q.text, { cleanup: false });
    coarse ||= diff.coarse;
    steps.push({ who, key: whoKey(who), edits: diff.changes, time: q.time });
  }
  const prov = steps.length > 1 ? trace(a, steps) : null;
  /** When a change was made: the end of the latest step that touched it. */
  const timeOf = (c: Edit): number | undefined => {
    if (!prov) return steps[0]?.time;
    let latest = -1;
    for (let k = c.bFrom; k < c.bTo; k++) latest = Math.max(latest, prov.origin[k]);
    for (let k = c.aFrom; k < c.aTo; k++) latest = Math.max(latest, prov.deletedBy[k]);
    return steps[latest >= 0 ? latest : steps.length - 1]?.time;
  };
  const authors = new Set(steps.map(s => s.key));
  if (!prov || authors.size <= 1) {
    // One author: a fresh diff reads best, and every change is theirs.
    const who = steps[0]?.who ?? YOU;
    const diff = diffTexts(a, b);
    return { changes: diff.changes.map(c => ({ ...c, who, time: timeOf(c) })), coarse: coarse || diff.coarse };
  }

  const keys = steps.map(s => s.key);
  const composed = compose(a.length, b.length, prov)
    .map(e => trimEdit(a, b, e))
    .filter((e): e is Edit => e !== null);
  // Tidying never joins two authors' edits into one change.
  const authorOf = (e: Edit): string | null => {
    const found = new Set([...runs(prov.deletedBy, e.aFrom, e.aTo, keys), ...runs(prov.origin, e.bFrom, e.bTo, keys)].map(r => r.key));
    return found.size === 1 ? [...found][0] : null;
  };
  const sameAuthor = (left: Edit, right: Edit): boolean => {
    const l = authorOf(left);
    return l !== null && l === authorOf(right);
  };
  const changes = finalizeEdits(a, b, cleanupEdits(a, b, composed, sameAuthor));
  const whoByKey = new Map(steps.map(s => [s.key, s.who] as const));
  // Text we cannot trace (it moved) belongs to the most recent author.
  const fallback = keys[keys.length - 1];
  const out: AttributedChange[] = [];
  for (const c of changes) {
    const del = runs(prov.deletedBy, c.aFrom, c.aTo, keys);
    const ins = runs(prov.origin, c.bFrom, c.bTo, keys);
    const known = [...del, ...ins].find(r => r.key)?.key || fallback;
    for (const r of [...del, ...ins]) if (!r.key) r.key = known;
    if (new Set([...del, ...ins].map(r => r.key)).size === 1) {
      out.push({ ...c, who: whoByKey.get(known) ?? YOU, time: timeOf(c) });
      continue;
    }
    for (const piece of splitByAuthor(c, del, ins)) {
      const { key, ...edit } = piece;
      for (const part of finalizeEdits(a, b, [edit])) out.push({ ...part, who: whoByKey.get(key) ?? YOU, time: timeOf(part) });
    }
  }
  return { changes: out, coarse };
}
