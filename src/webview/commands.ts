import { EditorState, EditorSelection, type Extension } from '@codemirror/state';
import { EditorView, keymap, type KeyBinding } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
// Circular with core.ts (which imports this module) — safe: only a hoisted
// function declaration is used, and only at runtime, never at module eval.
import { encodeLinkDestination } from './core';
import { resolveAutolinkUrl } from './decorations/links';
import { sanitizeUrl } from './sanitize-url';
import { listShiftTransaction } from './list-indent';
import { linkModifiers, type OpenLinkHandler } from './link-popup';

const orderedListPrefixPattern = /^\d+\.\s/;
const bulletListPrefixPattern = /^[-*+]\s/;

// Cmd+Click to open links
export function findLinkUrlAtPos(state: EditorState, pos: number): string | null {
  const tree = syntaxTree(state);
  let url: string | null = null;
  tree.iterate({
    from: pos,
    to: pos,
    enter(node) {
      if (node.name === 'Link') {
        // Read the Lezer URL child rather than a regex — a non-greedy
        // `\(.*?\)` truncates URLs that legitimately contain a ')' (e.g.
        // Wikipedia "..._(disambiguation)" links).
        const urlNode = node.node.getChild('URL');
        if (urlNode) {
          const rawUrl = state.doc.sliceString(urlNode.from, urlNode.to);
          url = sanitizeUrl(rawUrl) === '#' ? null : rawUrl;
        }
      } else if (node.name === 'Autolink') {
        // <https://x.com> — CommonMark angle autolink. The URL child excludes
        // the <> delimiters; it may carry any scheme, so resolveAutolinkUrl
        // sanitizes (javascript:/data:/vbscript: → null).
        const urlNode = node.node.getChild('URL');
        if (urlNode) {
          url = resolveAutolinkUrl(state.doc.sliceString(urlNode.from, urlNode.to));
        }
      } else if (node.name === 'URL') {
        // Bare GFM autolink (https://…, www.…, a@b.com). The node text lacks a
        // scheme for www./email forms — resolveAutolinkUrl prepends https:// /
        // mailto:. Skip URL nodes anywhere inside Link/Image (the Link branch
        // above already resolves those — pos may be on a label whose autolinked
        // URL sits nested in emphasis/strikethrough wrappers) and inside
        // Autolink (handled by the Autolink branch). Walk all ancestors, not
        // just the direct parent; URL children of LinkReference definitions
        // have no such ancestor and stay resolvable.
        for (let p = node.node.parent; p; p = p.parent) {
          if (p.name === 'Link' || p.name === 'Image' || p.name === 'Autolink') {
            return;
          }
        }
        url = resolveAutolinkUrl(state.doc.sliceString(node.from, node.to));
      }
    },
  });
  return url;
}

/**
 * Creates a Cmd+Click handler that opens links.
 * @param openUrl callback to open the URL (differs between VS Code webview and standalone)
 */
export function cmdClickExtension(openUrl: OpenLinkHandler): Extension {
  return EditorView.domEventHandlers({
    click(event, view) {
      if (!(event.metaKey || event.ctrlKey)) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      const url = findLinkUrlAtPos(view.state, pos);
      if (!url) return false;
      openUrl(url, linkModifiers(event));
      event.preventDefault();
      return true;
    },
  });
}

/**
 * The main selection as inline formatting should treat it: without the line
 * breaks a triple-click (or a drag to the next line's start) takes along, which
 * would otherwise land a closing marker on the next line and merge paragraphs.
 */
export function inlineSelectionRange(state: EditorState): { from: number; to: number } {
  const { from } = state.selection.main;
  let { to } = state.selection.main;
  while (to > from && state.doc.sliceString(to - 1, to) === '\n') to--;
  return { from, to };
}

// The inline node each toggled marker opens and closes.
const MARKED_NODES: Record<string, string> = {
  '**': 'StrongEmphasis',
  '*': 'Emphasis',
  '~~': 'Strikethrough',
  '==': 'Highlight',
};

/**
 * Whether the selection is exactly one span this marker formats, delimiters
 * included (a triple-click or a drag over hidden markers selects them), so the
 * toggle should unwrap it rather than wrap it again.
 */
