import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { getInlineMathDecorations, buildDisplayMathDecorations, findMathSpans } from '../../../src/webview/decorations/math';

// Mock the math renderer to avoid loading MathJax in tests
import { vi } from 'vitest';
vi.mock('../../../src/webview/math-renderer', () => ({
  renderMath: (latex: string, display: boolean) =>
    `<span class="mock-math" data-display="${display}">${latex}</span>`,
}));

function createState(doc: string, cursorPos?: number, headPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: cursorPos !== undefined
      ? { anchor: cursorPos, head: headPos ?? cursorPos }
      : undefined,
  });
}

function getDecorationRanges(state: EditorState) {
  const decorations = getInlineMathDecorations(state);
  const ranges: { from: number; to: number; isReplace: boolean; hasWidget: boolean }[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    ranges.push({
      from: iter.from,
      to: iter.to,
      isReplace: !!spec.widget || (!spec.class && !spec.attributes?.class),
      hasWidget: !!spec.widget,
    });
    iter.next();
  }
  return ranges;
}

function getDisplayDecorationRanges(state: EditorState) {
  const decorations = buildDisplayMathDecorations(state);
  const ranges: { from: number; to: number; hasWidget: boolean }[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    ranges.push({
      from: iter.from,
      to: iter.to,
      hasWidget: !!iter.value.spec.widget,
    });
    iter.next();
  }
  return ranges;
}

