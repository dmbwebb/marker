import { EditorState, Prec, RangeSet, type Extension } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, RectangleMarker, layer, type ViewUpdate } from '@codemirror/view';
import { revealSelection } from '../reveal';

// YAML frontmatter rendering. Detection is intentionally line-based and
// ignores the syntax tree: Lezer has no frontmatter concept and mis-parses the
// block as HorizontalRule + SetextHeading (see the discovery tests in
// test/unit/decorations/frontmatter.test.ts).
//
// The grey box is drawn by `frontmatterBox`, a layer under the selection, not
// as a line background: drawSelection paints selections behind the text, so an
// opaque background on the lines hid every selection inside the block.

const hiddenReplace = Decoration.replace({});

const fmLine = Decoration.line({ class: 'cm-md-frontmatter-line' });
const fmLineFirst = Decoration.line({
  class: 'cm-md-frontmatter-line cm-md-frontmatter-first',
});
const fmLineLast = Decoration.line({
  class: 'cm-md-frontmatter-line cm-md-frontmatter-last',
});
const fmLineOnly = Decoration.line({
  class: 'cm-md-frontmatter-line cm-md-frontmatter-first cm-md-frontmatter-last',
});
// On the `---`/`...` lines in both states, so a delimiter line is the same
// height hidden or revealed and the document does not shift when the caret
// enters the block.
const fmDelimLine = Decoration.line({ class: 'cm-md-frontmatter-delim-line' });

const keyMark = Decoration.mark({ class: 'cm-md-frontmatter-key' });

// The closing delimiter must appear within the first 100 doc lines.
const MAX_SCAN_LINES = 100;
// `key:` at content-line start (leading indentation allowed for nested keys).
const KEY_RE = /^(\s*)([A-Za-z0-9_-]+)(:)/;

function trimTrailing(text: string): string {
  return text.replace(/\s+$/, '');
}

/**
 * Returns the frontmatter block range, or null if the doc has none.
 * `from` is always 0 (doc start); `to` is the end of the closing delimiter
 * line (the trailing newline is not included). Frontmatter exists when doc
 * line 1 is exactly `---` (trailing whitespace tolerated, leading not) and a
 * closing `---` or `...` line exists within the first 100 lines.
 */
export function getFrontmatterRange(state: EditorState): { from: number; to: number } | null {
  const doc = state.doc;
  if (doc.lines < 2) return null;
  if (trimTrailing(doc.line(1).text) !== '---') return null;

  const lastLine = Math.min(doc.lines, MAX_SCAN_LINES);
  for (let n = 2; n <= lastLine; n++) {
    const line = doc.line(n);
    const text = trimTrailing(line.text);
    if (text === '---' || text === '...') {
      return { from: 0, to: line.to };
    }
  }
  // No closing delimiter — a lone `---` is just a horizontal rule.
  return null;
}

/**
 * Selection-touch reveal with inclusive bounds, matching inline.ts: an empty
 * caret on any frontmatter line (delimiters included) or a non-empty
 * selection touching the block reveals the raw delimiters.
 */
function isRevealed(state: EditorState, range: { from: number; to: number }): boolean {
  const sel = revealSelection(state);
  return sel !== null && sel.from <= range.to && sel.to >= range.from;
}

/**
 * The line numbers the box covers: the YAML lines, plus the delimiter lines
 * while revealed (as a code block shows its fences inside its background).
 * Null when there is no frontmatter, or nothing to box (empty and hidden).
 */
export function frontmatterBoxLines(state: EditorState): { first: number; last: number } | null {
  const range = getFrontmatterRange(state);
  if (!range) return null;
  const close = state.doc.lineAt(range.to).number;
  if (isRevealed(state, range)) return { first: 1, last: close };
  return close > 2 ? { first: 2, last: close - 1 } : null;
}

const boxLayer = layer({
  above: false,
  class: 'cm-md-frontmatter-layer',
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged) return true;
    const before = frontmatterBoxLines(update.startState);
    const after = frontmatterBoxLines(update.state);
    return before?.first !== after?.first || before?.last !== after?.last;
  },
  markers(view: EditorView) {
    const lines = frontmatterBoxLines(view.state);
    if (!lines) return [];
    const doc = view.state.doc;
    const { from: visibleFrom, to: visibleTo } = view.viewport;
    const from = doc.line(lines.first).from;
    const to = doc.line(lines.last).from;
    if (from > visibleTo || to < visibleFrom) return [];
    const scroller = view.scrollDOM.getBoundingClientRect();
    const content = view.contentDOM.getBoundingClientRect();
    const style = getComputedStyle(view.contentDOM);
    const baseLeft = scroller.left - view.scrollDOM.scrollLeft * view.scaleX;
    const baseTop = scroller.top - view.scrollDOM.scrollTop * view.scaleY;
    const padLeft = (parseFloat(style.paddingLeft) || 0) * view.scaleX;
    const padRight = (parseFloat(style.paddingRight) || 0) * view.scaleX;
    // The text column, where the line backgrounds used to sit.
    const left = content.left - baseLeft + padLeft;
    const width = Math.max(0, content.width - padLeft - padRight);
    const docTop = view.documentTop - baseTop;
    const first = view.lineBlockAt(Math.max(from, visibleFrom));
    const last = view.lineBlockAt(Math.min(to, visibleTo));
    return [new RectangleMarker(
      'cm-md-frontmatter-box', left, docTop + first.top * view.scaleY,
      width, (last.bottom - first.top) * view.scaleY,
    )];
  },
});

/**
 * The frontmatter box. Prec.lowest puts the layer last in CodeMirror's layer
 * order, which stacks it under the selection and change-mark layers.
 */
export const frontmatterBox: Extension = Prec.lowest(boxLayer);

export function getFrontmatterDecorations(state: EditorState): DecorationSet {
  const range = getFrontmatterRange(state);
  if (!range) return Decoration.none;

  const doc = state.doc;
  const openLine = doc.line(1);
  const closeLine = doc.lineAt(range.to);

  const decorations: { from: number; to: number; decoration: Decoration }[] = [
    { from: openLine.from, to: openLine.from, decoration: fmDelimLine },
    { from: closeLine.from, to: closeLine.from, decoration: fmDelimLine },
  ];

  if (!isRevealed(state, range)) {
    // Full-line single-line replaces — plugin-safe (no line break replaced).
    decorations.push({ from: openLine.from, to: openLine.to, decoration: hiddenReplace });
    decorations.push({ from: closeLine.from, to: closeLine.to, decoration: hiddenReplace });
  }

  // Content lines keep their styling in both states so reveal doesn't flash.
  const firstContent = openLine.number + 1;
  const lastContent = closeLine.number - 1;
  for (let n = firstContent; n <= lastContent; n++) {
    const line = doc.line(n);

    let lineDeco = fmLine;
    if (n === firstContent && n === lastContent) lineDeco = fmLineOnly;
    else if (n === firstContent) lineDeco = fmLineFirst;
    else if (n === lastContent) lineDeco = fmLineLast;
    decorations.push({ from: line.from, to: line.from, decoration: lineDeco });

    const match = KEY_RE.exec(line.text);
    if (match) {
      const keyFrom = line.from + match[1].length;
      const keyTo = keyFrom + match[2].length + match[3].length; // key + colon
      decorations.push({ from: keyFrom, to: keyTo, decoration: keyMark });
    }
  }

  // Sorted=true so CodeMirror orders by from + startSide — line decorations
  // and key marks can share a `from`, and manual sort misses startSide.
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
