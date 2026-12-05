import { EditorState, Range, RangeSet } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Decoration, DecorationSet, WidgetType } from '@codemirror/view';
import { getFrontmatterRange } from './frontmatter';
import { revealSelection } from '../reveal';

const FULL_PARSE_TIMEOUT_MS = 100;
const ARROW_SOURCE = '-->';

interface SourceRange {
  from: number;
  to: number;
}

const RAW_NODE_NAMES = new Set([
  'CodeBlock',
  'Comment',
  'CommentBlock',
  'Escape',
  'FencedCode',
  'HTMLBlock',
  'HTMLTag',
  'InlineCode',
  'ProcessingInstructionBlock',
  'URL',
]);

export class RightArrowWidget extends WidgetType {
  eq(other: RightArrowWidget): boolean {
    return other instanceof RightArrowWidget;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-md-arrow';
    span.textContent = '→';
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function getRawRanges(state: EditorState): SourceRange[] {
  const ranges: SourceRange[] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);

  tree.iterate({
    enter(node) {
      if (RAW_NODE_NAMES.has(node.name)) {
        ranges.push({ from: node.from, to: node.to });
        return false;
      }
    },
  });

  const frontmatter = getFrontmatterRange(state);
  if (frontmatter) ranges.push(frontmatter);

  return ranges;
}

function overlapsRange(from: number, to: number, ranges: SourceRange[]): boolean {
  return ranges.some((range) => from < range.to && to > range.from);
}

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  const selection = revealSelection(state);
  if (!selection) return false;
  if (selection.empty) {
    return selection.from >= from && selection.from <= to;
  }
  return selection.from <= to && selection.to >= from;
}

export function getArrowDecorations(state: EditorState): DecorationSet {
  const doc = state.doc.toString();
  if (!doc.includes(ARROW_SOURCE)) return Decoration.none;

  const rawRanges = getRawRanges(state);
  const decorations: Range<Decoration>[] = [];

  for (
    let from = doc.indexOf(ARROW_SOURCE);
    from !== -1;
    from = doc.indexOf(ARROW_SOURCE, from + ARROW_SOURCE.length)
  ) {
    const to = from + ARROW_SOURCE.length;
    if (overlapsRange(from, to, rawRanges) || selectionTouches(state, from, to)) continue;

    decorations.push(
      Decoration.replace({
        widget: new RightArrowWidget(),
      }).range(from, to)
    );
  }

  return RangeSet.of(decorations);
}