describe('inline math decorations', () => {
  describe('basic inline math ($...$)', () => {
    it('should replace $x^2$ with widget when cursor is outside', () => {
      // "hello $x^2$ world" — $x^2$ spans pos 6-11
      const state = createState('hello $x^2$ world', 0);
      const ranges = getDecorationRanges(state);

      expect(ranges).toContainEqual(
        expect.objectContaining({ from: 6, to: 11, hasWidget: true })
      );
    });

    it('should not replace when cursor is inside $...$', () => {
      // Cursor at position 8 — inside $x^2$
      const state = createState('hello $x^2$ world', 8);
      const ranges = getDecorationRanges(state);

      // No decorations for this math span
      const mathRanges = ranges.filter((r) => r.from >= 6 && r.to <= 12);
      expect(mathRanges).toHaveLength(0);
    });

    it('should handle multiple inline math expressions', () => {
      // Cursor at position 5 (in " and ") — outside all math spans
      const doc = '$a$ and $b$ and $c$';
      const state = createState(doc, 5);
      const ranges = getDecorationRanges(state);

      expect(ranges).toHaveLength(3);
      expect(ranges[0]).toMatchObject({ from: 0, to: 3, hasWidget: true });
      expect(ranges[1]).toMatchObject({ from: 8, to: 11, hasWidget: true });
      expect(ranges[2]).toMatchObject({ from: 16, to: 19, hasWidget: true });
    });

    it('should reveal only the math expression under the cursor', () => {
      const state = createState('$a$ and $b$ and $c$', 9);
      const ranges = getDecorationRanges(state);

      // $a$ and $c$ should be replaced, but $b$ should be visible
      expect(ranges).toHaveLength(2);
      expect(ranges[0]).toMatchObject({ from: 0, to: 3, hasWidget: true });
      expect(ranges[1]).toMatchObject({ from: 16, to: 19, hasWidget: true });
    });
  });

  describe('edge cases', () => {
    it('should not treat $$ as inline math', () => {
      const state = createState('hello $$ world', 0);
      const ranges = getDecorationRanges(state);

      // $$ is display math syntax, not inline
      expect(ranges).toHaveLength(0);
    });

    it('should not match empty dollars $$', () => {
      const state = createState('test $$ test', 0);
      const ranges = getDecorationRanges(state);
      expect(ranges).toHaveLength(0);
    });

    it('should not render math inside inline code', () => {
      const state = createState('this is `$x^2$` in code', 0);
      const ranges = getDecorationRanges(state);

      // No math decorations — the $ is inside inline code
      const mathRanges = ranges.filter((r) => r.hasWidget);
      expect(mathRanges).toHaveLength(0);
    });

    it('should not render math inside fenced code blocks', () => {
      const doc = 'text\n\n```bash\necho $HOME $PATH\n```\n\nmore text';
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);

      const mathRanges = ranges.filter((r) => r.hasWidget);
      expect(mathRanges).toHaveLength(0);
    });

    it('should not let $ inside code act as closing delimiter for outside math', () => {
      // $5 is outside code, $PATH is inside `...` — should NOT create a span crossing the boundary
      const doc = 'Price is $5 and use `$PATH` to get $10 back';
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);

      const mathRanges = ranges.filter((r) => r.hasWidget);
      expect(mathRanges).toHaveLength(0);
    });

    it('should not let $ inside code act as opening delimiter for outside math', () => {
      // $VAR is inside `...`, $y$ is genuine math outside
      const doc = 'use `$VAR` then $y$ here';
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);

      const mathRanges = ranges.filter((r) => r.hasWidget);
      expect(mathRanges).toHaveLength(1);
      expect(mathRanges[0]).toMatchObject({ from: 16, to: 19 });
    });

    it('should handle subscripts like $D_i$', () => {
      const state = createState('treatment $D_i$ on outcome $Y_i$', 0);
      const ranges = getDecorationRanges(state);

      expect(ranges).toHaveLength(2);
      expect(ranges[0]).toMatchObject({ from: 10, to: 15, hasWidget: true });
      expect(ranges[1]).toMatchObject({ from: 27, to: 32, hasWidget: true });
    });

    it('should handle escaped dollars', () => {
      // "price is \$5 not $x$" — \$ should not start inline math
      const state = createState('price is \\$5 not $x$', 0);
      const ranges = getDecorationRanges(state);

      const widgetRanges = ranges.filter((r) => r.hasWidget);
      expect(widgetRanges).toHaveLength(1);
      // $x$ starts at pos 17, ends at pos 20
      expect(widgetRanges[0]).toMatchObject({ from: 17, to: 20 });
    });

    it('should not treat currency amounts as inline math', () => {
      // "$5" and "$10" are money, not a math span; only $x+y$ is real math.
      const doc = 'I have $5. Now $x+y$ is math.';
      const state = createState(doc, 0);
      const widgetRanges = getDecorationRanges(state).filter((r) => r.hasWidget);

      expect(widgetRanges).toHaveLength(1);
      expect(widgetRanges[0]).toMatchObject({ from: doc.indexOf('$x+y$'), to: doc.indexOf('$x+y$') + 5 });
    });

    it('should not match a span whose closing $ is preceded by a space', () => {
      // Classic pandoc rule: "$20,000 and $30,000" must not parse as math.
      const state = createState('Costs $20,000 and $30,000 total', 0);
      const widgetRanges = getDecorationRanges(state).filter((r) => r.hasWidget);
      expect(widgetRanges).toHaveLength(0);
    });

    it('recovers a valid inline span after rejecting an invalid multi-line one', () => {
      // The first $...$ candidate spans a newline (invalid); the parser must
      // not consume the $ that opens the real `$x$` on the next line.
      const doc = 'a $\n$x$ b';
      const state = createState(doc, 0);
      const widgetRanges = getDecorationRanges(state).filter((r) => r.hasWidget);

      expect(widgetRanges).toHaveLength(1);
      expect(widgetRanges[0]).toMatchObject({ from: doc.indexOf('$x$'), to: doc.indexOf('$x$') + 3 });
    });
  });

  describe('inline math does not include display math', () => {
    it('should skip $$...$$ display math', () => {
      const state = createState('text\n$$\nE = mc^2\n$$\nmore', 0);
      const ranges = getDecorationRanges(state);

      // Inline math function should return no decorations for display math
      const widgetRanges = ranges.filter((r) => r.hasWidget);
      expect(widgetRanges).toHaveLength(0);
    });
  });
});

