import { StateEffect, type EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { invertedEffects } from '@codemirror/commands';
import { commentsField, inCode } from './state';
import * as F from './format';
import { listPastePlan } from '../list-paste';

export const COMMENTS_MIME = 'application/x-marker-comments+json';
export const clipboardCommentOp = StateEffect.define<boolean>();
interface Clip { version: 1; text: string; threads: Array<{ id: string; text: string }> }

function withoutRanges(doc: string, from: number, to: number, ranges: Array<[number, number]>): string {
  let out = '', pos = from;
  for (const [a, b] of ranges) {
    if (b <= pos || a >= to) continue;
    if (a > pos) out += doc.slice(pos, a);
    pos = Math.max(pos, b);
  }
  return out + (pos < to ? doc.slice(pos, to) : '');
}

function selectionClip(state: EditorState): { clip: Clip; from: number; to: number } | null {
  const sel = state.selection.main;
  if (sel.empty || state.selection.ranges.length !== 1) return null;
  const parsed = state.field(commentsField).parsed;
  const threads = (parsed.block?.threads ?? []).filter(t => {
    const a = parsed.anchors.get(t.id);
    return a && a.to > a.from && sel.from <= a.from && sel.to >= a.to;
  });
  if (!threads.length) return null;
  const ids = new Set(threads.map(t => t.id));
  let from = sel.from, to = sel.to;
  for (const m of parsed.markers) if (ids.has(m.id)) {
    const [a, b] = F.markerExtent(m, state.doc.length);
    from = Math.min(from, a); to = Math.max(to, b);
  }
  const omit = parsed.markers.filter(m => !ids.has(m.id)).map(m => F.markerExtent(m, state.doc.length));
  if (parsed.block) omit.push([parsed.block.hideFrom, parsed.block.hideTo]);
  const doc = state.doc.toString();
  return { from, to, clip: { version: 1, text: withoutRanges(doc, from, to, omit.sort((a, b) => a[0] - b[0])),
    threads: threads.map(t => ({ id: t.id, text: doc.slice(t.from, t.to) })) } };
}

function readClip(text: string): Clip | null {
  if (!text || text.length > 5_000_000) return null;
  try {
    const c = JSON.parse(text) as Clip;
    if (c.version !== 1 || typeof c.text !== 'string' || !Array.isArray(c.threads) || c.threads.length > 1000) return null;
    const ids = new Set<string>();
    for (const t of c.threads) {
      if (!t || typeof t.id !== 'string' || !/^c\d+$/.test(t.id) || typeof t.text !== 'string' || ids.has(t.id)) return null;
      const parsed = F.parseComments(`${F.BLOCK_HEADER}\n${t.text}\n-->`);
      if (parsed.block?.threads.length !== 1 || parsed.block.threads[0].id !== t.id) return null;
      ids.add(t.id);
    }
    const markers = F.parseComments(c.text);
    if (markers.block || markers.markers.some(m => !ids.has(m.id))) return null;
    if (c.threads.some(t => !markers.anchors.has(t.id))) return null;
    return c;
  } catch { return null; }
}

/** Replace selected visible text without removing an existing thread's anchors. */
function replacement(state: EditorState, text: string): F.Change[] {
  const { from, to } = state.selection.main;
  const hidden = F.protectedRanges(state.field(commentsField).parsed, state.doc.length);
  const changes: F.Change[] = [{ from, insert: text }];
  let pos = from;
  for (const [a, b] of hidden) {
    if (b <= pos || a >= to) continue;
    if (a > pos) changes.push({ from: pos, to: a });
    pos = Math.max(pos, b);
  }
  if (pos < to) changes.push({ from: pos, to });
  return changes;
}

function mergedDeletions(changes: F.Change[]): F.Change[] {
  const out: F.Change[] = [];
  for (const c of changes.sort((a, b) => a.from - b.from)) {
    const prev = out[out.length - 1];
    if (prev && (prev.to ?? prev.from) >= c.from) prev.to = Math.max(prev.to ?? prev.from, c.to ?? c.from);
    else out.push({ ...c });
  }
  return out;
}

export function commentClipboard(): Extension {
  const copy = (event: ClipboardEvent, view: EditorView, cut: boolean): boolean => {
    const selected = selectionClip(view.state);
    if (!selected || !event.clipboardData || (cut && view.state.readOnly)) return false;
    const { clip, from } = selected;
    // Plain text is always clean. Only Marker reads the additional format.
    event.clipboardData.setData('text/plain', F.stripComments(clip.text));
    event.clipboardData.setData(COMMENTS_MIME, JSON.stringify(clip));
    event.preventDefault();
    if (cut) {
      const doc = view.state.doc.toString(), parsed = view.state.field(commentsField).parsed;
      const ids = new Set(clip.threads.map(t => t.id));
      const deletions = replacement(view.state, '').filter(c => (c.to ?? c.from) > c.from);
      for (const m of parsed.markers) if (ids.has(m.id)) {
        const [a, b] = F.markerExtent(m, doc.length); deletions.push({ from: a, to: b });
      }
      const b = parsed.block!;
      if (b.threads.every(t => ids.has(t.id))) deletions.push({ from: b.hideFrom, to: b.hideTo });
      else for (const t of b.threads) if (ids.has(t.id)) deletions.push({ from: t.from, to: Math.min(t.to + 1, b.closeFrom) });
      const changes = mergedDeletions(deletions);
      const mapped = view.state.changes(changes).mapPos(from, -1);
      view.dispatch({ changes, selection: { anchor: mapped }, effects: clipboardCommentOp.of(true), userEvent: 'delete.cut', scrollIntoView: true });
    }
    return true;
  };
  return [
    // Undo and redo restore the whole clipboard operation, metadata included.
    invertedEffects.of(tr => tr.effects.some(e => e.is(clipboardCommentOp)) ? [clipboardCommentOp.of(true)] : []),
    EditorView.domEventHandlers({
      copy: (e, v) => copy(e, v, false),
      cut: (e, v) => copy(e, v, true),
      paste(event, view) {
        if (!event.clipboardData || view.state.readOnly || view.state.selection.ranges.length !== 1) return false;
        if (inCode(view.state, view.state.selection.main.from)) return false;
        const clip = readClip(event.clipboardData.getData(COMMENTS_MIME));
        if (!clip) return false;
        const parsed = view.state.field(commentsField).parsed;
        let next = Number(F.nextThreadId(parsed).slice(1));
        const names = new Map(clip.threads.map(t => [t.id, `c${next++}`]));
        let text = '', pos = 0;
        for (const m of F.parseComments(clip.text).markers) {
          text += clip.text.slice(pos, m.from) + `<!--${m.close ? '/' : ''}${names.get(m.id)}-->`;
          pos = m.to;
        }
        text += clip.text.slice(pos);
        const threads = clip.threads.map(t => t.text.replace(/^\s*c\d+(?=\s+on\s)/, names.get(t.id)!)).join('\n');
        // List lines merge into the list they land in, as a plain paste does.
        const list = listPastePlan(view.state, text);
        const changes = list ? [{ from: list.from, to: list.to, insert: list.insert }] : replacement(view.state, text);
        const nextDoc = view.state.changes(changes).apply(view.state.doc).toString();
        const append = F.appendThread(nextDoc, F.parseComments(nextDoc), threads);
        const anchor = list ? list.cursor : view.state.selection.main.from + text.length;
        view.dispatch({ changes, selection: { anchor } },
          { changes: append, sequential: true, effects: clipboardCommentOp.of(true), userEvent: 'input.paste', scrollIntoView: true });
        event.preventDefault();
        return true;
      },
    }),
  ];
}
