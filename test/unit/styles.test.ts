import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const styles = readFileSync('src/webview/styles.css', 'utf8');

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = styles.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`));
  if (!match) {
    throw new Error(`Missing CSS rule for ${selector}`);
  }
  return match[1];
}

describe('editor CSS layout invariants', () => {
  it('uses padding rather than vertical margin for table block spacing', () => {
    const rule = cssRule('.cm-md-table-wrapper');
    const marginDeclarations = rule
      .split(';')
      .map((declaration) => declaration.trim())
      .filter((declaration) => declaration.startsWith('margin:'));

    expect(rule).toMatch(/margin:\s*0;/);
    expect(rule).toMatch(/padding:/);
    expect(marginDeclarations).toEqual(['margin: 0']);
  });

  it('lets markdown table cells wrap between words while preserving horizontal scroll for long tokens', () => {
    const wrapperRule = cssRule('.cm-md-table-wrapper');
    const tableRule = cssRule('.cm-md-table-widget');
    const cellRule = cssRule('.cm-md-table-widget th,\n.cm-md-table-widget td');

    expect(wrapperRule).toMatch(/overflow-x:\s*auto;/);
    expect(tableRule).toMatch(/width:\s*100%;/);
    expect(tableRule).toMatch(/max-width:\s*100%;/);
    expect(cellRule).toMatch(/white-space:\s*normal;/);
    expect(cellRule).toMatch(/overflow-wrap:\s*normal;/);
    expect(cellRule).toMatch(/word-break:\s*normal;/);
    expect(styles).toMatch(/@media\s*\(max-width:\s*420px\)[\s\S]*min-width:\s*7rem;/);
  });

  it('draws task checkboxes with CSS boxes rather than relying on text glyph sizing', () => {
    const rule = cssRule('.cm-md-checkbox-widget');
    const checkedRule = cssRule('.cm-md-checkbox-widget.cm-md-checked::after');

    expect(rule).toMatch(/display:\s*inline-flex;/);
    expect(rule).toMatch(/width:\s*0\.85em;/);
    expect(rule).toMatch(/height:\s*0\.85em;/);
    expect(rule).toMatch(/border:\s*1\.5px\s+solid/);
    expect(checkedRule).toMatch(/content:\s*'';/);
    expect(checkedRule).toMatch(/transform:\s*rotate\(45deg\);/);
  });

  it('renders footnotes with inline superscript references and block definitions', () => {
    const refRule = cssRule('.cm-md-footnote-ref');
    const definitionRule = cssRule('.cm-md-footnote-definition');
    const backRule = cssRule('.cm-md-footnote-back');
    const bodyRule = cssRule('.cm-md-footnote-body');

    expect(refRule).toMatch(/vertical-align:\s*super;/);
    expect(refRule).toMatch(/border-radius:\s*999px;/);
    expect(refRule).toMatch(/cursor:\s*pointer;/);
    expect(definitionRule).toMatch(/display:\s*grid;/);
    expect(definitionRule).toMatch(/border-left:\s*2px\s+solid/);
    expect(definitionRule).toMatch(/padding:/);
    expect(backRule).toMatch(/display:\s*flex;/);
    expect(backRule).toMatch(/cursor:\s*pointer;/);
    expect(bodyRule).toMatch(/gap:\s*0\.45em;/);
  });
});

describe('selection highlighting theming', () => {
  it('dims the selection when the editor is not focused', () => {
    const unfocused = cssRule('.cm-editor .cm-selectionBackground');
    const focused = cssRule('.cm-editor.cm-focused .cm-selectionBackground');
    expect(unfocused).toMatch(/--vscode-editor-inactiveSelectionBackground/);
    expect(focused).toMatch(/--vscode-editor-selectionBackground/);
  });

  it('themes native text selection inside an editing table cell', () => {
    // Must out-specify CodeMirror's Prec.highest `.cm-content :focus::selection
    // { background-color: Highlight !important }` rule.
    expect(styles).toMatch(
      /\.cm-md-cell-editing:focus::selection[\s\S]*?--vscode-editor-selectionBackground[\s\S]*?!important/
    );
  });

  it('paints the frontmatter box on its layer, never as a line background over the selection', () => {
    expect(cssRule('.cm-md-frontmatter-layer .cm-md-frontmatter-box')).toMatch(/background:/);
    const lineRules = [...styles.matchAll(/([^{}]*\.cm-md-frontmatter-[^{}]*)\{([^}]*)\}/g)]
      .filter(([, selector]) => !selector.includes('cm-md-frontmatter-box'));
    expect(lineRules.length).toBeGreaterThan(0);
    for (const [, selector, body] of lineRules) {
      expect(body, selector.trim()).not.toMatch(/background/);
    }
  });
});

