/**
 * How selections look and what a triple click selects.
 *
 * CodeMirror's drawSelection draws whole wrapped lines from the content box's
 * edge, ignoring `.cm-content`'s own horizontal padding, so in Marker a
 * multi-line selection overhung the text by the padding on both sides: the
 * first line looked indented against the rest, and a selection ending at a
 * line start left a sliver on that line. This layer draws the same
 * rectangles clipped to the text column; the stock layer is hidden.
 *
 * Triple click selects the paragraph under the pointer (every line of it,
 * without its line break or a heading's `#` marks), so the caret does not
 * land on the next line and no hidden syntax is revealed.
 */
import { EditorSelection, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, RectangleMarker, layer, type ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { textColumn } from './text-column';

const selectionLayer = layer({
  above: false,
  class: 'cm-md-selectionLayer',
  update: (update: ViewUpdate) => update.docChanged || update.selectionSet || update.viewportChanged,
  markers(view: EditorView) {
    const ranges = view.state.selection.ranges.filter(r => !r.empty);
    if (ranges.length === 0) return [];
    const column = textColumn(view);
    // CodeMirror's text starts after the line's own padding (6px left, 2px right).
    const line = view.contentDOM.querySelector('.cm-line');
    const lineStyle = line ? getComputedStyle(line) : null;
    const linePadding = (side: 'paddingLeft' | 'paddingRight'): number =>
      lineStyle ? (parseFloat(lineStyle[side]) || 0) * view.scaleX : 0;
    const left = column.left + linePadding('paddingLeft');
    const right = column.right - linePadding('paddingRight');
    const markers: RectangleMarker[] = [];
    for (const range of ranges) {
      for (const marker of RectangleMarker.forRange(view, 'cm-selectionBackground', range)) {
        const from = Math.max(marker.left, left);
        const to = Math.min(marker.left + (marker.width ?? 0), right);
        // A rectangle wholly in the padding is the sliver before a line start.
        if (to - from < 1) continue;
        markers.push(new RectangleMarker('cm-selectionBackground', from, marker.top, to - from, marker.height));
      }
    }
    return markers;
  },
});

const HEADING = /^(ATXHeading[1-6]|SetextHeading[1-6])$/;

/** The text a triple click at `pos` selects: its paragraph, heading text or line. */
export function paragraphRange(state: EditorState, pos: number): { from: number; to: number } {
  const line = state.doc.lineAt(pos);
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Paragraph') return { from: node.from, to: node.to };
      if (HEADING.test(node.name)) {
        const marks = /^ {0,3}#{1,6}[ \t]+/.exec(line.text);
        const text = line.text.replace(/[ \t]+#+[ \t]*$/, '');
        const from = line.from + (marks ? marks[0].length : 0);
        return { from, to: Math.max(from, line.from + text.length) };
      }
    }
  }
  return { from: line.from, to: line.to };
}

const tripleClickSelectsParagraph = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.button !== 0 || event.detail < 3) return null;
  let start = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  let startSelection = view.state.selection;
  return {
    update(update) {
      if (!update.docChanged) return;
      start = update.changes.mapPos(start);
      startSelection = startSelection.map(update.changes);
    },
    get(current, extend, multiple) {
      const pos = view.posAtCoords({ x: current.clientX, y: current.clientY }, false);
      const a = paragraphRange(view.state, start);
      const b = paragraphRange(view.state, pos);
      const from = Math.min(a.from, b.from);
      const to = Math.max(a.to, b.to);
      // Dragging upward keeps the head at the top, as CodeMirror's own does.
      const range = pos < start ? EditorSelection.range(to, from) : EditorSelection.range(from, to);
      if (extend) return startSelection.replaceRange(startSelection.main.extend(range.from, range.to));
      if (multiple) return startSelection.addRange(range);
      return EditorSelection.create([range]);
    },
  };
});

export const selectionLook: Extension = [
  selectionLayer,
  tripleClickSelectsParagraph,
  EditorView.theme({ '.cm-selectionLayer': { display: 'none' } }),
];
