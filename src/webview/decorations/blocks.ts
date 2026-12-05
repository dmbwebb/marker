import { EditorState, RangeSet } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { isCalloutBlockquote } from './callouts';
import { revealLines } from '../reveal';

const hiddenReplace = Decoration.replace({});
const codeBlockMark = Decoration.mark({ class: 'cm-md-codeblock' });
// A plain quote nested inside a callout keeps an inline mark: the callout
// already owns those lines' border and padding.
const blockquoteMark = Decoration.mark({ class: 'cm-md-blockquote' });
const quoteMarkerMark = Decoration.mark({ class: 'cm-md-quote-marker' });

// Plain blockquotes style whole lines, so the bar runs the full height of
// wrapped lines and every visual line starts at the same indent. Depth sets
// how many bars and how much indent the line gets (`> > nested`).
const blockquoteLineDecos = new Map<number, Decoration>();
function blockquoteLine(depth: number): Decoration {
  let deco = blockquoteLineDecos.get(depth);
  if (!deco) {
    deco = Decoration.line({
      class: 'cm-md-blockquote cm-md-blockquote-line',
      attributes: { style: `--md-quote-depth: ${depth}` },
    });
    blockquoteLineDecos.set(depth, deco);
  }
  return deco;
}

function insideCallout(state: EditorState, node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === 'Blockquote' && isCalloutBlockquote(state, p)) return true;
  }
  return false;
}
const hrMark = Decoration.mark({ class: 'cm-md-hr' });

function linesOverlapRange(
  state: EditorState,
  selFromLine: number,
  selToLine: number,
  from: number,
  to: number
): boolean {
  const fromLine = state.doc.lineAt(from).number;
  const toLine = state.doc.lineAt(to).number;
  return selToLine >= fromLine && selFromLine <= toLine;
}

export function getBlockDecorations(state: EditorState): DecorationSet {
  const tree = syntaxTree(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];
  // Use the selection's full line range (not just `head`) so reversed
  // selections behave identically to forward ones and multi-line selections
  // reveal markers on every line they cover.
  const { from: selFromLine, to: selToLine } = revealLines(state);
  // Line number → how many plain blockquotes contain it.
  const quoteDepth = new Map<number, number>();

  tree.iterate({
    enter(node) {
      // Fenced code blocks
      if (node.name === 'FencedCode') {
        // Skip mermaid blocks — handled entirely by the mermaid StateField
        const infoNode = node.node.getChild('CodeInfo');
        if (infoNode) {
          const infoText = state.doc.sliceString(infoNode.from, infoNode.to).trim();
          if (infoText.toLowerCase() === 'mermaid') return false;
        }

        const cursorInside = linesOverlapRange(state, selFromLine, selToLine, node.from, node.to);

        // Style the entire code block
        decorations.push({
          from: node.from,
          to: node.to,
          decoration: codeBlockMark,
        });

        if (!cursorInside) {
          // Find and hide the opening fence line (```lang)
          const firstLine = state.doc.lineAt(node.from);
          decorations.push({
            from: firstLine.from,
            to: firstLine.to,
            decoration: hiddenReplace,
          });

          // Find and hide the closing fence line (```)
          const lastLine = state.doc.lineAt(node.to);
          if (lastLine.number !== firstLine.number) {
            decorations.push({
              from: lastLine.from,
              to: lastLine.to,
              decoration: hiddenReplace,
            });
          }
        }
      }

      // Blockquotes
      if (node.name === 'Blockquote') {
        // Callout blockquotes ("> [!type] ...") are styled entirely by
        // callouts.ts — blockquoteMark would fight the callout chrome.
        // QuoteMark hiding below still applies to callout lines.
        if (!isCalloutBlockquote(state, node)) {
          if (insideCallout(state, node.node)) {
            decorations.push({ from: node.from, to: node.to, decoration: blockquoteMark });
          } else {
            const first = state.doc.lineAt(node.from).number;
            const last = state.doc.lineAt(node.to).number;
            for (let n = first; n <= last; n++) {
              quoteDepth.set(n, (quoteDepth.get(n) ?? 0) + 1);
            }
          }
        }
      }

      // Quote marks (the > character). When hidden, the one space after it
      // goes too, so the first line starts where the wrapped lines do.
      if (node.name === 'QuoteMark') {
        const line = state.doc.lineAt(node.from);
        const onSelectedLine = line.number >= selFromLine && line.number <= selToLine;
        const to =
          !onSelectedLine && state.doc.sliceString(node.to, node.to + 1) === ' '
            ? node.to + 1
            : node.to;
        decorations.push({
          from: node.from,
          to,
          decoration: onSelectedLine ? quoteMarkerMark : hiddenReplace,
        });
      }

      // Horizontal rules (---, ***, ___)
      if (node.name === 'HorizontalRule') {
        const line = state.doc.lineAt(node.from).number;
        if (line >= selFromLine && line <= selToLine) return;
        decorations.push({
          from: node.from,
          to: node.to,
          decoration: hrMark,
        });
      }
    },
  });

  for (const [n, depth] of quoteDepth) {
    const from = state.doc.line(n).from;
    decorations.push({ from, to: from, decoration: blockquoteLine(depth) });
  }

  // Let CodeMirror sort by from + startSide: a replace and a mark can share a
  // start (an unclosed fence on the last line), and a manual sort by from/to
  // puts them in the wrong order and throws.
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
