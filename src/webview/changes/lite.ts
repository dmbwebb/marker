/**
 * A small Markdown renderer for text that is no longer in the document (a
 * removed paragraph, heading or list item), drawn struck through where it
 * used to be. It borrows Marker's own heading classes so a removed heading
 * keeps its size; inline marks are rendered, comment markers dropped (kept
 * in Source panes, which show them).
 */
import { esc } from './faces';

const COMMENT_MARKER = /<!--\/?c\d+-->/g;

/** Comment markers dropped, unless `keepMarkers` (a Source pane, which shows them). */
const markersOut = (text: string, keepMarkers: boolean): string => (keepMarkers ? text : text.replace(COMMENT_MARKER, ''));

/** Inline Markdown to HTML: code, bold, italic, strikethrough, highlight, links and images. */
export function inlineHTML(text: string, keepMarkers = false): string {
  const parts: string[] = [];
  // Code spans first, so nothing inside them is touched.
  const pieces = markersOut(text, keepMarkers).split(/(`+[^`]*`+)/);
  for (const piece of pieces) {
    if (/^`+[^`]*`+$/.test(piece)) {
      parts.push(`<code class="cm-md-chg-code">${esc(piece.replace(/^`+|`+$/g, ''))}</code>`);
      continue;
    }
    let s = esc(piece);
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '<span class="cm-md-chg-link">$1</span>');
    s = s.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '<strong>$2</strong>');
    s = s.replace(/(^|[^*\w])([*_])(?=\S)(.+?)(?<=\S)\2(?![*\w])/g, '$1<em>$3</em>');
    s = s.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<s>$1</s>');
    s = s.replace(/==(?=\S)(.+?)(?<=\S)==/g, '<mark>$1</mark>');
    parts.push(s);
  }
  return parts.join('');
}

/** Whole removed lines as rendered blocks (blank lines at the edges left out). */
export function blockHTML(text: string, keepMarkers = false): string {
  const lines = markersOut(text, keepMarkers).split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    if (fence !== null) {
      out.push(`<div class="cm-md-chg-lite-code">${esc(line) || '&nbsp;'}</div>`);
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    const open = /^\s*(```+|~~~+)/.exec(line);
    if (open) {
      fence = open[1];
      out.push(`<div class="cm-md-chg-lite-code">${esc(line)}</div>`);
      continue;
    }
    if (!line.trim()) {
      out.push('<div class="cm-md-chg-lite-gap"></div>');
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
    if (heading) {
      out.push(`<div class="cm-md-h${heading[1].length} cm-md-chg-lite-line">${inlineHTML(heading[2], keepMarkers)}</div>`);
      continue;
    }
    const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (item) {
      const depth = Math.floor(item[1].replace(/\t/g, '    ').length / 2);
      const marker = /\d/.test(item[2]) ? esc(item[2]) : item[3] !== undefined ? (item[3] === ' ' ? '☐' : '☑') : '•';
      out.push(`<div class="cm-md-chg-lite-line cm-md-chg-lite-item" style="--depth:${depth}"><span class="cm-md-chg-lite-bullet">${marker}</span><span>${inlineHTML(item[4], keepMarkers)}</span></div>`);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      out.push(`<div class="cm-md-chg-lite-line cm-md-chg-lite-quote">${inlineHTML(quote[1], keepMarkers)}</div>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) || /^\s*\$\$/.test(line)) {
      out.push(`<div class="cm-md-chg-lite-code">${esc(line)}</div>`);
      continue;
    }
    out.push(`<div class="cm-md-chg-lite-line">${inlineHTML(line, keepMarkers)}</div>`);
  }
  return out.join('');
}

/** Removed text inside a line, verbatim (line breaks as ¶, comment markers dropped). */
export function deletedInlineHTML(text: string, keepMarkers = false): string {
  return esc(markersOut(text, keepMarkers)).replace(/\n/g, '<span class="cm-md-chg-pilcrow">¶</span>');
}
