/**
 * Marks on whole lines, drawn on a layer behind the text so block widgets
 * (tables, equations, diagrams) are covered like lines:
 *
 * - Change marks: the lines an external writer (an agent, another editor)
 *   changed. Mapped through later external updates; cleared by the user's
 *   first click into the document or first edit.
 * - Conflict marks: lines a host flags (Portal: where the user and the agent
 *   both changed text). Mapped through every change, never cleared by a click
 *   or edit, replaced by the host's next markRegions() call.
 *
 * Both get a wash and a margin mark over their non-blank lines; lines that
 * vanished with nothing in their place get a bar between their neighbours.
 */
import {
  Annotation,
  StateEffect,
  StateField,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type Text,
  type Transaction,
} from '@codemirror/state';
import { EditorView, RectangleMarker, ViewPlugin, layer, type ViewUpdate } from '@codemirror/view';
import type { ChangedRegion } from './diff';
import { textColumn } from './text-column';

export type { ChangedRegion };

export type MarkKind = 'change' | 'conflict';

/** Marks a transaction as an external content update rather than a user edit. */
export const externalChange = Annotation.define<boolean>();

export const addChangeMarks = StateEffect.define<readonly ChangedRegion[]>();
export const clearChangeMarksEffect = StateEffect.define<null>();
const setConflictMarks = StateEffect.define<readonly ChangedRegion[]>();
const setFlash = StateEffect.define<{ kind: MarkKind; region: ChangedRegion } | null>();
const setJump = StateEffect.define<{ pos: number; head: number } | null>();

const NONE: readonly ChangedRegion[] = [];
const FLASH_MS = 900;

const isBlank = (text: string): boolean => text.trim() === '';

/**
 * The whole lines a region covers, without blank lines at either edge (a
 * wash on them reads as part of the mark). A region ending at the start of a
 * line does not include that line. Only blank lines: a bar above them.
 */
export function lineRegion(doc: Text, region: ChangedRegion): ChangedRegion {
  const clamp = (pos: number): number => Math.max(0, Math.min(doc.length, pos));
  if (region.deletion) {
    const pos = clamp(region.from);
    return { from: pos, to: pos, deletion: region.deletion };
  }
  const from = clamp(Math.min(region.from, region.to));
  let to = clamp(Math.max(region.from, region.to));
  if (to > from && doc.lineAt(to).from === to) to--;
  let first = doc.lineAt(from);
  let last = doc.lineAt(to);
  while (first.number < last.number && isBlank(first.text)) first = doc.line(first.number + 1);
  while (last.number > first.number && isBlank(last.text)) last = doc.line(last.number - 1);
  if (isBlank(first.text)) return { from: first.from, to: first.from, deletion: 'before' };
  return { from: first.from, to: last.to };
}

/**
 * Whether `next` (which starts at or after `prev`) shows as part of `prev`.
 * Changed lines merge when they overlap or touch (a line break apart, hence
 * the +1); a deletion bar merges into changed lines it borders.
 */
function touches(prev: ChangedRegion, next: ChangedRegion): boolean {
  if (prev.deletion && next.deletion) return prev.from === next.from && prev.deletion === next.deletion;
  if (prev.deletion) return next.from === prev.from;
  if (next.deletion === 'after') return next.from <= prev.to;
  return next.from <= prev.to + 1;
}

/** Sort and merge regions that overlap or sit on touching lines. */
export function mergeRegions(regions: readonly ChangedRegion[]): readonly ChangedRegion[] {
  if (regions.length === 0) return NONE;
  const sorted = [...regions].sort((x, y) => x.from - y.from || x.to - y.to);
  const out: ChangedRegion[] = [];
  for (const region of sorted) {
    const prev = out[out.length - 1];
    if (!prev || !touches(prev, region)) {
      out.push({ ...region });
    } else if (region.deletion) {
      continue; // a duplicate bar, or one bordering lines already marked
    } else if (prev.deletion) {
      out[out.length - 1] = { from: region.from, to: region.to };
    } else {
      out[out.length - 1] = { from: prev.from, to: Math.max(prev.to, region.to) };
    }
  }
  return out;
}

function mapRegions(regions: readonly ChangedRegion[], changes: ChangeDesc, doc: Text): readonly ChangedRegion[] {
  return mergeRegions(regions.map((region): ChangedRegion => {
    if (region.deletion) {
      const pos = changes.mapPos(region.from, region.deletion === 'after' ? -1 : 1);
      return { from: pos, to: pos, deletion: region.deletion };
    }
    const from = changes.mapPos(region.from, 1);
    const to = Math.max(from, changes.mapPos(region.to, -1));
    // Every marked line was deleted: a bar where they were, not a wash on
    // the unchanged line the empty range now sits on.
    if (to === from) return { from, to, deletion: doc.lineAt(from).from === from ? 'before' : 'after' };
    return { from, to };
  }));
}

