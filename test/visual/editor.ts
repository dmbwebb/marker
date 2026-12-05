/**
 * Standalone editor for visual testing outside VS Code.
 * Uses the shared core module — same as VS Code webview and Marker Mac app.
 */
import { createEditor } from '../../src/webview/core';
import { computeMinimalChange } from '../../src/webview/diff';
import { syntaxTree } from '@codemirror/language';
import { getTableDecorations } from '../../src/webview/decorations/tables';

const sampleDoc = `---
title: Visual test document
tags: [marker, wysiwyg]
status: draft
---

# Click Testing Area

## Arrow Shorthand

Plain source renders as a polished arrow: input --> outcome.
Repeated and Unicode-adjacent arrows: α-->β -->--> 🧪-->終.
Click an arrow to reveal and edit its raw \`-->\` source.
Literal forms stay raw: \`inline --> code\` and https://example.com/a-->b.

## Highlight

This sentence has ==highlighted text== in the middle.
Multiple ==marks== on ==one line== work too, and ==marks with **bold** inside==.
Not highlighted: \`==inside code==\` and a lone == pair on its own.

## Autolinks

Bare URL: https://example.com/path in a sentence.
A www link www.example.com and an email duncan@example.org here.
Angle autolink: <https://angle.example.com> in text.
Unsafe (must stay plain): <javascript:alert(1)>
Inside code, untouched: \`https://not-a-link.com\`

## Callouts

> [!note]
> A note callout with default title and **bold** body text.

> [!tip] Custom tip title
> Body of the tip.
> Second line of the tip.

> [!warning] Watch out
> Warnings render orange.

> [!danger]
> Danger renders red.

> [!question] Why?
> Questions render purple.

> [!quote]
> Quotes render gray, like this one.

## Syntax-Highlighted Code

\`\`\`python
def fib(n: int) -> int:
    """Return the n-th Fibonacci number."""
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a  # comment
\`\`\`

\`\`\`javascript
// A comment
const greet = (name) => {
  return \`hello \${name}\`.length > 0 ? true : null;
};
\`\`\`

\`\`\`r
# R example
fit <- lm(y ~ x, data = df)
summary(fit)$coefficients[2, "Estimate"]
\`\`\`

\`\`\`bash
for f in *.md; do echo "$f"; done
\`\`\`

\`\`\`json
{ "key": "value", "n": 42, "ok": true }
\`\`\`

## Interactive behaviors (manual checks)

- Press Enter at the end of this bullet — it should continue the list.
- Press Enter on an empty bullet — the marker should be removed.
- Select a word and paste a URL — it should become a link.
- Select a word and press Cmd+K — it should wrap as a link.
- Press Cmd+Shift+H on a selection — it should ==highlight== it.

## Inline Formatting

Here is some **bold text** in the middle of a sentence.
And here is *italic text* followed by more words.
Also some \`inline code\` to test code markers.
And ~~strikethrough text~~ for good measure.

Try clicking on each formatted word — the cursor should land exactly where you click.

## Adjacent Formatting

**Bold** then *italic* then \`code\` all next to each other.
A **bold** word right next to a *italic* word.
Multiple **bold words in a row** then normal text.

## Links

Here is a [link to example](https://example.com) in text.
And another [shorter link](https://test.com) here.
Text before [middle link](https://mid.com) text after.

## Footnotes

Inline footnote reference here[^navigation] and another reference to the same note[^navigation].

More body text so the return jump has a visible landing point.

## Headings

# Heading One
## Heading Two
### Heading Three

Click at different positions on these headings.

## Lists

- First bullet item
- Second bullet item
- Third bullet item with **bold** inside
  - Nested bullet item
  - Nested bullet with *italic* inside

- **How would this run at a larger scale?**
  - **Schools.** Challenge: what the other classes do during the session.
    - In the pilot, a second teacher covered the other class. At scale, with no extra staff, what's the answer?
  - **Community groups.** Challenges: who runs the sessions, and where.
    - In the pilot, project staff ran them. At scale, who? There is no existing volunteer network to draw on.
    - Location: could we use the local library?

1. Ordered item one
2. Ordered item two
3. Ordered item three

## Task Lists (click to toggle)

- [ ] Unchecked task
- [x] Checked task
- [ ] Another unchecked task
- [x] Another checked task
  - [ ] Nested unchecked task
  - [x] Nested checked task

## Blockquote

> This is a blockquote
> with multiple lines

## Tables

### Basic table — click stays rendered, edit cell-by-cell

| Name    | Age | City       |
|---------|-----|------------|
| Alice   | 30  | New York   |
| Bob     | 25  | London     |
| Charlie | 35  | Tokyo      |

### Inline formatting inside cells

| Style       | Example                         | Notes               |
|-------------|---------------------------------|---------------------|
| **Bold**    | This is **bold** text           | renders strong      |
| *Italic*    | This is *italic* text           | renders em          |
| ~~Strike~~  | This is ~~struck through~~      | renders del         |
| \`Code\`      | This is \`inline code\` here      | mono background     |
| [Link]      | [example.com](https://example.com) | clickable link  |
| Math        | The mass is $E = mc^2$          | inline KaTeX        |

### Alignment

| Left aligned | Centered | Right aligned |
|:-------------|:--------:|--------------:|
| a            | b        |             c |
| longer text  | x        |          1234 |

### Wide table — should horizontally scroll if a single token overflows

| Token | Description                                                                                       |
|-------|---------------------------------------------------------------------------------------------------|
| A     | Short                                                                                             |
| B     | https://this-is-a-very-long-url-that-cannot-break-because-it-is-a-single-unbroken-token.example.com |
| C     | Many words that should wrap normally at word boundaries when the table is wider than the viewport |

### Empty cells / ragged rows

| H1 | H2 | H3 |
|----|----|----|
|    |    |    |
| x  |    | y  |

## Mixed Paragraph

This paragraph has **bold**, *italic*, \`code\`, and a [link](https://example.com) all mixed together. Try clicking on each one. The cursor should land precisely where you click without jumping to adjacent elements.

## Math

### Inline Math

The effect of treatment $D_i$ on outcome $Y_i$ is estimated using $\\hat{\\beta}$.

The quadratic formula gives $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$ as the solution.

### Display Math

$$
E[Y_i | D_i = 1] - E[Y_i | D_i = 0] = \\text{ATE} + \\text{Selection Bias}
$$

$$
\\hat{\\beta}_{IV} = \\frac{\\text{Cov}(Y, Z)}{\\text{Cov}(D, Z)}
$$

### Math in context

In a simple regression $Y_i = \\alpha + \\beta D_i + \\varepsilon_i$, the OLS estimator is:

$$
\\hat{\\beta} = \\frac{\\sum_{i=1}^{n}(D_i - \\bar{D})(Y_i - \\bar{Y})}{\\sum_{i=1}^{n}(D_i - \\bar{D})^2}
$$

This should not render: \`$x^2$\` (inside inline code).

### Tall Math Cursor Targeting

Click on each line of text between the math blocks below. The cursor should land exactly where you click — not 2 lines above.

**Posterior variances** (from Bayesian updating above):

At $t_A = 0$:

$$
\\operatorname{Var}(\\theta|Y) = \\frac{1}{1/\\tau_\\theta^2 + n_A/\\sigma^2} \\quad (\\text{reduced from prior})
$$

$$
\\operatorname{Var}(\\beta|Y) = \\tau_\\beta^2 \\quad (\\text{unchanged from prior})
$$

At $t_A \\to \\infty$:

$$
\\operatorname{Var}(\\theta|Y) \\to \\tau_\\theta^2 \\quad (\\text{no learning})
$$

$$
\\operatorname{Var}(\\beta|Y) \\to 0 \\quad (\\text{precise estimate})
$$

**Variance of $\\widehat{AUC}_A$:** (using delta method)

$$
\\operatorname{Var}(\\widehat{AUC}_A|Y) \\approx \\left(\\frac{\\theta}{|\\beta|}\\right)^2 \\operatorname{Var}(\\theta|Y) + \\left(\\frac{\\theta^2}{2\\beta^2}\\right)^2 \\operatorname{Var}(\\beta|Y)
$$

**Key trade-off:**
- First term ($\\theta$ uncertainty): decreases with smaller $t_A$
- Second term ($\\beta$ uncertainty): decreases with larger $t_A$
- Total variance may be minimized at intermediate $t_A$

### Design B: Multi-Timepoint

With $n = (B - kT)/(2c)$ and $\\rho = n/\\sigma^2$:

The posterior precision matrix determinant is:

$$
\\det(\\Lambda) = (1/\\tau_\\theta^2 + k\\rho)(1/\\tau_\\beta^2 + \\rho \\sum t_j^2) - (\\rho \\sum t_j)^2
$$

This line should be clickable with exact cursor placement.

$$
\\operatorname{Var}(\\theta|Y) = \\frac{(1/\\tau_\\beta^2 + \\rho \\sum t_j^2)}{\\det(\\Lambda)}
$$

$$
\\operatorname{Var}(\\beta|Y) = \\frac{(1/\\tau_\\theta^2 + k\\rho)}{\\det(\\Lambda)}
$$

And this final text line should also have exact cursor targeting.

## Mermaid Diagrams

### Flowchart

\`\`\`mermaid
graph TD
    A[Start] --> B{Decision}
    B -->|Yes| C[Do something]
    B -->|No| D[Do something else]
    C --> E[End]
    D --> E
\`\`\`

### Sequence Diagram

\`\`\`mermaid
sequenceDiagram
    participant U as User
    participant S as Server
    U->>S: Request data
    S-->>U: Return results
    U->>S: Update record
    S-->>U: Confirm update
\`\`\`

---

[^navigation]: This rendered footnote has **formatting**, a [link](https://example.com), and a back button.

The end.
`;