function selectsMarkedSpan(state: EditorState, from: number, to: number, marker: string): boolean {
  const name = MARKED_NODES[marker];
  if (!name || to - from <= 2 * marker.length) return false;
  if (state.sliceDoc(from, from + marker.length) !== marker || state.sliceDoc(to - marker.length, to) !== marker) {
    return false;
  }
  let found = false;
  syntaxTree(state).iterate({
    from, to,
    enter(node) {
      if (found) return false;
      if (node.from === from && node.to === to && node.name === name) found = true;
    },
  });
  return found;
}

function unwrapSelectedSpan(view: EditorView, from: number, to: number, markerLength: number): boolean {
  view.dispatch({
    changes: [
      { from, to: from + markerLength, insert: '' },
      { from: to - markerLength, to, insert: '' },
    ],
    selection: EditorSelection.range(from, to - 2 * markerLength),
  });
  return true;
}

// Keyboard shortcuts for formatting
function toggleSurroundingMarkers(view: EditorView, marker: string): boolean {
  const { state } = view;
  const { from, to } = inlineSelectionRange(state);
  const markerLength = marker.length;

  if (selectsMarkedSpan(state, from, to, marker)) {
    return unwrapSelectedSpan(view, from, to, markerLength);
  }

  if (from >= markerLength && to <= state.doc.length) {
    const before = state.doc.sliceString(from - markerLength, from);
    const after = state.doc.sliceString(to, to + markerLength);
    if (before === marker && after === marker) {
      view.dispatch({
        changes: [
          { from: from - markerLength, to: from, insert: '' },
          { from: to, to: to + markerLength, insert: '' },
        ],
        selection: EditorSelection.range(from - markerLength, to - markerLength),
      });
      return true;
    }
  }

  view.dispatch({
    changes: [
      { from, insert: marker },
      { from: to, insert: marker },
    ],
    selection: EditorSelection.range(from + markerLength, to + markerLength),
  });
  return true;
}

export function toggleBold(view: EditorView): boolean {
  return toggleSurroundingMarkers(view, '**');
}

export function toggleStrikethrough(view: EditorView): boolean {
  return toggleSurroundingMarkers(view, '~~');
}

export function toggleHighlight(view: EditorView): boolean {
  return toggleSurroundingMarkers(view, '==');
}

const bareUrlPattern = /^https?:\/\/\S+$/;

export function insertLink(view: EditorView): boolean {
  const { state } = view;
  const { from, to } = inlineSelectionRange(state);

  if (from === to) {
    // No selection — insert empty link with caret inside the brackets
    view.dispatch({
      changes: { from, insert: '[]()' },
      selection: EditorSelection.cursor(from + 1),
    });
    return true;
  }

  const selected = state.doc.sliceString(from, to);
  if (bareUrlPattern.test(selected)) {
    // Selection is a bare URL — use it as the target, caret inside the brackets
    view.dispatch({
      changes: { from, to, insert: `[](${encodeLinkDestination(selected)})` },
      selection: EditorSelection.cursor(from + 1),
    });
    return true;
  }

  // Selection is link text — wrap it, caret inside the parens
  view.dispatch({
    changes: [
      { from, insert: '[' },
      { from: to, insert: ']()' },
    ],
    selection: EditorSelection.cursor(to + 3),
  });
  return true;
}

function asteriskRun(state: EditorState, pos: number, step: -1 | 1): number {
  let count = 0;
  for (let at = step < 0 ? pos - 1 : pos; at >= 0 && at < state.doc.length; at += step) {
    if (state.doc.sliceString(at, at + 1) !== '*') break;
    count++;
  }
  return count;
}

/**
 * Whether the selection sits directly inside italic asterisks: one on each
 * side (`*a*`), or three (`***a***`, bold italic). Two is bold only.
 */
function hasItalicAsteriskMarkers(state: EditorState, from: number, to: number): boolean {
  const before = asteriskRun(state, from, -1);
  const after = asteriskRun(state, to, 1);
  return before % 2 === 1 && after % 2 === 1;
}