interface MarksState {
  regions: readonly ChangedRegion[];
  /** The region being flashed by nextChange() or scrollToRegion(). */
  flash: ChangedRegion | null;
  /** Change marks only: where the last jump went, and the caret it started from. */
  jump: { pos: number; head: number } | null;
}

const EMPTY: MarksState = { regions: NONE, flash: null, jump: null };

/** The flash and jump bookkeeping both kinds share. */
function settle(value: MarksState, regions: readonly ChangedRegion[], kind: MarkKind, tr: Transaction): MarksState {
  let { flash, jump } = value;
  for (const effect of tr.effects) {
    if (effect.is(setFlash)) flash = effect.value?.kind === kind ? effect.value.region : null;
    else if (effect.is(setJump) && kind === 'change') jump = effect.value;
  }
  if (regions.length === 0) return EMPTY;
  if (regions !== value.regions && flash === value.flash) flash = null;
  if (jump && tr.docChanged) jump = { pos: tr.changes.mapPos(jump.pos), head: tr.changes.mapPos(jump.head) };
  if (regions === value.regions && flash === value.flash && jump === value.jump) return value;
  return { regions, flash, jump };
}

export const changeMarksField = StateField.define<MarksState>({
  create: () => EMPTY,
  update(value, tr) {
    let regions = value.regions;
    if (tr.docChanged) {
      // The user's own edit means they have taken over the document. A
      // comment (userEvent `comment.*`) is not an edit: marks stay, mapped.
      if (!tr.annotation(externalChange) && !tr.isUserEvent('comment')) regions = NONE;
      else if (regions.length) regions = mapRegions(regions, tr.changes, tr.newDoc);
    }
    for (const effect of tr.effects) {
      if (effect.is(clearChangeMarksEffect)) regions = NONE;
      else if (effect.is(addChangeMarks) && effect.value.length) {
        regions = mergeRegions([...regions, ...effect.value.map(region => lineRegion(tr.newDoc, region))]);
      }
    }
    return settle(value, regions, 'change', tr);
  },
});

export const conflictMarksField = StateField.define<MarksState>({
  create: () => EMPTY,
  update(value, tr) {
    let regions = value.regions;
    if (tr.docChanged && regions.length) regions = mapRegions(regions, tr.changes, tr.newDoc);
    for (const effect of tr.effects) {
      if (effect.is(setConflictMarks)) {
        regions = mergeRegions(effect.value.map(region => lineRegion(tr.newDoc, region)));
      }
    }
    return settle(value, regions, 'conflict', tr);
  },
});

const fieldFor = (kind: MarkKind): StateField<MarksState> =>
  kind === 'conflict' ? conflictMarksField : changeMarksField;

export function markRegionsOf(state: EditorState, kind: MarkKind): readonly ChangedRegion[] {
  return state.field(fieldFor(kind), false)?.regions ?? NONE;
}

export function changeMarkRegions(state: EditorState): readonly ChangedRegion[] {
  return markRegionsOf(state, 'change');
}

/** Room left of the text for the margin mark. */
const MARGIN_OUTSET = 8;

const marksLayer = layer({
  above: false,
  class: 'cm-md-change-layer',
  update(update: ViewUpdate) {
    return update.docChanged || update.viewportChanged ||
      update.startState.field(changeMarksField) !== update.state.field(changeMarksField) ||
      update.startState.field(conflictMarksField) !== update.state.field(conflictMarksField);
  },
  markers(view: EditorView) {
    const kinds: Array<[MarkKind, MarksState]> = [
      ['change', view.state.field(changeMarksField)],
      ['conflict', view.state.field(conflictMarksField)],
    ];
    if (kinds.every(([, marks]) => marks.regions.length === 0)) return [];
    const column = textColumn(view);
    // From just left of the text (the margin mark) to the text column's right edge.
    const left = column.left - MARGIN_OUTSET;
    const width = Math.max(0, column.right - column.left + MARGIN_OUTSET);
    const docTop = column.docTop;
    const { from: visibleFrom, to: visibleTo } = view.viewport;
    const markers: RectangleMarker[] = [];
    for (const [kind, { regions, flash }] of kinds) {
      for (const region of regions) {
        if (region.to < visibleFrom || region.from > visibleTo) continue;
        const first = view.lineBlockAt(Math.max(region.from, visibleFrom));
        const last = view.lineBlockAt(Math.min(region.to, visibleTo));
        let className = `cm-md-mark cm-md-${kind}`;
        let top = first.top;
        let bottom = last.bottom;
        if (region.deletion) {
          className += ' cm-md-mark-deletion';
          const at = region.deletion === 'after' ? first.bottom : first.top;
          top = at - 1.5;
          bottom = at + 1.5;
        }
        if (flash && flash.from === region.from && flash.to === region.to) className += ' cm-md-mark-flash';
        markers.push(new RectangleMarker(
          className, left, docTop + top * view.scaleY, width, Math.max(3, (bottom - top) * view.scaleY),
        ));
      }
    }
    return markers;
  },
});