// --- Document with tall math blocks, similar to the screenshot ---
// Multiple display math blocks with fractions, variances, and tall operators
// interspersed with text, headings, bullet lists, and inline math.
const tallMathDoc = [
  '## Variance Comparison',                                              // line 1
  '',                                                                      // line 2
  '### Design A: Single-Timepoint',                                       // line 3
  '',                                                                      // line 4
  '**Posterior variances** (from Bayesian updating above):',              // line 5
  '',                                                                      // line 6
  'At $t_A = 0$:',                                                        // line 7
  '',                                                                      // line 8
  '$$',                                                                    // line 9
  '\\operatorname{Var}(\\theta|Y) = \\frac{1}{1/\\tau_\\theta^2 + n_A/\\sigma^2}', // line 10
  '$$',                                                                    // line 11
  '',                                                                      // line 12
  '$$',                                                                    // line 13
  '\\operatorname{Var}(\\beta|Y) = \\tau_\\beta^2',                       // line 14
  '$$',                                                                    // line 15
  '',                                                                      // line 16
  'At $t_A \\to \\infty$:',                                               // line 17
  '',                                                                      // line 18
  '$$',                                                                    // line 19
  '\\operatorname{Var}(\\theta|Y) \\to \\tau_\\theta^2 \\quad (\\text{no learning})', // line 20
  '$$',                                                                    // line 21
  '',                                                                      // line 22
  '$$',                                                                    // line 23
  '\\operatorname{Var}(\\beta|Y) \\to 0 \\quad (\\text{precise estimate})', // line 24
  '$$',                                                                    // line 25
  '',                                                                      // line 26
  '**Variance of $\\widehat{AUC}_A$:** (using delta method)',             // line 27
  '',                                                                      // line 28
  '$$',                                                                    // line 29
  '\\operatorname{Var}(\\widehat{AUC}_A|Y) \\approx \\left(\\frac{\\theta}{|\\beta|}\\right)^2 \\operatorname{Var}(\\theta|Y) + \\left(\\frac{\\theta^2}{2\\beta^2}\\right)^2 \\operatorname{Var}(\\beta|Y)', // line 30
  '$$',                                                                    // line 31
  '',                                                                      // line 32
  '**Key trade-off:**',                                                    // line 33
  '- First term (theta uncertainty): decreases with smaller $t_A$',       // line 34
  '- Second term (beta uncertainty): decreases with larger $t_A$',        // line 35
  '- Total variance may be minimized at intermediate $t_A$',              // line 36
  '',                                                                      // line 37
  '### Design B: Multi-Timepoint',                                        // line 38
  '',                                                                      // line 39
  'With $n = (B - kT)/(2c)$ and $\\rho = n/\\sigma^2$:',                 // line 40
  '',                                                                      // line 41
  '**Posterior variances** (from Bayesian updating):',                     // line 42
  '',                                                                      // line 43
  'The posterior precision matrix determinant is:',                        // line 44
  '',                                                                      // line 45
  '$$',                                                                    // line 46
  '\\det(\\Lambda) = (1/\\tau_\\theta^2 + k\\rho)(1/\\tau_\\beta^2 + \\rho \\sum t_j^2) - (\\rho \\sum t_j)^2', // line 47
  '$$',                                                                    // line 48
].join('\n');

