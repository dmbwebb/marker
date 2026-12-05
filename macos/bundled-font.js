// Whether the optional bundled font is in macos/fonts/. It is not
// redistributable, so a public checkout builds without it and the Font picker
// offers only System and New York. Shared by esbuild.js and vitest.config.ts.
const fs = require('fs');
const path = require('path');

const FONT_FILES = ['AnthropicSans-Romans-Variable-25x258.ttf', 'AnthropicSans-Italics-Variable-25x258.ttf'];
const bundledFont = FONT_FILES.every(file => fs.existsSync(path.join(__dirname, 'fonts', file)));

module.exports = { FONT_FILES, bundledFont };
