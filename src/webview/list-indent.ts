import { EditorState, type ChangeSpec, type Line, type TransactionSpec } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';

// Tab / Shift-Tab nesting for markdown list items.
//
// CommonMark only nests a list item when its marker sits at (or up to three
// columns past) the parent item's content column: 2 under "- ", 3 under
// "1. ", 4 under "10. ". A fixed two-space indent therefore never nests
// anything under a numbered item — "1. a\n  2. b" is still two siblings — so
// Tab instead indents to the content column of the item it nests under,
// carries the item's whole subtree (continuation lines, child lists) along,
// and renumbers every ordered list the move touched. Shift-Tab is the exact
// inverse: the item returns to its parent's marker column.

export type ListShiftDirection = 'indent' | 'outdent';

const TAB_WIDTH = 4;
// Gate for "this line starts with a list marker": the syntax tree decides
// whether it really is a list item, this just keeps other lines out.
const LIST_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
// A list line holding nothing but its marker (and a task box): "- ", "2. ".
const EMPTY_LIST_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?:\[[ xX]\][ \t]*)?)?$/;
const ORDERED_MARK = /^(\d{1,9})[.)]$/;
// Tab is one keypress and a partial tree gives a wrong indent (not a slow
// one), so allow a long parse; finished trees are cached, so this is rare.
const PARSE_TIMEOUT_MS = 1000;
// A marker indented 4+ columns past its container's content column is no
// longer a list item (it becomes code or paragraph continuation).
const MAX_EXTRA_INDENT = 3;

// Whole-document tree: sibling lists can run past the selection. The
// editor's block-widget fields usually keep documents fully parsed, but not
// always (a long document just after an edit, a busy machine).
export function fullTree(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, PARSE_TIMEOUT_MS) ?? syntaxTree(state);
}

function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)![0];
}

// Visual column after `text`, expanding tabs to CommonMark's 4-column stops.
export function columnAfter(text: string, startCol = 0): number {
  let col = startCol;
  for (const ch of text) {
    col = ch === '\t' ? col + TAB_WIDTH - (col % TAB_WIDTH) : col + 1;
  }
  return col;
}

export function indentString(col: number, useTabs: boolean): string {
  return useTabs
    ? '\t'.repeat(Math.floor(col / TAB_WIDTH)) + ' '.repeat(col % TAB_WIDTH)
    : ' '.repeat(col);
}

function isListNode(node: SyntaxNode | null): node is SyntaxNode {
  return !!node && (node.name === 'BulletList' || node.name === 'OrderedList');
}

// The ListItem whose marker opens `line`, or null when the tree does not see
// one there (fenced code, a paragraph continuation, a blockquoted list).
export function listItemOnLine(tree: Tree, line: Line): SyntaxNode | null {
  const markerPos = line.from + leadingWhitespace(line.text).length;
  const mark = tree.resolveInner(markerPos, 1);
  if (mark.name !== 'ListMark' || mark.from !== markerPos || mark.parent?.name !== 'ListItem') {
    return null;
  }
  return mark.parent;
}

function listItems(list: SyntaxNode): SyntaxNode[] {
  return list.getChildren('ListItem');
}

function previousItem(item: SyntaxNode): SyntaxNode | null {
  for (let node = item.prevSibling; node; node = node.prevSibling) {
    if (node.name === 'ListItem') {
      return node;
    }
  }
  return null;
}

function parentItem(item: SyntaxNode): SyntaxNode | null {
  const grandparent = item.parent?.parent;
  return grandparent?.name === 'ListItem' ? grandparent : null;
}

function isInside(node: SyntaxNode, ancestor: SyntaxNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.from === ancestor.from && current.to === ancestor.to && current.name === ancestor.name) {
      return true;
    }
  }
  return false;
}

function markerOf(item: SyntaxNode): SyntaxNode {
  return item.getChild('ListMark')!;
}

