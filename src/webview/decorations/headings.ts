import { EditorState, RangeSet } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { revealLines } from '../reveal';

const hiddenReplace = Decoration.replace({});

const headingLineDecorations: Record<number, Decoration> = {};
for (let i = 1; i <= 6; i++) {
  headingLineDecorations[i] = Decoration.line({ class: `cm-md-h${i}` });
}

// Map ATX heading node names to levels
const headingLevels: Record<string, number> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
};

export function getHeadingDecorations(state: EditorState): DecorationSet {
  const tree = syntaxTree(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];
  // Use the selection's full line range (not just `head`) so reversed
  // selections behave identically to forward ones and multi-line selections
  // reveal markers on every line they cover.
  const { from: selFromLine, to: selToLine } = revealLines(state);

  tree.iterate({
    enter(node) {
      const level = headingLevels[node.name];
      if (level === undefined) return;

      const headingLine = state.doc.lineAt(node.from);
      const isCursorOnLine =
        headingLine.number >= selFromLine && headingLine.number <= selToLine;

      // The marker is the run of `#` chars (the Lezer HeaderMark child) plus
      // any following spaces/tabs. Deriving the end from `node.from + level + 1`
      // is wrong when there is no space (e.g. a bare "#" empty heading, where it
      // would eat the trailing newline) or when there are multiple spaces.
      const headerMark = node.node.getChild('HeaderMark');
      let markerEnd = headerMark ? headerMark.to : node.from + level;
      // Extend over following spaces/tabs only — never past the end of the line
      // (don't consume the newline that terminates the heading).
      while (
        markerEnd < headingLine.to &&
        /[ \t]/.test(state.doc.sliceString(markerEnd, markerEnd + 1))
      ) {
        markerEnd++;
      }

      // Style the whole visual line. Font-size/line-height changes must be
      // line decorations so CodeMirror's height map stays aligned with clicks.
      decorations.push({
        from: headingLine.from,
        to: headingLine.from,
        decoration: headingLineDecorations[level],
      });

      // Hide the marker when cursor is not on this line
      if (!isCursorOnLine) {
        decorations.push({
          from: node.from,
          to: markerEnd,
          decoration: hiddenReplace,
        });
      }
    },
  });

  // Let CodeMirror sort by from + startSide (a manual from/to sort misses it).
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