export function toggleItalic(view: EditorView): boolean {
  const { state } = view;
  const { from, to } = inlineSelectionRange(state);

  if (selectsMarkedSpan(state, from, to, '*')) {
    return unwrapSelectedSpan(view, from, to, 1);
  }

  if (hasItalicAsteriskMarkers(state, from, to)) {
    view.dispatch({
      changes: [
        { from: from - 1, to: from, insert: '' },
        { from: to, to: to + 1, insert: '' },
      ],
      selection: EditorSelection.range(from - 1, to - 1),
    });
    return true;
  }

  view.dispatch({
    changes: [
      { from, insert: '*' },
      { from: to, insert: '*' },
    ],
    selection: EditorSelection.range(from + 1, to + 1),
  });
  return true;
}

function lineIndentLength(text: string): number {
  return text.length - text.trimStart().length;
}

function lineHasPrefix(text: string, prefix: string, isOrdered: boolean): boolean {
  const trimmed = text.trimStart();

  if (isOrdered) {
    return orderedListPrefixPattern.test(trimmed);
  }

  return trimmed.startsWith(`${prefix} `);
}

function existingListPrefixLength(trimmedText: string): number {
  const orderedMatch = trimmedText.match(orderedListPrefixPattern);
  if (orderedMatch) {
    return orderedMatch[0].length;
  }

  const bulletMatch = trimmedText.match(bulletListPrefixPattern);
  return bulletMatch ? bulletMatch[0].length : 0;
}

export function toggleLinePrefix(view: EditorView, prefix: string, isOrdered: boolean): boolean {
  const { state } = view;
  const { start, end } = getSelectedLineRange(state);
  const startLine = state.doc.line(start);
  const endLine = state.doc.line(end);

  const changes: { from: number; to: number; insert: string }[] = [];
  let allHavePrefix = true;

  // Blank lines between paragraphs (or a loose list's items) are not items:
  // leave them alone, unless they are all there is (starting a list there).
  const allLineNumbers: number[] = [];
  for (let lineNum = startLine.number; lineNum <= endLine.number; lineNum++) allLineNumbers.push(lineNum);
  const filledLineNumbers = allLineNumbers.filter(lineNum => state.doc.line(lineNum).text.trim());
  const lineNumbers = filledLineNumbers.length ? filledLineNumbers : allLineNumbers;

  for (const lineNum of lineNumbers) {
    const line = state.doc.line(lineNum);
    if (!lineHasPrefix(line.text, prefix, isOrdered)) {
      allHavePrefix = false;
      break;
    }
  }

  if (allHavePrefix) {
    for (const lineNum of [...lineNumbers].reverse()) {
      const line = state.doc.line(lineNum);
      const indent = lineIndentLength(line.text);
      if (isOrdered) {
        const match = line.text.trimStart().match(orderedListPrefixPattern);
        if (match) {
          changes.push({ from: line.from + indent, to: line.from + indent + match[0].length, insert: '' });
        }
      } else {
        changes.push({ from: line.from + indent, to: line.from + indent + prefix.length + 1, insert: '' });
      }
    }
  } else {
    for (let index = lineNumbers.length - 1; index >= 0; index--) {
      const line = state.doc.line(lineNumbers[index]);
      const indent = lineIndentLength(line.text);
      const trimmed = line.text.trimStart();
      const existingLen = existingListPrefixLength(trimmed);

      const newPrefix = isOrdered
        ? `${index + 1}. `
        : `${prefix} `;
      changes.push({ from: line.from + indent, to: line.from + indent + existingLen, insert: newPrefix });
    }
  }

  // A caret at the line start would otherwise stay before the new marker,
  // and typing there lands outside the item (`x- `).
  dispatchPrefixChanges(view, changes);
  return true;
}

/**
 * Applies line-prefix changes with the selection kept in the text: a caret
 * in or at the edge of a replaced prefix (an empty line's start included)
 * lands after the new prefix, never before it.
 */