// Enter before a child list inserts an empty sibling that temporarily owns
// those children in the Markdown tree. Nesting that placeholder should move
// only its marker, not indent the pre-existing children a second time.
function isEmptyItem(state: EditorState, item: SyntaxNode): boolean {
  const mark = markerOf(item);
  const line = state.doc.lineAt(mark.from);
  if (!/^[ \t]*(?:\[[ xX]\][ \t]*)?$/.test(state.doc.sliceString(mark.to, line.to))) {
    return false;
  }
  for (let child = item.firstChild; child; child = child.nextSibling) {
    // A paragraph, code block, etc. below the marker is real item content.
    if (child.to > line.to && !isListNode(child)) {
      return false;
    }
  }
  return true;
}

function markerColumn(state: EditorState, item: SyntaxNode): number {
  const mark = markerOf(item);
  const line = state.doc.lineAt(mark.from);
  return columnAfter(line.text.slice(0, mark.from - line.from));
}

// Column where the item's text starts, i.e. where a child list must begin.
// An empty item, or one with 5+ columns of padding (indented code), counts
// as marker width plus one space, as in CommonMark.
function contentColumn(state: EditorState, item: SyntaxNode): number {
  const mark = markerOf(item);
  const line = state.doc.lineAt(mark.from);
  const markerEnd = columnAfter(line.text.slice(0, mark.to - line.from));
  const rest = line.text.slice(mark.to - line.from);
  const padding = leadingWhitespace(rest);
  const paddedEnd = columnAfter(padding, markerEnd);
  if (padding.length === rest.length || paddedEnd - markerEnd > TAB_WIDTH) {
    return markerEnd + 1;
  }
  return paddedEnd;
}

// Column an item gets when nested under `parent`: aligned with the parent's
// existing child list when there is one, else the parent's content column.
function nestedColumn(state: EditorState, parent: SyntaxNode): number {
  const lastChild = parent.lastChild;
  if (isListNode(lastChild)) {
    const siblings = listItems(lastChild);
    if (siblings.length) {
      return markerColumn(state, siblings[siblings.length - 1]);
    }
  }
  return contentColumn(state, parent);
}

// Indent with tabs when the surrounding list already does (Obsidian-style
// files); spaces otherwise.
export function listUsesTabs(state: EditorState, item: SyntaxNode): boolean {
  let outermost: SyntaxNode = item;
  for (let node = item.parent; node; node = node.parent) {
    if (isListNode(node)) {
      outermost = node;
    }
  }
  const first = state.doc.lineAt(outermost.from).number;
  const last = state.doc.lineAt(outermost.to).number;
  for (let number = first; number <= last; number++) {
    if (leadingWhitespace(state.doc.line(number).text).includes('\t')) {
      return true;
    }
  }
  return false;
}

function selectedLineNumbers(state: EditorState): { start: number; end: number } {
  const { from, to } = state.selection.main;
  let endPos = to;
  if (from !== to) {
    const endLine = state.doc.lineAt(to);
    // A selection ending at a line's very start does not select that line.
    if (to === endLine.from) {
      endPos = to - 1;
    }
  }
  return { start: state.doc.lineAt(from).number, end: state.doc.lineAt(endPos).number };
}

function lineNumberOf(state: EditorState, item: SyntaxNode): number {
  return state.doc.lineAt(markerOf(item).from).number;
}

function orderedNumber(state: EditorState, item: SyntaxNode): { value: number; from: number; to: number } | null {
  const mark = markerOf(item);
  const match = ORDERED_MARK.exec(state.doc.sliceString(mark.from, mark.to));
  if (!match) {
    return null;
  }
  return { value: Number(match[1]), from: mark.from, to: mark.from + match[1].length };
}

// Pre-change targets for a line that looks like a list item but that the
// tree does not parse as one: the historical fixed two-column shift.
function legacyIndent(whitespace: string, direction: ListShiftDirection): string | null {
  if (direction === 'indent') {
    return `  ${whitespace}`;
  }
  if (whitespace.startsWith('\t')) {
    return whitespace.slice(1);
  }
  if (whitespace.startsWith('  ')) {
    return whitespace.slice(2);
  }
  if (whitespace.startsWith(' ')) {
    return whitespace.slice(1);
  }
  return null;
}

