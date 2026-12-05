/**
 * Lezer markdown extension for Obsidian-style ==highlight== syntax.
 * Modeled directly on @lezer/markdown's Strikethrough extension: a pair of
 * `==` delimiters resolves to a Highlight node containing HighlightMark
 * marks for the delimiters themselves.
 *
 * Note: this is an *inline* parser, so a line consisting solely of `=`
 * characters under paragraph text is still consumed by the block-level
 * Setext heading parser first — `==` highlights never hijack Setext
 * underlines.
 */
import type { MarkdownConfig, DelimiterType } from '@lezer/markdown';

// Same punctuation class @lezer/markdown uses for emphasis/strikethrough
// flanking checks (its `Punctuation` regex is not exported).
let punctuation = /[!"#$%&'()*+,\-.\/:;<=>?@\[\\\]^_`{|}~\xA1\u2010-\u2027]/;
try {
  punctuation = new RegExp('[\\p{S}|\\p{P}]', 'u');
} catch (_) {
  /* fall back to the ASCII-ish class above */
}

const HighlightDelim: DelimiterType = { resolve: 'Highlight', mark: 'HighlightMark' };

/**
 * An extension that implements Obsidian-style highlight syntax using
 * `==` delimiters. Styling is applied by the inline decoration module
 * (`.cm-md-highlight`), not Lezer highlight tags.
 */
export const Highlight: MarkdownConfig = {
  defineNodes: [{ name: 'Highlight' }, { name: 'HighlightMark' }],
  parseInline: [
    {
      name: 'Highlight',
      parse(cx, next, pos) {
        if (next !== 61 /* '=' */ || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) {
          return -1;
        }
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        const sBefore = /\s|^$/.test(before);
        const sAfter = /\s|^$/.test(after);
        const pBefore = punctuation.test(before);
        const pAfter = punctuation.test(after);
        return cx.addDelimiter(
          HighlightDelim,
          pos,
          pos + 2,
          !sAfter && (!pAfter || sBefore || pBefore),
          !sBefore && (!pBefore || sAfter || pAfter)
        );
      },
      after: 'Emphasis',
    },
  ],
};
