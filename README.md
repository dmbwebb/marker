# Marker

A lightweight Markdown reader and writer for the Mac.

![Marker showing a Markdown note with headings, lists, a quote and a table; the cursor sits in the title, so its # is visible](docs/screenshot.png)

Marker opens `.md` files from Finder and shows them as formatted text you can edit in place. The Markdown syntax (`**`, `#`, `[]()`) stays hidden until the cursor enters it, as in Obsidian or Typora, and every edit is saved straight back to the plain `.md` file. It suits reading and lightly editing notes, reports and the Markdown files that coding agents write.

It is a small native app (one Swift file around a WebKit view) with an editor built on [CodeMirror 6](https://codemirror.net/).

## What it does

- **Inline formatting**: headings, bold, italic, highlights (`==text==`), links, images, task lists, block quotes, Obsidian-style callouts, YAML front matter, footnotes and GFM tables, with syntax revealed only where you are typing.
- **Maths and diagrams**: LaTeX maths (`$...$` and `$$...$$`, rendered with MathJax) and Mermaid diagrams.
- **Code blocks** with syntax highlighting for most languages.
- **Comments** in the margin, Google Docs style, stored inside the Markdown file itself as HTML comments, so they travel with the file and other tools (or agents) can read and answer them.
- **Live reload with change marks**: when another program rewrites the open file, Marker reloads it and marks the lines that changed.
- **History** for files in a Git repository: compare the document with earlier commits and see who changed what.
- **Contents** outline, word count (Option-Shift-W), find and replace, a Source view for the raw Markdown, and a per-document choice of System or New York font.
- Tabs in one window, auto-save, and pasted images (saved to an `images/` folder beside the file).

## Install

Marker is built from source. You need macOS 13 or later, the Xcode Command Line Tools (`xcode-select --install`) and Node.js 20.19 or later.

```bash
git clone https://github.com/dmbwebb/marker.git
cd marker
npm ci
npm run install:macos
```

`npm run install:macos` bundles the editor, compiles the app and installs it as `/Applications/Marker.app`, replacing any earlier copy. The app is signed ad hoc on your machine, so macOS opens it without a Gatekeeper prompt.

To open Markdown files with Marker by default, choose a `.md` file in Finder, then File > Get Info > Open with > Marker > Change All. If [`duti`](https://github.com/moretension/duti) is installed, the install script does this for you.

## Other targets

The same editor also ships as:

- **A VS Code extension**: `npm run build && npm run package` produces a `.vsix` to install with Extensions > Install from VSIX.
- **An embeddable editor** (`npm run build:embed` writes `dist/embed/`): a `MarkerEmbed.create({ parent, markdown, onChange })` API for putting the editor inside another app's web view.

## Development

```bash
npm test            # unit tests (Vitest)
npm run typecheck   # TypeScript checks
npm run build       # all bundles
npm run test:visual # a standalone browser page with the editor, no app needed
```

`bash macos/build_disposable.sh MarkerDev` builds a separate copy at `/tmp/MarkerDev.app` without touching the installed app. The scripts in `test/visual/` drive the editor in WebKit with [Playwright for Python](https://playwright.dev/python/).

## Licence

MIT. See [LICENSE](LICENSE).