export function dispatchPrefixChanges(view: EditorView, changes: { from: number; to: number; insert: string }[], userEvent?: string): void {
  const { state } = view;
  const changeSet = state.changes(changes);
  const map = (pos: number): number => {
    const prefix = changes.find(change => pos >= change.from && pos <= change.to);
    return changeSet.mapPos(prefix ? prefix.to : pos, 1);
  };
  const ranges = state.selection.ranges.map(range => EditorSelection.range(map(range.anchor), map(range.head)));
  view.dispatch({ changes: changeSet, selection: EditorSelection.create(ranges, state.selection.mainIndex), userEvent });
}

export function toggleInlineMath(view: EditorView): boolean {
  return toggleSurroundingMarkers(view, '$');
}

export function setHeading(view: EditorView, level: number): boolean {
  const { state } = view;
  const { start, end } = getSelectedLineRange(state);
  const startLine = state.doc.line(start);
  const endLine = state.doc.line(end);
  const prefix = '#'.repeat(level) + ' ';

  const changes: { from: number; to: number; insert: string }[] = [];

  for (let lineNum = endLine.number; lineNum >= startLine.number; lineNum--) {
    const line = state.doc.line(lineNum);
    const headingMatch = line.text.match(/^(#{1,6})\s/);

    if (headingMatch) {
      if (headingMatch[1].length === level) {
        // Same level — toggle off (remove heading prefix)
        changes.push({ from: line.from, to: line.from + headingMatch[0].length, insert: '' });
      } else {
        // Different level — replace
        changes.push({ from: line.from, to: line.from + headingMatch[0].length, insert: prefix });
      }
    } else {
      // No heading — add prefix
      changes.push({ from: line.from, to: line.from, insert: prefix });
    }
  }

  // The caret keeps its place in the text; one at a line's start (an empty
  // line, ready to type the heading) lands after the new marker.
  dispatchPrefixChanges(view, changes);
  return true;
}

function getSelectedLineRange(state: EditorState): { start: number; end: number } {
  const { from, to } = state.selection.main;
  let endPos = to;
  if (from !== to) {
    const endLine = state.doc.lineAt(to);
    if (to === endLine.from && to > from) {
      endPos = to - 1;
    }
  }

  return {
    start: state.doc.lineAt(from).number,
    end: state.doc.lineAt(endPos).number,
  };
}

// Tab: nest the selected list items under the item above (see list-indent.ts).
// Consumes the key on any list line, even when there is nothing to nest
// under, so Tab never moves focus out of the editor mid-list.
export function indentListItem(view: EditorView): boolean {
  const specs = listShiftTransaction(view.state, 'indent');
  if (!specs) {
    return false;
  }
  if (specs.length) {
    view.dispatch(...specs);
  }
  return true;
}

// Shift-Tab: lift the selected list items to their parent's level.
export function outdentListItem(view: EditorView): boolean {
  const specs = listShiftTransaction(view.state, 'outdent');
  if (!specs?.length) {
    return false;
  }
  view.dispatch(...specs);
  return true;
}

export const formattingKeyBindings: KeyBinding[] = [
  { key: 'Tab', run: indentListItem },
  { key: 'Shift-Tab', run: outdentListItem },
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-Shift-x', run: toggleStrikethrough },
  { key: 'Mod-Shift-h', run: toggleHighlight },
  { key: 'Mod-k', run: insertLink },
  { key: 'Mod-Shift-e', run: toggleInlineMath },
  { key: 'Mod-.', run: (view) => toggleLinePrefix(view, '-', false) },
  { key: 'Mod-/', run: (view) => toggleLinePrefix(view, '', true) },
  { key: 'Alt-Mod-1', run: (view) => setHeading(view, 1) },
  { key: 'Alt-Mod-2', run: (view) => setHeading(view, 2) },
  { key: 'Alt-Mod-3', run: (view) => setHeading(view, 3) },
  { key: 'Alt-Mod-4', run: (view) => setHeading(view, 4) },
  { key: 'Alt-Mod-5', run: (view) => setHeading(view, 5) },
  { key: 'Alt-Mod-6', run: (view) => setHeading(view, 6) },
];

export const formattingKeymap = keymap.of(formattingKeyBindings);
