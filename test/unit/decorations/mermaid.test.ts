import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { findMermaidBlocks, buildMermaidDecorations } from '../../../src/webview/decorations/mermaid';
import { getBlockDecorations } from '../../../src/webview/decorations/blocks';

function createState(doc: string, cursorPos?: number, headPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown()],
    selection: cursorPos !== undefined
      ? { anchor: cursorPos, head: headPos ?? cursorPos }
      : undefined,
  });
}

function countMermaidWidgets(state: EditorState): number {
  const decorations = buildMermaidDecorations(state);
  let count = 0;
  const iter = decorations.iter();
  while (iter.value) {
    if (iter.value.spec.widget) count++;
    iter.next();
  }
  return count;
}

describe('mermaid block detection', () => {
  it('should detect a mermaid fenced code block', () => {
    const doc = '```mermaid\ngraph TD\n    A-->B\n```';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('graph TD\n    A-->B');
  });

  it('keeps every line of a diagram inside a list item', () => {
    const doc = '- step\n\n  ```mermaid\n  graph TD\n    A-->B\n    B-->C\n  ```';
    expect(findMermaidBlocks(createState(doc))[0].source).toBe('graph TD\n  A-->B\n  B-->C');
  });

  it('keeps every line of a diagram inside a blockquote or callout, without the quote marks', () => {
    const doc = '> [!note]\n> ```mermaid\n> graph TD\n>   A-->B\n>   B-->C\n> ```';
    expect(findMermaidBlocks(createState(doc))[0].source).toBe('graph TD\n  A-->B\n  B-->C');
  });

  it('should ignore non-mermaid code blocks', () => {
    const doc = '```js\nconsole.log("hello")\n```';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(0);
  });

  it('should handle case-insensitive info string', () => {
    const doc = '```Mermaid\ngraph LR\n    A-->B\n```';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(1);
  });

  it('should skip empty mermaid blocks', () => {
    const doc = '```mermaid\n\n```';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(0);
  });

  it('should detect multiple mermaid blocks', () => {
    const doc = '```mermaid\ngraph TD\n    A-->B\n```\n\nSome text\n\n```mermaid\nsequenceDiagram\n    A->>B: Hello\n```';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].source).toContain('graph TD');
    expect(blocks[1].source).toContain('sequenceDiagram');
  });

  it('should not detect mermaid blocks without code fence', () => {
    const doc = 'mermaid\ngraph TD\n    A-->B';
    const state = createState(doc);
    const blocks = findMermaidBlocks(state);
    expect(blocks).toHaveLength(0);
  });
});

describe('mermaid decoration cursor behavior', () => {
  const doc = 'before\n\n```mermaid\ngraph TD\n    A-->B\n```\n\nafter';

  it('reveals the raw block for an empty caret on a block line', () => {
    const pos = doc.indexOf('graph TD') + 2;
    expect(countMermaidWidgets(createState(doc, pos))).toBe(0);
  });

  it('keeps the diagram rendered during a drag selection through the block', () => {
    // Matches display-math behavior: a non-empty (range) selection whose head
    // lands inside the block must NOT flip it to raw source.
    const anchor = 0; // in "before"
    const head = doc.indexOf('graph TD') + 2; // inside the mermaid block
    expect(countMermaidWidgets(createState(doc, anchor, head))).toBe(1);
  });

  it('renders the block as a widget when the cursor is well outside it', () => {
    expect(countMermaidWidgets(createState(doc, 0))).toBe(1);
  });
});

describe('blocks.ts mermaid exclusion', () => {
  it('should not style mermaid blocks as code blocks', () => {
    const doc = 'text\n```mermaid\ngraph TD\n    A-->B\n```\nmore text';
    const state = createState(doc, 0);
    const decorations = getBlockDecorations(state);

    const ranges: { from: number; to: number; class: string }[] = [];
    const iter = decorations.iter();
    while (iter.value) {
      const spec = iter.value.spec;
      ranges.push({
        from: iter.from,
        to: iter.to,
        class: spec.class || '',
      });
      iter.next();
    }

    const codeBlockRanges = ranges.filter((r) => r.class.includes('codeblock'));
    expect(codeBlockRanges).toHaveLength(0);
  });

  it('should still style non-mermaid code blocks', () => {
    const doc = '```js\nconsole.log("hi")\n```';
    const state = createState(doc, doc.length);
    const decorations = getBlockDecorations(state);

    const ranges: { from: number; to: number; class: string }[] = [];
    const iter = decorations.iter();
    while (iter.value) {
      const spec = iter.value.spec;
      ranges.push({
        from: iter.from,
        to: iter.to,
        class: spec.class || '',
      });
      iter.next();
    }

    const codeBlockRanges = ranges.filter((r) => r.class.includes('codeblock'));
    expect(codeBlockRanges.length).toBeGreaterThanOrEqual(1);
  });
});
