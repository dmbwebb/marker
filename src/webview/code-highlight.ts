/**
 * Syntax highlighting inside fenced code blocks.
 *
 * Two exports, both wired into the shared core (core.ts):
 *
 *  - `codeLanguages` — a language registry passed to
 *    `markdown({ codeLanguages })` so fenced blocks (```python … ```)
 *    get a nested language parse. Based on @codemirror/language-data,
 *    with a few extra aliases (e.g. `py`) that matchLanguageName misses
 *    because it only matches names/aliases, never file extensions.
 *
 *  - `codeHighlighting` — a `syntaxHighlighting()` extension whose
 *    HighlightStyle covers programming-token tags ONLY (keywords,
 *    strings, comments, numbers, …). Markdown prose tags (heading,
 *    emphasis, strong, link, monospace) are deliberately NOT defined
 *    here — those are owned by the existing decoration modules.
 *
 * Colors are theme-aware: each rule uses a --vscode-* variable (set by
 * VS Code per theme; Marker defines light values in macos/index.html)
 * with a light-theme hex fallback.
 */
import { languages } from '@codemirror/language-data';
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

// Aliases missing from @codemirror/language-data. LanguageDescription
// .matchLanguageName() (used by the markdown parser to resolve fence info
// strings) matches alias/name only — "py" lives in Python's *extensions*
// list, which is never consulted, so ```py blocks would stay unhighlighted.
const EXTRA_ALIASES: Record<string, string[]> = {
  Python: ['py'],
};

/**
 * Language registry for markdown({ codeLanguages }) nested parsing.
 * Note: 'mermaid' intentionally has no entry — those blocks are owned by
 * the mermaid StateField (decorations/mermaid.ts) and must not be parsed
 * as code.
 */
export const codeLanguages: readonly LanguageDescription[] = languages.map((desc) => {
  const extra = EXTRA_ALIASES[desc.name];
  if (!extra) return desc;
  return LanguageDescription.of({
    name: desc.name,
    // desc.alias already contains the lowercased name, so this only adds
    // the extras (of() lowercases and re-appends the name; dupes are fine).
    alias: [...desc.alias, ...extra],
    extensions: desc.extensions,
    filename: desc.filename,
    load: () => desc.load(),
  });
});

/**
 * Highlight style for code tokens. Programming tags only — defining
 * markdown prose tags here (heading/emphasis/strong/link/monospace) would
 * fight the existing markdown decorations.
 */
export const codeHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: 'var(--vscode-charts-purple, #af00db)' },
  {
    tag: [t.string, t.special(t.string)],
    color: 'var(--vscode-charts-red, #a31515)',
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: 'var(--vscode-descriptionForeground, #6a737d)',
    fontStyle: 'italic',
  },
  { tag: [t.number, t.integer, t.float], color: 'var(--vscode-charts-green, #098658)' },
  { tag: [t.bool, t.null, t.atom], color: 'var(--vscode-charts-blue, #0451a5)' },
  { tag: t.propertyName, color: 'var(--vscode-charts-blue, #0451a5)' },
  { tag: t.operator, color: 'var(--vscode-editor-foreground, #383a42)' },
  { tag: [t.className, t.typeName], color: 'var(--vscode-charts-orange, #b75501)' },
  {
    tag: [t.function(t.variableName), t.definition(t.variableName), t.labelName],
    color: 'var(--vscode-charts-yellow, #795e26)',
  },
  { tag: t.regexp, color: 'var(--vscode-charts-red, #811f3f)' },
  { tag: t.meta, color: 'var(--vscode-descriptionForeground, #616161)' },
  // processingInstruction is a CHILD of meta in lezer's tag hierarchy, and
  // markdown tags all its syntax markers (HeaderMark, EmphasisMark, ListMark,
  // CodeMark, …) with it. Without this inert override the meta rule above
  // would tint every revealed markdown marker — this pins them to no styling
  // so the decoration modules keep full ownership of marker appearance.
  { tag: t.processingInstruction },
]);

/** Extension wiring the highlight style into the editor. */
export const codeHighlighting: Extension = syntaxHighlighting(codeHighlightStyle);
