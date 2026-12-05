import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { Highlight } from '../../src/webview/highlight-extension';

function createState(doc: string) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM, Highlight] })],
  });
}

interface TreeNode {
  name: string;
  from: number;
  to: number;
}

function dumpTree(state: EditorState): TreeNode[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 5000) ?? syntaxTree(state);
  const nodes: TreeNode[] = [];
  tree.iterate({
    enter(node) {
      nodes.push({ name: node.name, from: node.from, to: node.to });
    },
  });
  return nodes;
}

describe('Highlight markdown extension', () => {
  // Discovery test: dump the syntax tree for a simple ==highlight== so node
  // names and positions are facts, not guesses.
  it('discovery: parses ==text== into Highlight with HighlightMark delimiters', () => {
    const doc = 'hello ==mark== world';
    const nodes = dumpTree(createState(doc));

    // Positions: '==' at 6-8, 'mark' at 8-12, '==' at 12-14
    expect(nodes).toContainEqual({ name: 'Highlight', from: 6, to: 14 });
    expect(nodes).toContainEqual({ name: 'HighlightMark', from: 6, to: 8 });
    expect(nodes).toContainEqual({ name: 'HighlightMark', from: 12, to: 14 });
  });

  it('parses a highlight at the start of the document', () => {
    const nodes = dumpTree(createState('==first== rest'));
    expect(nodes).toContainEqual({ name: 'Highlight', from: 0, to: 9 });
  });

  it('parses a highlight at the end of the document', () => {
    const doc = 'rest ==last==';
    const nodes = dumpTree(createState(doc));
    expect(nodes).toContainEqual({ name: 'Highlight', from: 5, to: 13 });
  });

  it('parses multiple highlights on the same line', () => {
    const doc = '==one== and ==two==';
    const nodes = dumpTree(createState(doc));
    const highlights = nodes.filter((n) => n.name === 'Highlight');
    expect(highlights).toEqual([
      { name: 'Highlight', from: 0, to: 7 },
      { name: 'Highlight', from: 12, to: 19 },
    ]);
  });

  it('does not parse unmatched ==', () => {
    const nodes = dumpTree(createState('hello ==dangling world'));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
  });

  it('does not parse == inside inline code', () => {
    const nodes = dumpTree(createState('use `a ==b== c` here'));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
    expect(nodes.some((n) => n.name === 'InlineCode')).toBe(true);
  });

  it('does not parse == inside fenced code blocks', () => {
    const nodes = dumpTree(createState('```\n==not a highlight==\n```'));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
    expect(nodes.some((n) => n.name === 'FencedCode')).toBe(true);
  });

  it('parses highlight wrapping emphasis', () => {
    const doc = '==has *emph* inside==';
    const nodes = dumpTree(createState(doc));
    expect(nodes).toContainEqual({ name: 'Highlight', from: 0, to: 21 });
    expect(nodes).toContainEqual({ name: 'Emphasis', from: 6, to: 12 });
  });

  it('parses emphasis wrapping a highlight', () => {
    const doc = '*outer ==inner== text*';
    const nodes = dumpTree(createState(doc));
    expect(nodes).toContainEqual({ name: 'Emphasis', from: 0, to: 22 });
    expect(nodes).toContainEqual({ name: 'Highlight', from: 7, to: 16 });
  });

  it('parses highlights adjacent to punctuation', () => {
    const doc = '(==paren==), ==comma==.';
    const nodes = dumpTree(createState(doc));
    const highlights = nodes.filter((n) => n.name === 'Highlight');
    expect(highlights).toEqual([
      { name: 'Highlight', from: 1, to: 10 },
      { name: 'Highlight', from: 13, to: 22 },
    ]);
  });

  it('treats === runs exactly like GFM treats ~~~ runs', () => {
    // GFM Strikethrough parses 'a ~~~not~~~ b' as Strikethrough[3,11]
    // (the inner ~~ pair, offset one char into each run) — verified against
    // @lezer/markdown directly. Highlight mirrors that for '='.
    const nodes = dumpTree(createState('a ===not=== b'));
    expect(nodes).toContainEqual({ name: 'Highlight', from: 3, to: 11 });
    expect(nodes).toContainEqual({ name: 'HighlightMark', from: 3, to: 5 });
    expect(nodes).toContainEqual({ name: 'HighlightMark', from: 9, to: 11 });
  });

  it('does not parse space-separated == delimiters (no flanking)', () => {
    // Mirrors GFM: 'a ~~ b ~~ c' produces no Strikethrough.
    const nodes = dumpTree(createState('a == b == c'));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
  });

  it('does not turn a Setext heading underline into a highlight', () => {
    // A line of only '=' under paragraph text is a Setext H1 underline —
    // block parsing wins over the inline highlight parser.
    const nodes = dumpTree(createState('heading text\n=='));
    expect(nodes.some((n) => n.name === 'SetextHeading1')).toBe(true);
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
  });

  it('still parses ==text== on a line that starts a paragraph', () => {
    // '==text==' contains non-'=' chars, so it is NOT a Setext underline
    // even directly under another paragraph line (lazy continuation).
    const nodes = dumpTree(createState('==lead== rest'));
    expect(nodes).toContainEqual({ name: 'Highlight', from: 0, to: 8 });
  });

  it('does not parse empty ==== as a highlight', () => {
    const nodes = dumpTree(createState('a ==== b'));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
  });

  it('coexists with GFM strikethrough on the same line', () => {
    const doc = '~~struck~~ and ==marked==';
    const nodes = dumpTree(createState(doc));
    expect(nodes).toContainEqual({ name: 'Strikethrough', from: 0, to: 10 });
    expect(nodes).toContainEqual({ name: 'Highlight', from: 15, to: 25 });
  });

  it('handles an empty document', () => {
    const nodes = dumpTree(createState(''));
    expect(nodes.filter((n) => n.name === 'Highlight')).toHaveLength(0);
  });
});