const editorContainer = document.getElementById('editor');
if (editorContainer) {
  const editor = createEditor({
    parent: editorContainer,
    content: sampleDoc,
    comments: { author: 'Duncan' },
    onEdit: () => {},
    onOpenLink: (url) => window.open(url, '_blank'),
  });

  const editorView = editor.view;
  (window as any)._view = editorView;
  (window as any)._sampleDoc = sampleDoc;

  // --- External edit simulation for scroll persistence testing ---

  function simulateExternalEdit(newContent: string) {
    editor.updateContent(newContent);
  }

  function editLine(lineNum: number, newText: string) {
    const doc = editorView.state.doc.toString();
    const lines = doc.split('\n');
    if (lineNum < 1 || lineNum > lines.length) return;
    lines[lineNum - 1] = newText;
    simulateExternalEdit(lines.join('\n'));
  }

  function insertAfterLine(lineNum: number, newLines: string) {
    const doc = editorView.state.doc.toString();
    const lines = doc.split('\n');
    if (lineNum < 0 || lineNum > lines.length) return;
    lines.splice(lineNum, 0, newLines);
    simulateExternalEdit(lines.join('\n'));
  }

  (window as any)._simulateExternalEdit = simulateExternalEdit;
  (window as any)._editLine = editLine;
  (window as any)._insertAfterLine = insertAfterLine;
  (window as any)._computeMinimalChange = computeMinimalChange;
  (window as any)._syntaxTree = syntaxTree;
  (window as any)._getTableDecorations = getTableDecorations;
}
