// Test-only entry: advance the real editor's parser without moving its caret.
// From the repo root, after npm run build:
// node -e 'require("esbuild").buildSync({entryPoints:["test/visual/selection-parse.ts"],bundle:true,format:"iife",platform:"browser",target:"es2022",define:{PACKAGE_VERSION:JSON.stringify(require("mathjax-full/package.json").version)},outfile:"/tmp/marker-selection-parse.js"})'
// python3 test/visual/selection-scroll-webkit.py /tmp/marker-parse-shots dist/embed /tmp/marker-selection-parse.js
import { createEditor } from '../../src/webview/core';
import { forceParsing, syntaxTree } from '@codemirror/language';

(window as any).MarkerEmbed = {
  create(config: any) {
    config.parent.classList.add('marker-embed');
    const editor = createEditor({ ...config, content: config.markdown,
      wordCount: false, onEdit() {}, onOpenLink() {} });
    const view = editor.view;
    (window as any).completeParsing = () => {
      const before = syntaxTree(view.state).length;
      const complete = forceParsing(view, view.state.doc.length, 5000);
      return { before, after: syntaxTree(view.state).length, complete };
    };
    return { getMarkdown: () => view.state.doc.toString() };
  },
};
