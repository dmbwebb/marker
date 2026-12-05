/**
 * Reverting without breaking comments. A reverted range can hold comment
 * markers (`<!--c1-->`) that were added after the older text: putting the
 * older text back must keep them, each where its neighbouring text went
 * (an opening marker before the text that replaced what followed it, a
 * closing one after), so the comment then anchors the older words. Markers
 * the older text brings back are dropped when they would duplicate one still
 * in the document or their thread no longer exists.
 */
import { markerExtent, parseComments, type Marker } from '../comments/format';
import { diffTexts, type DiffChange } from './diff';

export interface Replacement {
  from: number;
  to: number;
  insert: string;
}

const MARKER = /<!--(\/?)(c\d+)-->/g;

/**
 * Where offset `pos` of the text before `changes` lands in the text after
 * them. At the edge of a replaced stretch it stays outside it; inside one (or
 * at an insertion), `assoc` picks its start (-1) or its end (1).
 */
function mapOffset(changes: readonly DiffChange[], pos: number, assoc: -1 | 1): number {
  let delta = 0;
  for (const c of changes) {
    if (c.aTo < pos) {
      delta = c.bTo - c.aTo;
      continue;
    }
    if (c.aFrom > pos) break;
    if (c.aTo > c.aFrom) {
      if (pos === c.aFrom) return c.bFrom;
      if (pos === c.aTo) return c.bTo;
    }
    return assoc < 0 ? c.bFrom : c.bTo;
  }
  return pos + delta;
}

function isSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

interface Kept {
  /** Offset in the range's text with the markers taken out. */
  at: number;
  text: string;
  close: boolean;
  /** On a line of its own (text includes its line break). */
  line: boolean;
}

/** `replacement` with the comment markers of doc[from, to) kept in it. */
function keepIn(doc: string, markers: readonly Marker[], live: ReadonlySet<string>, r: Replacement): Replacement {
  const inside = markers
    .map(m => {
      const [s, e] = markerExtent(m, doc.length);
      const whole = m.line && s >= r.from && e <= r.to;
      return { m, s: whole ? s : m.from, e: whole ? e : m.to, line: whole };
    })
    .filter(x => x.s >= r.from && x.e <= r.to)
    .sort((x, y) => x.s - y.s);
  // The older text's own markers stay only when they belong to a thread and
  // are not still in the document outside this range.
  const elsewhere = new Set(markers
    .filter(m => !inside.some(x => x.m === m))
    .map(m => `${m.close ? '/' : ''}${m.id}`));
  const older = r.insert.replace(MARKER, (token, slash: string, id: string) =>
    live.has(id) && !elsewhere.has(`${slash}${id}`) && !inside.some(x => x.m.id === id && x.m.close === !!slash) ? token : '');
  if (!inside.length) return { ...r, insert: older };

  let plain = '';
  let pos = r.from;
  const kept: Kept[] = [];
  for (const x of inside) {
    plain += doc.slice(pos, x.s);
    kept.push({ at: plain.length, text: doc.slice(x.s, x.e), close: x.m.close, line: x.line });
    pos = x.e;
  }
  plain += doc.slice(pos, r.to);

  const changes = diffTexts(plain, older).changes;
  let out = '';
  let last = 0;
  for (const k of kept) {
    let at = mapOffset(changes, k.at, k.close ? 1 : -1);
    // Hug the words as the marker did: not past spaces it did not have beside it.
    if (k.close) while (at > last && isSpace(older[at - 1]) && !isSpace(plain[k.at - 1])) at--;
    else while (at < older.length && isSpace(older[at]) && !isSpace(plain[k.at])) at++;
    if (k.line) {
      // Marker lines stay whole lines: an opening one at the start of its
      // line, a closing one after the end of it.
      if (!k.close) at = older.lastIndexOf('\n', at - 1) + 1;
      else if (at > 0 && older[at - 1] !== '\n') {
        const nl = older.indexOf('\n', at);
        at = nl < 0 ? older.length : nl + 1;
      }
    }
    at = Math.max(last, Math.min(at, older.length));
    const needsBreak = k.line && at === older.length && at > 0 && older[at - 1] !== '\n';
    out += older.slice(last, at) + (needsBreak ? '\n' : '') + k.text;
    last = at;
  }
  return { ...r, insert: out + older.slice(last) };
}

/**
 * The replacements for a revert, with every comment marker inside a reverted
 * range kept. Null when a marker straddles a range's edge (the revert would
 * cut it).
 */
export function keepComments(doc: string, replacements: readonly Replacement[]): Replacement[] | null {
  if (!doc.includes('<!--') && !replacements.some(r => r.insert.includes('<!--'))) return [...replacements];
  const parsed = parseComments(doc);
  const live = new Set(parsed.block?.threads.map(t => t.id) ?? []);
  const out: Replacement[] = [];
  for (const r of replacements) {
    if (parsed.markers.some(m => (m.from < r.from && m.to > r.from) || (m.from < r.to && m.to > r.to))) return null;
    out.push(keepIn(doc, parsed.markers, live, r));
  }
  return out;
}

/** `doc` with the replacements applied (ascending, non-overlapping). */
export function applyReplacements(doc: string, replacements: readonly Replacement[]): string {
  let out = '';
  let pos = 0;
  for (const r of [...replacements].sort((a, b) => a.from - b.from)) {
    out += doc.slice(pos, r.from) + r.insert;
    pos = r.to;
  }
  return out + doc.slice(pos);
}
