import { EditorState, RangeSet, StateField } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { revealSelection } from '../reveal';

const hiddenReplace = Decoration.replace({});
const boldMark = Decoration.mark({ class: 'cm-md-bold' });
const italicMark = Decoration.mark({ class: 'cm-md-italic' });
const codeMark = Decoration.mark({ class: 'cm-md-code' });
const strikethroughMark = Decoration.mark({ class: 'cm-md-strikethrough' });
const highlightMark = Decoration.mark({ class: 'cm-md-highlight' });

interface InlineElement {
  type: string;
  from: number;
  to: number;
  markerSize: number;
}

// CommonMark stops parsing the entire **phrase ** as bold after each space.
// Keep the last valid span styled only while its caret is at that trailing
// whitespace. This is an editing preview, never a more permissive Markdown
// parser: moving away, changing delimiters or adding a line ends the preview.
export const typingBoldField = StateField.define<InlineElement | null>({
  create: () => null,
  update(previous, tr) {
    const selection = tr.newSelection.main;
    if (!selection.empty || (tr.docChanged && !tr.isUserEvent('input') && !tr.isUserEvent('delete'))) return null;
    const candidates = previous ? [previous] : [];
    if (tr.docChanged && tr.isUserEvent('input')) {
      const head = tr.startState.selection.main.head;
      for (let node = syntaxTree(tr.startState).resolveInner(head, -1); node; node = node.parent!) {
        if (node.name === 'StrongEmphasis' && head >= node.from + 2 && head <= node.to - 2) {
          candidates.push({ type: 'bold', from: node.from, to: node.to, markerSize: 2 });
        }
      }
    }
    for (const candidate of candidates) {
      const from = tr.changes.mapPos(candidate.from, 1);
      const to = tr.changes.mapPos(candidate.to, -1);
      if (to - from < 5 || selection.head !== to - 2) continue;
      const marker = tr.newDoc.sliceString(from, from + 2);
      if (!['**', '__'].includes(marker) || tr.newDoc.sliceString(to - 2, to) !== marker) continue;
      const content = tr.newDoc.sliceString(from + 2, to - 2);
      if (/\S[ \t]+$/.test(content) && !content.includes('\n') && !content.includes(marker)) {
        return { ...candidate, from, to };
      }
    }
    return null;
  },
});

function findInlineElements(state: EditorState): InlineElement[] {
  const elements: InlineElement[] = [];
  const tree = syntaxTree(state);

  tree.iterate({
    enter(node) {
      switch (node.name) {
        case 'StrongEmphasis': {
          // **bold** or __bold__
          elements.push({
            type: 'bold',
            from: node.from,
            to: node.to,
            markerSize: 2,
          });
          break;
        }
        case 'Emphasis': {
          // *italic* or _italic_
          elements.push({
            type: 'italic',
            from: node.from,
            to: node.to,
            markerSize: 1,
          });
          break;
        }
        case 'InlineCode': {
          // `code`, or ``code with ` in it``: the marker is the whole run
          const mark = node.node.getChild('CodeMark');
          elements.push({
            type: 'code',
            from: node.from,
            to: node.to,
            markerSize: mark ? mark.to - mark.from : 1,
          });
          break;
        }
        case 'Strikethrough': {
          // ~~struck~~
          elements.push({
            type: 'strikethrough',
            from: node.from,
            to: node.to,
            markerSize: 2,
          });
          break;
        }
        case 'Highlight': {
          // ==highlighted== (custom extension, see highlight-extension.ts)
          elements.push({
            type: 'highlight',
            from: node.from,
            to: node.to,
            markerSize: 2,
          });
          break;
        }
        case 'Escape': {
          // Backslash-escaped punctuation, e.g. \$ should render as $.
          elements.push({
            type: 'escape',
            from: node.from,
            to: node.to,
            markerSize: 1,
          });
          break;
        }
      }
    },
  });

  return elements;
}

function isCursorInElement(state: EditorState, element: InlineElement): boolean {
  const { from, to } = element;
  const sel = revealSelection(state);
  if (!sel) return false;
  // Cursor is "in" the element if it's anywhere from the opening marker to the closing marker
  if (sel.empty) {
    return sel.from >= from && sel.to <= to;
  }
  // A non-empty selection reveals any element it touches (Obsidian-style), so
  // markers don't flip hidden mid-drag when the selection grows past the span.
  // Inclusive bounds match the cursor-at-boundary behavior above.
  return sel.from <= to && sel.to >= from;
}

function getStyleMark(type: string): Decoration {
  switch (type) {
    case 'bold':
      return boldMark;
    case 'italic':
      return italicMark;
    case 'code':
      return codeMark;
    case 'strikethrough':
      return strikethroughMark;
    case 'highlight':
      return highlightMark;
    default:
      return boldMark;
  }
}

export function getInlineDecorations(state: EditorState): DecorationSet {
  const elements = findInlineElements(state);
  const typingBold = state.field(typingBoldField, false);
  if (typingBold && isCursorInElement(state, typingBold) &&
      !elements.some(el => el.type === 'bold' && el.from === typingBold.from && el.to === typingBold.to)) {
    elements.push(typingBold);
  }
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];

  for (const el of elements) {
    const cursorInside = isCursorInElement(state, el);

    if (el.type === 'escape') {
      if (!cursorInside && el.from + el.markerSize < el.to) {
        decorations.push({
          from: el.from,
          to: el.from + el.markerSize,
          decoration: hiddenReplace,
        });
      }
      continue;
    }

    const contentFrom = el.from + el.markerSize;
    const contentTo = el.to - el.markerSize;

    // Always style the content
    if (contentFrom < contentTo) {
      decorations.push({
        from: contentFrom,
        to: contentTo,
        decoration: getStyleMark(el.type),
      });
    }

    // Hide markers only when cursor is NOT inside this element
    if (!cursorInside) {
      // Opening marker
      decorations.push({
        from: el.from,
        to: el.from + el.markerSize,
        decoration: hiddenReplace,
      });
      // Closing marker
      decorations.push({
        from: el.to - el.markerSize,
        to: el.to,
        decoration: hiddenReplace,
      });
    }
  }

  // Let CodeMirror sort by from + startSide (a manual from/to sort misses it).
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