function whitespaceChange(line: Line, next: string): ChangeSpec | null {
  const current = leadingWhitespace(line.text);
  if (current === next) {
    return null;
  }
  // Touch only the differing tail so the caret mapping stays predictable.
  let shared = 0;
  while (shared < current.length && shared < next.length && current[shared] === next[shared]) {
    shared++;
  }
  return { from: line.from + shared, to: line.from + current.length, insert: next.slice(shared) };
}

// Renumber every ordered list (in the post-shift document) that holds a
// moved item or an item of a list a moved item left. A list headed by a
// moved item starts at 1; a list headed by a former follower inherits the
// start number of the list it came from; otherwise the head keeps its number.
// With `keepRepeated` (paste), a list whose untouched items (or, with none
// untouched, all items) carry one number ("1. 1. 1.") keeps that number.
export function renumberChanges(
  state: EditorState,
  movedLines: Set<number>,
  touchedLines: Set<number>,
  oldStartByLine: Map<number, number>,
  { keepRepeated = false } = {}
): ChangeSpec[] {
  const tree = fullTree(state);
  const lists = new Map<number, SyntaxNode>();
  for (const number of touchedLines) {
    const item = listItemOnLine(tree, state.doc.line(number));
    const list = item?.parent;
    if (list?.name === 'OrderedList' && !lists.has(list.from)) {
      lists.set(list.from, list);
    }
  }

  const changes: ChangeSpec[] = [];
  for (const list of lists.values()) {
    const items = listItems(list);
    const head = orderedNumber(state, items[0]);
    if (!head) {
      continue;
    }
    const headLine = lineNumberOf(state, items[0]);
    const start = movedLines.has(headLine) ? 1 : oldStartByLine.get(headLine) ?? head.value;
    let repeated: number | undefined;
    if (keepRepeated) {
      const untouched = items.filter(item => !touchedLines.has(lineNumberOf(state, item)));
      const kept = (untouched.length ? untouched : items).map(item => orderedNumber(state, item)?.value);
      if (kept.length > 1 && kept.every(value => value === kept[0])) repeated = kept[0];
    }
    items.forEach((item, index) => {
      const current = orderedNumber(state, item);
      const expected = repeated ?? start + index;
      if (current && current.value !== expected) {
        changes.push({ from: current.from, to: current.to, insert: String(expected) });
      }
    });
  }
  return changes;
}

/**
 * Build the transaction that nests (indent) or un-nests (outdent) the list
 * items touched by the main selection. Returns null when the selection holds
 * no list line; returns an empty array when there is nothing to move (e.g.
 * Shift-Tab on a flush top-level item).
 */
