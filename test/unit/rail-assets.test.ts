import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

const indexHtml = readFileSync('macos/index.html', 'utf8');
const styles = readFileSync('src/webview/styles.css', 'utf8');
const FONTS = ['AnthropicSans-Romans-Variable-25x258.ttf', 'AnthropicSans-Italics-Variable-25x258.ttf'];

/** vitest.config.ts: whether macos/fonts/ holds the bundled font. */
declare const MARKER_BUNDLED_FONT: boolean;

describe('side rail assets', () => {
  it.skipIf(!MARKER_BUNDLED_FONT)('bundles Anthropic Sans for the Font button and defines the document font families', () => {
    for (const file of FONTS) {
      expect(existsSync(`macos/fonts/${file}`)).toBe(true);
      expect(indexHtml).toContain(`url('fonts/${file}')`);
    }
    expect(indexHtml).toMatch(/font-family: 'Anthropic Sans';[\s\S]*?font-weight: 300 800;[\s\S]*?font-style: normal;/);
    expect(indexHtml).toMatch(/font-style: italic;/);
    for (const name of ['system', 'serif', 'anthropic']) expect(indexHtml).toMatch(new RegExp(`--marker-font-${name}:`));
    expect(indexHtml).toMatch(/--marker-font-serif: ui-serif,/);
  });

  it.each(['macos/build.sh', 'macos/build_disposable.sh'])('%s copies the fonts, when present, into Resources/fonts', script => {
    const source = readFileSync(script, 'utf8');
    expect(source).toMatch(/if ls "\$DIR"\/fonts\/\*\.ttf >\/dev\/null 2>&1; then\n\s+mkdir -p "\$APP_DIR\/Contents\/Resources\/fonts"/);
    expect(source).toMatch(/cp "\$DIR"\/fonts\/\*\.ttf "\$APP_DIR\/Contents\/Resources\/fonts\/"/);
  });

  it('keeps the RAIL section right after the word count and before the change marks', () => {
    const wordCount = styles.indexOf('/* ===== Word count');
    const rail = styles.indexOf('/* ===== Side rail');
    const marks = styles.indexOf('/* ----- Change and conflict marks');
    expect(wordCount).toBeGreaterThan(-1);
    expect(rail).toBeGreaterThan(wordCount);
    expect(marks).toBeGreaterThan(rail);
    // Motion is opt-in (no-preference), so no new reduce block follows the word count's.
    expect(styles.slice(rail, marks)).not.toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(styles.slice(rail, marks)).toMatch(/prefers-reduced-motion:\s*no-preference/);
  });

  it('applies the document font to the text only, leaving code monospace', () => {
    expect(styles).toMatch(/\.cm-editor\.cm-md-font-serif \.cm-content \{\s*font-family: var\(--marker-font-serif,/);
    expect(styles).toMatch(/\.cm-editor\.cm-md-font-anthropic \.cm-content \{\s*font-family: var\(--marker-font-anthropic,/);
    expect(styles).toMatch(/\.cm-md-code[^{]*\{[^}]*font-family: var\(--code-font-family/);
  });

  it('starts transparent but focusable, and shows when shown or holding focus', () => {
    const hidden = styles.match(/\n\.cm-md-rail \{([\s\S]*?)\}/)![1];
    expect(hidden).toMatch(/opacity: 0;/);
    expect(hidden).toMatch(/pointer-events: none;/);
    // visibility: hidden would take the buttons out of keyboard reach.
    expect(hidden).not.toMatch(/visibility/);
    const shown = styles.match(/\n\.cm-md-rail\.cm-md-rail-shown,\n\.cm-md-rail:focus-within \{([\s\S]*?)\}/)![1];
    expect(shown).toMatch(/opacity: 1;/);
    expect(shown).toMatch(/pointer-events: auto;/);
  });

  it('keeps list bullets in the system font whatever the document font', () => {
    expect(styles).toMatch(/\.cm-editor\.cm-md-font-serif \.cm-md-bullet-glyph,\n\.cm-editor\.cm-md-font-anthropic \.cm-md-bullet-glyph \{\s*font-family: var\(--marker-font-system,/);
  });

  it('sizes font tiles to their names', () => {
    const tile = styles.match(/\n\.cm-md-font-tile \{([\s\S]*?)\}/)![1];
    expect(tile).toMatch(/flex: 1 0 auto;/);
    expect(tile).toMatch(/min-width: 64px;/);
    expect(tile).not.toMatch(/min-width: 0;/);
  });
});