describe('find bar CSS invariants', () => {
  it('floats the top panel wrapper so Cmd+F never reflows the document', () => {
    const rule = cssRule('.cm-editor .cm-panels.cm-panels-top');
    expect(rule).toMatch(/position:\s*absolute;/);
    expect(rule).toMatch(/background:\s*transparent;/);
    expect(rule).toMatch(/border-bottom:\s*none;/);
    // The wrapper spans the full width; clicks must fall through to the text.
    expect(rule).toMatch(/pointer-events:\s*none;/);
    expect(cssRule('.cm-md-find')).toMatch(/pointer-events:\s*auto;/);
  });

  it('docks the bar in panes too narrow to float in, so it cannot cover text', () => {
    const docked = styles.match(
      /@media\s*\(max-width:\s*1100px\)\s*\{([\s\S]*?)\n\}/
    );
    expect(docked).not.toBeNull();
    const block = docked![1];
    // Back into normal flow: the editor shrinks and the document shifts instead
    // of the bar overlapping it.
    expect(block).toMatch(/\.cm-editor \.cm-panels\.cm-panels-top\s*\{[^}]*position:\s*sticky;/);
    // A docked strip must take clicks across its whole width.
    expect(block).toMatch(/pointer-events:\s*auto;/);
    expect(block).toMatch(/\.cm-md-find\s*\{[^}]*width:\s*100%;/);
    expect(block).toMatch(/border-radius:\s*0;/);
    expect(block).toMatch(/box-shadow:\s*none;/);
  });

  it('sizes the bar in fixed px so it does not grow with the editor zoom', () => {
    const rule = cssRule('.cm-md-find');
    expect(rule).toMatch(/font-size:\s*13px;/);
    expect(rule).not.toMatch(/font-size:[^;]*em;/);
  });

  it('hides the replace row against the row rule that sets display: flex', () => {
    expect(cssRule('.cm-md-find-row')).toMatch(/display:\s*flex;/);
    expect(cssRule('.cm-md-find-row[hidden],\n.cm-md-find-count[hidden]')).toMatch(/display:\s*none;/);
  });

  it('gives every control a keyboard focus ring', () => {
    expect(cssRule('.cm-md-find :is(button):focus-visible')).toMatch(/outline:\s*2px solid/);
  });

  it('signals field focus with a border colour as well as the color-mix halo', () => {
    // The halo uses color-mix(); the border-color change is a plain var(), so
    // focus stays visible even if a host engine ever rejected color-mix.
    const rule = cssRule('.cm-md-find-field:focus-within');
    expect(rule).toMatch(/border-color:\s*var\(--vscode-focusBorder/);
    expect(rule).toMatch(/box-shadow:[^;]*color-mix\(in srgb, var\(--vscode-focusBorder/);
  });

  it('marks a failed search on the field rather than only in the counter', () => {
    expect(cssRule('.cm-md-find-field-problem')).toMatch(/--vscode-inputValidation-errorBorder/);
  });

  it('themes search matches through the find variables, not the CodeMirror yellow', () => {
    const all = cssRule('.cm-editor .cm-searchMatch');
    const current = cssRule('.cm-editor .cm-searchMatch-selected');
    expect(all).toMatch(/--vscode-editor-findMatchHighlightBackground/);
    expect(current).toMatch(/--vscode-editor-findMatchBackground/);
    // The current match keeps a ring so it reads even while the editor is
    // unfocused and the real selection has dimmed.
    expect(current).toMatch(/--vscode-editor-findMatchBorder/);
    expect(styles).not.toMatch(/#ffff00/i);
  });

  it('honours reduced motion for the bar entrance and control transitions', () => {
    expect(styles).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.cm-md-find[\s\S]*?animation-duration:\s*1ms;[\s\S]*?transition-duration:\s*1ms;/
    );
  });

  it('names every transitioning find-bar control in the reduced-motion block', () => {
    // The disclosure button was missed once: it takes its transition from the
    // shared button rule, and only its inner .cm-md-find-icon was listed.
    // Whole selectors, not substrings: `.cm-md-find-disclosure` appears inside
    // `.cm-md-find-disclosure .cm-md-find-icon`, so a substring check passes
    // even when the button itself is missing from the block.
    const selectorsOf = (list: string) =>
      new Set(
        list
          .split(',')
          .map((selector) => selector.trim())
          .filter(Boolean)
      );

    const reduced = styles.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*([\s\S]*?)\{/);
    expect(reduced).not.toBeNull();
    const covered = selectorsOf(reduced![1]);

    const findBarBlock = styles.slice(styles.indexOf('===== Find/replace bar'));
    const transitioning = new Set<string>();
    for (const rule of findBarBlock.split('}')) {
      const brace = rule.indexOf('{');
      if (brace === -1 || !/transition:/.test(rule.slice(brace))) {
        continue;
      }
      for (const selector of selectorsOf(rule.slice(0, brace))) {
        if (selector.startsWith('.cm-md-find')) {
          transitioning.add(selector);
        }
      }
    }

    expect(transitioning.size).toBeGreaterThan(0);
    expect([...transitioning].filter((selector) => !covered.has(selector))).toEqual([]);
  });
});

describe('word count CSS invariants', () => {
  it('never starts the entrance from opacity 0, so a throttled page still shows the pill', () => {
    const hidden = cssRule('.cm-md-wordcount');
    const shown = cssRule('.cm-md-wordcount.cm-md-wordcount-shown');
    expect(hidden).toMatch(/visibility:\s*hidden;/);
    expect(shown).toMatch(/opacity:\s*1;/);
    expect(shown.match(/transition:([^;]*);/)![1]).not.toMatch(/opacity/);
  });

  it('keeps clear of the open Contents column and leaves room to scroll past it', () => {
    expect(cssRule('.cm-editor:has(> .cm-md-toc-open:not(.cm-md-toc-compact)) > .cm-md-wordcount'))
      .toMatch(/left:\s*calc\(248px \+ 14px\);/);
    expect(cssRule('.cm-editor:has(> .cm-md-wordcount-shown) .cm-content')).toMatch(/padding-bottom:/);
  });

  it('sizes the pill in fixed px so it does not grow with the editor zoom', () => {
    const rule = cssRule('.cm-md-wordcount');
    expect(rule).toMatch(/font-size:\s*12px;/);
    expect(rule).toMatch(/height:\s*26px;/);
  });

  it('honours reduced motion', () => {
    const reduced = styles.slice(styles.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.cm-md-wordcount,/);
    expect(reduced).toMatch(/\.cm-md-wordcount-characters/);
  });
});
