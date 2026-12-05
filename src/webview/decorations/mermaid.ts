import { EditorState, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { getCachedMermaid, hasCachedMermaid, renderMermaid } from '../mermaid-renderer';
import { revealChanged, revealSelection } from '../reveal';

const FULL_PARSE_TIMEOUT_MS = 100;

// StateEffect dispatched after an async mermaid render completes,
// triggering a decoration rebuild so the placeholder is replaced with the SVG.
const mermaidRendered = StateEffect.define<null>();

// --- Widget ---

class MermaidWidget extends WidgetType {
  readonly hasCached: boolean;

  constructor(readonly source: string) {
    super();
    this.hasCached = hasCachedMermaid(source);
  }

  eq(other: MermaidWidget): boolean {
    return this.source === other.source && this.hasCached === other.hasCached;
  }

  toDOM(view: EditorView): HTMLElement {
    const div = document.createElement('div');
    div.className = 'cm-md-mermaid-display';

    const cached = getCachedMermaid(this.source);
    if (cached !== undefined) {
      div.innerHTML = cached;
    } else {
      // Show placeholder and kick off async render
      div.innerHTML = '<span class="cm-md-mermaid-loading">Rendering diagram...</span>';
      renderMermaid(this.source).then(() => {
        // Dispatch effect to trigger decoration rebuild. The editor may have
        // been destroyed (e.g. the Mac app loaded a different file) while the
        // async render was in flight — dispatching on a dead view throws, so
        // guard it.
        try {
          view.dispatch({ effects: mermaidRendered.of(null) });
        } catch {
          /* view destroyed before render completed */
        }
      });
    }

    return div;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// --- Block detection ---

export interface MermaidBlock {
  from: number;
  to: number;
  source: string;
}

/**
 * Find all ```mermaid fenced code blocks in the document.
 * Walks the Lezer syntax tree looking for FencedCode nodes
 * whose CodeInfo child text is "mermaid" (case-insensitive).
 */
export function findMermaidBlocks(state: EditorState): MermaidBlock[] {
  // Whole-document scan in a StateField — use ensureSyntaxTree so mermaid
  // blocks below the eagerly-parsed region are not missed in long files.
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);
  const blocks: MermaidBlock[] = [];

  tree.iterate({
    enter(node) {
      if (node.name !== 'FencedCode') return;

      const infoNode = node.node.getChild('CodeInfo');
      if (!infoNode) return;

      const infoText = state.doc.sliceString(infoNode.from, infoNode.to).trim();
      if (infoText.toLowerCase() !== 'mermaid') return;

      // In a list item or blockquote the code is one CodeText per line (the
      // indent and `>` marks sit between them), so join them all.
      const source = node.node.getChildren('CodeText')
        .map((code) => state.doc.sliceString(code.from, code.to).replace(/\n$/, ''))
        .join('\n')
        .trim();
      if (!source) return;

      blocks.push({
        from: node.from,
        to: node.to,
        source,
      });
    },
  });

  return blocks;
}

// --- Cursor helper ---

function isCursorOnLines(state: EditorState, from: number, to: number): boolean {
  const sel = revealSelection(state);
  // Only an empty caret reveals the raw block. A range/drag selection must keep
  // the diagram rendered (same rule as display math) to avoid layout flicker
  // while the user drags a selection across or past the block.
  if (!sel || !sel.empty) {
    return false;
  }
  const cursorLine = state.doc.lineAt(sel.head).number;
  const fromLine = state.doc.lineAt(from).number;
  const toLine = state.doc.lineAt(to).number;
  return cursorLine >= fromLine && cursorLine <= toLine;
}

// --- StateField ---

export function buildMermaidDecorations(state: EditorState): DecorationSet {
  const blocks = findMermaidBlocks(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];

  for (const block of blocks) {
    const cursorInside = isCursorOnLines(state, block.from, block.to);

    if (!cursorInside) {
      decorations.push({
        from: block.from,
        to: block.to,
        decoration: Decoration.replace({
          widget: new MermaidWidget(block.source),
          block: true,
        }),
      });
    }
  }

  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
  return RangeSet.of(decorations.map((d) => d.decoration.range(d.from, d.to)));
}

export const mermaidDecorationField = StateField.define<DecorationSet>({
  create(state) {
    return buildMermaidDecorations(state);
  },
  update(value, tr) {
    if (tr.docChanged || tr.selection || revealChanged(tr)) {
      return buildMermaidDecorations(tr.state);
    }
    // Rebuild when async render completes
    for (const effect of tr.effects) {
      if (effect.is(mermaidRendered)) {
        return buildMermaidDecorations(tr.state);
      }
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
