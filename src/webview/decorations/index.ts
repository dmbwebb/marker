import { EditorState, RangeSet } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { getInlineDecorations } from './inline';
import { getHeadingDecorations } from './headings';
import { baseUriField, getLinkDecorations } from './links';
import { getListDecorations } from './lists';
import { getBlockDecorations } from './blocks';
import { getCalloutDecorations } from './callouts';
import { getFrontmatterDecorations, getFrontmatterRange } from './frontmatter';
import { getInlineMathDecorations } from './math';
import { getArrowDecorations } from './arrows';
import { revealUpdate } from '../reveal';
// Table decorations use a separate StateField (not this ViewPlugin)
// because multi-line replace decorations aren't allowed from plugins.
// See tables.ts — tableDecorationField is added as a separate extension.
// Display math ($$...$$) also uses a StateField — see math.ts mathDisplayField.

function combineDecorations(state: EditorState): DecorationSet {
  const allSets = [
    getInlineDecorations(state),
    getHeadingDecorations(state),
    getLinkDecorations(state),
    getListDecorations(state),
    getBlockDecorations(state),
    getCalloutDecorations(state),
    getInlineMathDecorations(state),
    getArrowDecorations(state),
  ];

  // Frontmatter is raw line-based YAML display: Lezer mis-parses the block's
  // YAML as markdown (lists, headings, links, emphasis), so every other
  // module's decorations inside the block are suppressed. Frontmatter always
  // starts at doc position 0, so a from-bound check suffices.
  const fm = getFrontmatterRange(state);

  // Merge all decoration sets
  // Collect all decorations into a single sorted array
  const all: { from: number; to: number; value: Decoration }[] = [];

  for (const set of allSets) {
    const iter = set.iter();
    while (iter.value) {
      if (!fm || iter.from >= fm.to) {
        all.push({ from: iter.from, to: iter.to, value: iter.value });
      }
      iter.next();
    }
  }

  // Frontmatter's own decorations are exempt from the suppression filter.
  const fmIter = getFrontmatterDecorations(state).iter();
  while (fmIter.value) {
    all.push({ from: fmIter.from, to: fmIter.to, value: fmIter.value });
    fmIter.next();
  }

  return RangeSet.of(
    all.map((d) => d.value.range(d.from, d.to)),
    true // Let CodeMirror sort by from + startSide (manual sort misses startSide)
  );
}

export const wysiwygDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = combineDecorations(view.state);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || revealUpdate(update) ||
          syntaxTree(update.startState) !== syntaxTree(update.state) ||
          update.startState.field(baseUriField, false) !== update.state.field(baseUriField, false)) {
        this.decorations = combineDecorations(update.state);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

export { combineDecorations };