export function listShiftTransaction(
  state: EditorState,
  direction: ListShiftDirection
): TransactionSpec[] | null {
  const { start, end } = selectedLineNumbers(state);
  const tree = fullTree(state);

  const candidates: SyntaxNode[] = [];
  const legacyLines: Line[] = [];
  for (let number = start; number <= end; number++) {
    const line = state.doc.line(number);
    if (!LIST_LINE.test(line.text)) {
      continue;
    }
    const item = listItemOnLine(tree, line);
    if (item) {
      candidates.push(item);
    } else {
      legacyLines.push(line);
    }
  }
  if (!candidates.length && !legacyLines.length) {
    return null;
  }

  // Selected items nested inside another selected item move with it.
  const roots = candidates.filter((item) => !candidates.some((other) => other !== item && isInside(item, other)));

  const deltas = new Map<number, { delta: number; restructures: boolean }>();
  const nextIndent = new Map<number, string>();
  const movedLines = new Set<number>();
  const touchedLines = new Set<number>();
  const oldStartByLine = new Map<number, number>();

  for (const item of roots) {
    const useTabs = listUsesTabs(state, item);
    const column = markerColumn(state, item);
    const parent = parentItem(item);
    // Only a change of parent restructures the lists (and so renumbers).
    let restructures = false;
    let delta: number;

    if (direction === 'indent') {
      const previous = previousItem(item);
      if (previous && deltas.has(previous.from)) {
        // Consecutive selected siblings move together with the first one.
        ({ delta, restructures } = deltas.get(previous.from)!);
      } else if (previous) {
        const target = nestedColumn(state, previous);
        const aligned = useTabs && !isListNode(previous.lastChild)
          ? Math.ceil(target / TAB_WIDTH) * TAB_WIDTH
          : target;
        delta = aligned - column;
        restructures = true;
      } else {
        // First item of its list: nothing to nest under, so keep the
        // historical small indent rather than swallowing the key, capped
        // so the item never stops being a list item.
        const limit = (parent ? contentColumn(state, parent) : 0) + MAX_EXTRA_INDENT;
        const wanted = useTabs ? TAB_WIDTH - (column % TAB_WIDTH) : 2;
        delta = Math.max(0, Math.min(wanted, limit - column));
      }
    } else {
      delta = (parent ? markerColumn(state, parent) : 0) - column;
      restructures = !!parent;
    }
    deltas.set(item.from, { delta, restructures });
    if (delta === 0) {
      continue;
    }

    if (restructures) {
      movedLines.add(lineNumberOf(state, item));
      const list = item.parent!;
      const siblings = listItems(list);
      const oldStart = list.name === 'OrderedList' ? orderedNumber(state, siblings[0])?.value : undefined;
      for (const sibling of siblings) {
        const number = lineNumberOf(state, sibling);
        touchedLines.add(number);
        if (oldStart !== undefined) {
          oldStartByLine.set(number, oldStart);
        }
      }
    }

    const first = state.doc.lineAt(item.from).number;
    // Explicit multi-line selections still move the whole selected subtree.
    const last = start === end && isEmptyItem(state, item)
      ? first
      : state.doc.lineAt(item.to).number;
    for (let number = first; number <= last; number++) {
      const line = state.doc.line(number);
      if (!line.text.trim()) {
        continue;
      }
      const shifted = Math.max(0, columnAfter(leadingWhitespace(line.text)) + delta);
      nextIndent.set(number, indentString(shifted, useTabs));
    }
  }

  for (const line of legacyLines) {
    if (nextIndent.has(line.number)) {
      continue;
    }
    const next = legacyIndent(leadingWhitespace(line.text), direction);
    if (next !== null) {
      nextIndent.set(line.number, next);
    }
  }

  const changes: ChangeSpec[] = [];
  for (const [number, indent] of nextIndent) {
    const change = whitespaceChange(state.doc.line(number), indent);
    if (change) {
      changes.push(change);
    }
  }
  if (!changes.length) {
    return [];
  }

  const userEvent = direction === 'indent' ? 'indent.more' : 'indent.less';
  // Shifting only rewrites leading whitespace, so line numbers are stable
  // across the change and identify the same items in the new tree.
  const renumber = movedLines.size
    ? renumberChanges(state.update({ changes }).state, movedLines, touchedLines, oldStartByLine)
    : [];

  const specs: TransactionSpec[] = [{ changes, userEvent }];
  if (renumber.length) {
    specs.push({ changes: renumber, sequential: true });
  }
  return specs;
}

/**
 * True when the only cursor is a caret on a list line holding nothing but its
 * marker ("- ", "2. ", "- [ ] "), where Tab indents the item. Marker.app
 * reports it to Swift, which then lets Tab indent there even while Cotypist
 * (an autocomplete app that takes Tab to accept its suggestion) shows one.
 */
export function caretOnEmptyListItem(state: EditorState): boolean {
  const { ranges, main } = state.selection;
  return ranges.length === 1 && main.empty && EMPTY_LIST_LINE.test(state.doc.lineAt(main.head).text);
}
