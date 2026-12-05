import { defineConfig } from 'vitest/config';
import { createRequire } from 'node:module';

const { bundledFont } = createRequire(import.meta.url)('./macos/bundled-font.js');

export default defineConfig({
  // Mirrors esbuild.js: tests of the bundled font run only where its files are.
  define: { MARKER_BUNDLED_FONT: JSON.stringify(bundledFont) },
  test: {
    include: ['test/unit/**/*.test.ts'],
    globals: true,
    // Tests that create EditorView (core, bridge) need a DOM environment.
    // Decoration tests only use EditorState and work without one.
    environmentMatchGlobs: [
      // Any test file named *.dom.test.ts gets jsdom (for widget toDOM() etc.)
      ['test/unit/**/*.dom.test.ts', 'jsdom'],
      ['test/unit/core.test.ts', 'jsdom'],
      ['test/unit/macos-bridge.test.ts', 'jsdom'],
      ['test/unit/decorations/tables.test.ts', 'jsdom'],
      // Footnote/mermaid widget render tests call toDOM(), which needs a DOM.
      ['test/unit/decorations/footnotes.test.ts', 'jsdom'],
      ['test/unit/decorations/mermaid.test.ts', 'jsdom'],
    ],
  },
});