describe('display math decorations', () => {
  // Helper to get line start position by line number (1-indexed)
  function lineStart(doc: string, lineNum: number): number {
    const lines = doc.split('\n');
    let pos = 0;
    for (let i = 0; i < lineNum - 1; i++) {
      pos += lines[i].length + 1; // +1 for newline
    }
    return pos;
  }

  // Helper to get position within a specific line
  function posInLine(doc: string, lineNum: number, col: number): number {
    return lineStart(doc, lineNum) + col;
  }

  describe('basic display math replacement', () => {
    it('should replace all display math blocks with widgets when cursor is on a text line', () => {
      // Cursor on the heading line 1 (position 0)
      const state = createState(tallMathDoc, 0);
      const ranges = getDisplayDecorationRanges(state);

      // There are 6 display math blocks in the document
      expect(ranges).toHaveLength(6);
      ranges.forEach((r) => expect(r.hasWidget).toBe(true));
    });

    it('should replace a single display math block', () => {
      const doc = 'text before\n\n$$\nE = mc^2\n$$\n\ntext after';
      const state = createState(doc, 0);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(1);
      expect(ranges[0].hasWidget).toBe(true);
      expect(ranges[0].from).toBe(doc.indexOf('$$'));
      expect(ranges[0].to).toBe(doc.indexOf('$$\n\ntext after') + 2);
    });
  });

  describe('cursor targeting between tall math blocks', () => {
    it('cursor on text between first two math blocks should not affect either block', () => {
      // Line 12 is blank between first two math blocks. Cursor there.
      const pos = lineStart(tallMathDoc, 12);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      // All 6 display math blocks should still be replaced with widgets
      expect(ranges).toHaveLength(6);
      ranges.forEach((r) => expect(r.hasWidget).toBe(true));
    });

    it('cursor on "At $t_A \\to \\infty$:" (line 17) should not affect any math block', () => {
      const pos = posInLine(tallMathDoc, 17, 3); // middle of text
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });

    it('cursor on "Key trade-off:" (line 33) below five math blocks should not affect any', () => {
      const pos = posInLine(tallMathDoc, 33, 5);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });

    it('cursor on bullet list item (line 34) with inline math should not affect display blocks', () => {
      const pos = posInLine(tallMathDoc, 34, 10);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });

    it('cursor on "Design B" heading (line 38) below all Design A math should not affect any', () => {
      const pos = posInLine(tallMathDoc, 38, 5);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });

    it('cursor on last text line (line 44) should not affect any math blocks', () => {
      const pos = posInLine(tallMathDoc, 44, 10);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });
  });

  describe('cursor inside a math block reveals only that block', () => {
    it('keeps display math rendered during a cross-line drag selection through math', () => {
      const anchor = posInLine(tallMathDoc, 5, 2);
      const headInsideFirstMath = posInLine(tallMathDoc, 10, 5);
      const state = createState(tallMathDoc, anchor, headInsideFirstMath);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(6);
    });

    it('keeps same-line display math rendered during a drag selection through complex equations', () => {
      const doc = [
        'Before the equation.',
        '$$B \\geq \\underbrace{\\left[u(h^*) - \\beta \\cdot c(h^*)\\right] - \\left[u(r) - \\beta \\cdot c(r)\\right]}_{\\equiv \\; \\Delta(r, \\beta) \\; \\geq \\; 0}$$',
        '$$\\text{subject to} \\quad B \\geq \\hat{\\Delta}(r, h_P, \\beta) \\tag{PC-Credibility}$$',
        'After the equation.',
      ].join('\n');
      const anchor = posInLine(doc, 1, 2);
      const headInsideSecondEquation = posInLine(doc, 3, 25);
      const state = createState(doc, anchor, headInsideSecondEquation);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(2);
    });

    it('cursor on first math block opening $$ (line 9) should reveal only that block', () => {
      const pos = lineStart(tallMathDoc, 9);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      // 5 blocks remain as widgets, the first block is revealed
      expect(ranges).toHaveLength(5);
      // The first math block's range should NOT appear in decorations
      const firstBlockStart = tallMathDoc.indexOf('$$\n\\operatorname{Var}(\\theta|Y) = \\frac');
      const blockContainingFirst = ranges.filter((r) => r.from <= firstBlockStart && r.to > firstBlockStart);
      expect(blockContainingFirst).toHaveLength(0);
    });

    it('cursor on math content line (line 10) should reveal only that block', () => {
      const pos = posInLine(tallMathDoc, 10, 5);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(5);
    });

    it('cursor on closing $$ (line 11) of first block should reveal only that block', () => {
      const pos = lineStart(tallMathDoc, 11);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(5);
    });

    it('cursor on the fifth math block (large AUC variance, line 30) reveals only it', () => {
      const pos = posInLine(tallMathDoc, 30, 10);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      // 5 blocks remain, the fifth is revealed
      expect(ranges).toHaveLength(5);
    });

    it('cursor on the last math block (line 47) reveals only it', () => {
      const pos = posInLine(tallMathDoc, 47, 5);
      const state = createState(tallMathDoc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(5);
    });
  });

  describe('decoration ranges span exact $$ boundaries', () => {
    it('each decoration range starts at $$ and ends at closing $$', () => {
      const state = createState(tallMathDoc, 0);
      const ranges = getDisplayDecorationRanges(state);

      for (const r of ranges) {
        const textAtStart = tallMathDoc.substring(r.from, r.from + 2);
        const textAtEnd = tallMathDoc.substring(r.to - 2, r.to);
        expect(textAtStart).toBe('$$');
        expect(textAtEnd).toBe('$$');
      }
    });
  });

  describe('mixed inline and display math', () => {
    it('inline math on a text line does not create display math decorations', () => {
      const state = createState(tallMathDoc, 0);
      const displayRanges = getDisplayDecorationRanges(state);
      const inlineRanges = getDecorationRanges(state);

      // Display ranges should not overlap with inline ranges
      for (const dr of displayRanges) {
        for (const ir of inlineRanges) {
          const overlaps = ir.from < dr.to && ir.to > dr.from;
          expect(overlaps).toBe(false);
        }
      }
    });

    it('cursor on inline math in line 7 does not affect display math blocks', () => {
      // "At $t_A = 0$:" — cursor inside the inline math
      const inlineMathStart = tallMathDoc.indexOf('$t_A = 0$');
      const pos = inlineMathStart + 3; // inside the inline math
      const state = createState(tallMathDoc, pos);
      const displayRanges = getDisplayDecorationRanges(state);

      // All 6 display blocks should remain as widgets
      expect(displayRanges).toHaveLength(6);
    });

    it('cursor on inline math in bullet list (line 34) does not affect display blocks', () => {
      const pos = tallMathDoc.indexOf('$t_A$') + 2;
      const state = createState(tallMathDoc, pos);
      const displayRanges = getDisplayDecorationRanges(state);

      expect(displayRanges).toHaveLength(6);
    });
  });

  describe('consecutive display math blocks', () => {
    it('two display math blocks with only a blank line between them are separate', () => {
      const doc = '$$\na = b\n$$\n\n$$\nc = d\n$$';
      const state = createState(doc, doc.indexOf('\n\n') + 1); // cursor on blank line
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(2);
      // First block
      expect(ranges[0].from).toBe(0);
      expect(ranges[0].to).toBe(doc.indexOf('$$\n\n$$') + 2);
      // Second block
      expect(ranges[1].from).toBe(doc.lastIndexOf('$$\nc'));
      expect(ranges[1].to).toBe(doc.length);
    });

    it('many consecutive math blocks with text between each pair', () => {
      const blocks: string[] = [];
      for (let i = 0; i < 10; i++) {
        blocks.push(`Text paragraph ${i}\n\n$$\n\\frac{${i}}{${i + 1}}\n$$\n`);
      }
      const doc = blocks.join('\n');
      const state = createState(doc, 0);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(10);
    });

    it('cursor on text between blocks N and N+1 only affects no blocks', () => {
      const blocks: string[] = [];
      for (let i = 0; i < 5; i++) {
        blocks.push(`Text paragraph ${i}\n\n$$\n\\frac{${i}}{${i + 1}}\n$$`);
      }
      const doc = blocks.join('\n\n');
      // Place cursor on "Text paragraph 3"
      const targetText = 'Text paragraph 3';
      const pos = doc.indexOf(targetText) + 5;
      const state = createState(doc, pos);
      const ranges = getDisplayDecorationRanges(state);

      // All 5 blocks should be widgets
      expect(ranges).toHaveLength(5);
    });
  });

  describe('tall/complex equations', () => {
    it('handles multi-line display math with fractions and operators', () => {
      const doc = [
        'Text above',
        '',
        '$$',
        '\\operatorname{Var}(\\widehat{AUC}_A|Y) \\approx',
        '\\left(\\frac{\\theta}{|\\beta|}\\right)^2 \\operatorname{Var}(\\theta|Y)',
        '+ \\left(\\frac{\\theta^2}{2\\beta^2}\\right)^2 \\operatorname{Var}(\\beta|Y)',
        '$$',
        '',
        'Text below',
      ].join('\n');

      const state = createState(doc, 0);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(1);
      expect(ranges[0].from).toBe(doc.indexOf('$$'));
      expect(ranges[0].to).toBe(doc.lastIndexOf('$$') + 2);
    });

    it('cursor on middle line of multi-line math reveals the block', () => {
      const doc = [
        'Text above',
        '',
        '$$',
        '\\operatorname{Var}(\\widehat{AUC}_A|Y) \\approx',
        '\\left(\\frac{\\theta}{|\\beta|}\\right)^2 \\operatorname{Var}(\\theta|Y)',
        '+ \\left(\\frac{\\theta^2}{2\\beta^2}\\right)^2 \\operatorname{Var}(\\beta|Y)',
        '$$',
        '',
        'Text below',
      ].join('\n');

      // Cursor on the middle content line
      const middleLine = '\\left(\\frac{\\theta}{|\\beta|}\\right)^2';
      const pos = doc.indexOf(middleLine) + 5;
      const state = createState(doc, pos);
      const ranges = getDisplayDecorationRanges(state);

      expect(ranges).toHaveLength(0); // the only block is revealed
    });
  });
});

describe('selection-based reveal (inline math)', () => {
  it('reveals raw latex when a selection overlaps the span', () => {
    const state = createState('cost is $x+y$ here', 0, 18);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.hasWidget)).toHaveLength(0);
  });

  it('treats reversed selections identically to forward ones', () => {
    const fwd = createState('cost is $x+y$ here', 0, 18);
    const rev = createState('cost is $x+y$ here', 18, 0);
    expect(getDecorationRanges(rev)).toEqual(getDecorationRanges(fwd));
    expect(getDecorationRanges(rev).filter((r) => r.hasWidget)).toHaveLength(0);
  });

  it('keeps the widget when the selection does not reach the span', () => {
    const state = createState('cost is $x+y$ here', 0, 5);
    const ranges = getDecorationRanges(state);
    expect(ranges.filter((r) => r.hasWidget)).toHaveLength(1);
  });
});

describe('display math inside a blockquote or callout', () => {
  it('leaves the quote marks out of the LaTeX', () => {
    for (const doc of ['> $$\n> x^2\n> $$', '> [!note] Energy\n> $$\n> E = mc^2\n> \\quad (1)\n> $$\n\nAfter']) {
      const spans = findMathSpans(createState(doc, doc.length));
      expect(spans).toHaveLength(1);
      expect(spans[0].latex).not.toContain('>');
    }
    const nested = findMathSpans(createState('> > $$\n> > a > b\n> > $$', 0));
    expect(nested[0].latex).toBe('a > b');
  });

  it('keeps LaTeX lines that start with > outside a blockquote', () => {
    const spans = findMathSpans(createState('$$\na\n> b\n$$', 0));
    expect(spans[0].latex).toBe('a\n> b');
  });
});
