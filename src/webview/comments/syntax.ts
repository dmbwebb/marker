import type { MarkdownConfig } from '@lezer/markdown';

/**
 * A Marker anchor at a paragraph's start is inline metadata, not an HTML
 * block. The normal HTMLBlock recognizer first checks `line.next`; bypass
 * that recognizer for this one line while leaving its text and positions
 * intact. The normal paragraph/inline parsers then handle emphasis, links,
 * wrapped lines, and the HTML comments themselves. Other HTML is unchanged.
 */
export const markerCommentSyntax: MarkdownConfig = {
  parseBlock: [{
    name: 'MarkerCommentParagraph',
    before: 'HTMLBlock',
    parse(_cx, line) {
      const text = line.text.slice(line.pos);
      if (/^(?:<!--\/?c\d+-->)+[ \t]*\S/.test(text)) line.next = 0;
      return false;
    },
  }],
};