/** Clears change marks on the user's first pointer press inside the document. */
const marksPlugin = ViewPlugin.fromClass(class {
  flashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly view: EditorView) {
    view.dom.addEventListener('pointerdown', this.onPointerDown, true);
  }

  onPointerDown = (event: Event): void => {
    const view = this.view;
    if (view.state.field(changeMarksField).regions.length === 0) return;
    const target = event.target as Node | null;
    const scroller = view.scrollDOM;
    if (!target || !scroller.contains(target)) return;
    // The comment margin lives in the scroller but is not the document.
    if ((target as Element).closest?.('.cm-md-comments-layer')) return;
    // A press on the scroller itself may be on its scrollbar: not a click
    // into the document.
    if (target === scroller && event instanceof MouseEvent &&
        event.clientX - scroller.getBoundingClientRect().left >= scroller.clientWidth) return;
    view.dispatch({ effects: clearChangeMarksEffect.of(null) });
  };

  /** Ends a flash after a moment. */
  scheduleFlashEnd(): void {
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      const state = this.view.state;
      if (state.field(changeMarksField).flash || state.field(conflictMarksField).flash) {
        this.view.dispatch({ effects: setFlash.of(null) });
      }
    }, FLASH_MS);
  }

  destroy(): void {
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.view.dom.removeEventListener('pointerdown', this.onPointerDown, true);
  }
});

function flashRegion(view: EditorView, kind: MarkKind, target: ChangedRegion): void {
  const effects: StateEffect<unknown>[] = [
    setFlash.of({ kind, region: target }),
    EditorView.scrollIntoView(target.from, { y: 'center' }),
  ];
  // Only change marks remember the jump, so nextChange() continues after it.
  if (kind === 'change') effects.push(setJump.of({ pos: target.from, head: view.state.selection.main.head }));
  view.dispatch({ effects });
  view.plugin(marksPlugin)?.scheduleFlashEnd();
}

/**
 * Scrolls to and briefly flashes the next change mark after the caret (after
 * the previous jump when the caret has not moved since), wrapping around.
 * Does not move the caret. False when there are no change marks.
 */
export function nextChange(view: EditorView): boolean {
  const marks = view.state.field(changeMarksField, false);
  if (!marks || marks.regions.length === 0) return false;
  const { regions, jump } = marks;
  const head = view.state.selection.main.head;
  const target = jump && jump.head === head
    ? regions.find(region => region.from > jump.pos) ?? regions[0]
    : regions.find(region => region.from >= head) ?? regions[0];
  flashRegion(view, 'change', target);
  return true;
}

/** Scrolls to and flashes one marked region, by its index in document order. */
export function scrollToRegion(view: EditorView, index: number, kind: MarkKind): boolean {
  const target = markRegionsOf(view.state, kind)[index];
  if (!Number.isInteger(index) || !target) return false;
  flashRegion(view, kind, target);
  return true;
}

/**
 * Replaces the conflict marks with the lines `regions` cover (document
 * offsets; an empty list clears them). Returns how many marks are drawn.
 */
export function setConflictRegions(view: EditorView, regions: readonly { from: number; to: number }[]): number {
  if (!view.state.field(conflictMarksField, false)) return 0;
  const valid = regions
    .filter(region => region && Number.isFinite(region.from) && Number.isFinite(region.to))
    .map(region => ({ from: Math.trunc(region.from), to: Math.trunc(region.to) }));
  view.dispatch({ effects: setConflictMarks.of(valid) });
  return markRegionsOf(view.state, 'conflict').length;
}

export function clearChangeMarks(view: EditorView): void {
  if (changeMarkRegions(view.state).length) {
    view.dispatch({ effects: clearChangeMarksEffect.of(null) });
  }
}

/**
 * Change and conflict marking. `onChange` hears the change-mark count
 * whenever change marks are added or the count changes (cleared, or merged
 * by mapping).
 */
export function changeMarks(onChange?: (count: number) => void): Extension {
  return [
    changeMarksField,
    conflictMarksField,
    marksLayer,
    marksPlugin,
    EditorView.updateListener.of((update) => {
      if (!onChange) return;
      const before = update.startState.field(changeMarksField).regions;
      const after = update.state.field(changeMarksField).regions;
      if (before === after) return;
      const added = update.transactions.some(tr => tr.effects.some(e => e.is(addChangeMarks) && e.value.length > 0));
      if (added || before.length !== after.length) onChange(after.length);
    }),
  ];
}
