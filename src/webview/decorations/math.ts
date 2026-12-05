import { EditorState, RangeSet, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { renderMath } from '../math-renderer';
import { revealChanged, revealSelection } from '../reveal';

const FULL_PARSE_TIMEOUT_MS = 100;

// --- Widget classes ---

class InlineMathWidget extends WidgetType {
  constructor(readonly latex: string) {
    super();
  }

  eq(other: InlineMathWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-md-math-inline';
    span.innerHTML = renderMath(this.latex, false);
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class DisplayMathWidget extends WidgetType {
  constructor(readonly latex: string) {
    super();
  }

  eq(other: DisplayMathWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(): HTMLElement {
    const div = document.createElement('div');
    div.className = 'cm-md-math-display';
    div.innerHTML = renderMath(this.latex, true);
    return div;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// --- Math detection ---

interface MathSpan {
  from: number;
  to: number;
  latex: string;
  display: boolean;
}

/**
 * Collect ranges that are inside code blocks or inline code in the syntax tree,
 * so we can skip $ signs that appear there.
 */
function getCodeRanges(state: EditorState): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  // Use ensureSyntaxTree so code spans far down a long document are seen — a
  // bare syntaxTree() only reflects the eagerly-parsed region, letting `$`
  // signs inside not-yet-parsed code blocks incorrectly start math.
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);
  tree.iterate({
    enter(node) {
      if (node.name === 'FencedCode' || node.name === 'InlineCode' || node.name === 'CodeBlock') {
        ranges.push({ from: node.from, to: node.to });
      }
    },
  });
  return ranges;
}

function overlapsCodeRange(from: number, to: number, codeRanges: { from: number; to: number }[]): boolean {
  return codeRanges.some((r) => from < r.to && to > r.from);
}

/**
 * Display math opening on a blockquote or callout line (`> $$`) repeats the
 * quote marks on every line; they are Markdown, not LaTeX.
 */
function stripQuoteMarks(doc: string, from: number, body: string): string {
  const prefix = doc.slice(doc.lastIndexOf('\n', from - 1) + 1, from);
  if (!/^[ \t]*(?:>[ \t]?)+$/.test(prefix)) return body;
  const depth = prefix.split('>').length - 1;
  const marks = new RegExp(`^(?:[ \\t]*>[ \\t]?){0,${depth}}`);
  return body.split('\n').map((line, i) => (i === 0 ? line : line.replace(marks, ''))).join('\n');
}

/**
 * Find all inline math ($...$) and display math ($$...$$) in the document.
 * Skips math inside code blocks/inline code.
 */
export function findMathSpans(state: EditorState): MathSpan[] {
  const doc = state.doc.toString();
  const codeRanges = getCodeRanges(state);
  const spans: MathSpan[] = [];

  // First pass: find display math ($$...$$) — greedy on $$ markers
  // Display math can be multi-line. We look for $$ ... $$ where the opening $$
  // is at the start of a line (possibly with whitespace) and closing $$ is also
  // on its own line.
  const displayRegex = /\$\$([\s\S]+?)\$\$/g;
  let match: RegExpExecArray | null;

  while ((match = displayRegex.exec(doc)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
    if (overlapsCodeRange(from, to, codeRanges)) {
      displayRegex.lastIndex = from + 1;
      continue;
    }

    const latex = stripQuoteMarks(doc, from, match[1]).trim();
    if (!latex) continue;

    spans.push({ from, to, latex, display: true });
  }

  // Second pass: find inline math ($...$) — skip positions covered by display math.
  // Pandoc delimiter rules avoid currency false-positives: the opening `$` must
  // be followed by a non-space, non-`$` character; the closing `$` must be
  // preceded by a non-space character and not be followed by a digit or `$`.
  // So "$5 and $10" / "$20,000 and $30,000" are left as plain text.
  const inlineRegex = /(?<![$\\])\$(?![\s$])((?:[^$\\]|\\.)+?)(?<=\S)\$(?![\d$])/g;

  while ((match = inlineRegex.exec(doc)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
    const latex = match[1];

    // Reject the candidate if it lands in code, overlaps a display-math span,
    // spans multiple lines, or is blank. In every rejection case, reset
    // lastIndex past the opening `$` so that `$` can still open a later span.
    const overlapsDisplay = spans.some(
      (s) => s.display && from < s.to && to > s.from
    );
    if (
      overlapsCodeRange(from, to, codeRanges) ||
      overlapsDisplay ||
      latex.includes('\n') ||
      !latex.trim()
    ) {
      inlineRegex.lastIndex = from + 1;
      continue;
    }

    spans.push({ from, to, latex, display: false });
  }

  // Sort by position
  spans.sort((a, b) => a.from - b.from);
  return spans;
}

// --- Cursor helpers ---

function isCursorInRange(state: EditorState, from: number, to: number): boolean {
  const sel = revealSelection(state);
  if (!sel) return false;
  if (sel.empty) {
    return sel.from >= from && sel.to <= to;
  }
  // A non-empty selection reveals any span it touches (Obsidian-style); see
  // inline.ts for the rationale. Inclusive bounds match cursor-at-boundary.
  return sel.from <= to && sel.to >= from;
}

function isCursorOnLines(state: EditorState, from: number, to: number): boolean {
  const sel = revealSelection(state);
  if (!sel || !sel.empty) {
    return false;
  }
  const cursorLine = state.doc.lineAt(sel.head).number;
  const fromLine = state.doc.lineAt(from).number;
  const toLine = state.doc.lineAt(to).number;
  return cursorLine >= fromLine && cursorLine <= toLine;
}

// --- Inline math decorations (for ViewPlugin) ---

export function getInlineMathDecorations(state: EditorState): DecorationSet {
  const spans = findMathSpans(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];

  for (const span of spans) {
    if (span.display) continue; // display math handled by StateField

    const cursorInside = isCursorInRange(state, span.from, span.to);

    if (!cursorInside) {
      // Replace entire $...$ with rendered widget
      decorations.push({
        from: span.from,
        to: span.to,
        decoration: Decoration.replace({
          widget: new InlineMathWidget(span.latex),
        }),
      });
    }
    // When cursor is inside, show raw LaTeX (no decoration)
  }

  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
  return RangeSet.of(decorations.map((d) => d.decoration.range(d.from, d.to)));
}

// --- Display math StateField ---

function buildDisplayMathDecorations(state: EditorState): DecorationSet {
  const spans = findMathSpans(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];

  for (const span of spans) {
    if (!span.display) continue; // inline math handled by ViewPlugin

    const cursorInside = isCursorOnLines(state, span.from, span.to);

    if (!cursorInside) {
      // Replace entire $$...$$ with rendered block widget
      decorations.push({
        from: span.from,
        to: span.to,
        decoration: Decoration.replace({
          widget: new DisplayMathWidget(span.latex),
          block: true,
        }),
      });
    }
  }

  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
  return RangeSet.of(decorations.map((d) => d.decoration.range(d.from, d.to)));
}

export { buildDisplayMathDecorations };

export const mathDisplayField = StateField.define<DecorationSet>({
  create(state) {
    return buildDisplayMathDecorations(state);
  },
  update(value, tr) {
    if (tr.docChanged || tr.selection || revealChanged(tr)) {
      return buildDisplayMathDecorations(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
