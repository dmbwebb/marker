import { EditorState, RangeSet, StateField, StateEffect, Transaction } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { renderMath } from '../math-renderer';
import { sanitizeUrl } from '../sanitize-url';
import { linkModifiers, type OpenLinkHandler } from '../link-popup';
import { stripComments } from '../comments/format';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Alignment = 'left' | 'center' | 'right' | 'none';

interface LineRange {
  from: number;
  to: number;
  /** Start of the document line, before any `> ` or list indent. */
  lineFrom: number;
}

interface TableModel {
  fromPos: number;
  toPos: number;
  headers: string[];
  rows: string[][];
  alignments: Alignment[];
  headerLine: LineRange;
  separatorLine: LineRange | null;
  bodyLines: LineRange[];
  /**
   * What starts every line after the first (`> ` in a blockquote, the indent
   * in a list item), so rewritten rows stay inside their container.
   */
  linePrefix: string;
}

export interface FocusedCell {
  tableFrom: number;
  row: number; // -1 = header row, 0..n-1 = body rows
  col: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export const setFocusedCell = StateEffect.define<FocusedCell | null>();

export const focusedCellField = StateField.define<FocusedCell | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setFocusedCell)) return e.value;
    }
    return value;
  },
});

/** Commits a table cell still being typed in (Marker commits on Escape): its text reaches the document only then. */
export function commitTableCellDraft(view: EditorView): void {
  view.dom.querySelector('.cm-md-cell-editing')?.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  );
}

type Change = { from: number; to: number; insert: string };

const FULL_PARSE_TIMEOUT_MS = 100;

// ---------------------------------------------------------------------------
// Markdown ↔ cell text
// ---------------------------------------------------------------------------

/**
 * Where the text starting with the backtick run at `s[start]` ends
 * (exclusive): the end of the code span it opens, or, when no run of the same
 * length closes it, the end of the run itself, as the backticks are then
 * literal text (CommonMark).
 */
function backtickSpanEnd(s: string, start: number): number {
  const open = backtickRun(s, start);
  let i = start + open;
  while (i < s.length) {
    if (s[i] !== '`') {
      i++;
      continue;
    }
    const run = backtickRun(s, i);
    if (run === open) return i + run;
    i += run;
  }
  return start + open;
}

/** Length of the backtick run at `s[start]`. */
function backtickRun(s: string, start: number): number {
  let n = 0;
  while (s[start + n] === '`') n++;
  return n;
}

/** Split a markdown table row line into raw cell strings. */
export function splitRowIntoCells(text: string): string[] {
  // Strip the leading/trailing pipe (allow whitespace around)
  let s = text.replace(/^\s*\|/, '').replace(/\|\s*$/, '');
  // Split on unescaped pipes that are NOT inside an inline code span.
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      buf += ch + s[i + 1];
      i++;
      continue;
    }
    if (ch === '`') {
      // A pipe inside a code span is literal cell text, not a column
      // separator; an unclosed backtick run is plain text.
      const to = backtickSpanEnd(s, i);
      buf += s.slice(i, to);
      i = to - 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

/** Encode a cell value back to markdown source (escape pipes). */
export function encodeCell(text: string): string {
  // Trim newlines (cells can't span lines), then escape every unescaped pipe
  // that is a column separator. Pipes inside an inline code span (`...`) are
  // literal code, not separators, and must NOT be escaped — otherwise a cell
  // like `a|b` would round-trip to `a\|b` and render a visible backslash. This
  // mirrors the backtick-awareness of splitRowIntoCells (the two must agree).
  const collapsed = text.replace(/\r?\n/g, ' ');
  let out = '';
  for (let i = 0; i < collapsed.length; i++) {
    const ch = collapsed[i];
    if (ch === '\\' && i + 1 < collapsed.length) {
      // Preserve an already-escaped character (e.g. "\|") verbatim.
      out += ch + collapsed[i + 1];
      i++;
      continue;
    }
    if (ch === '`') {
      const to = backtickSpanEnd(collapsed, i);
      out += collapsed.slice(i, to);
      i = to - 1;
      continue;
    }
    if (ch === '|') {
      out += '\\|';
      continue;
    }
    out += ch;
  }
  return out;
}

/** Build a row line from cells, padded to the given width. */
function buildRowLine(cells: string[], width: number): string {
  const padded = [...cells];
  while (padded.length < width) padded.push('');
  if (padded.length > width) padded.length = width;
  return '| ' + padded.map(encodeCell).join(' | ') + ' |';
}

function buildSeparatorLine(alignments: Alignment[]): string {
  return (
    '| ' +
    alignments
      .map((a) => {
        switch (a) {
          case 'left':
            return ':---';
          case 'center':
            return ':---:';
          case 'right':
            return '---:';
          default:
            return '---';
        }
      })
      .join(' | ') +
    ' |'
  );
}

/** Parse separator row to extract column alignments. Empty array if no separator. */
function parseAlignments(text: string): Alignment[] {
  const parts = splitRowIntoCells(text);
  return parts.map((p) => {
    const t = p.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return 'none';
  });
}

// ---------------------------------------------------------------------------
// Parse a Lezer Table node into our TableModel
// ---------------------------------------------------------------------------

function parseTable(state: EditorState, tableNode: SyntaxNode): TableModel | null {
  let headerLine: LineRange | null = null;
  let separatorLine: LineRange | null = null;
  const bodyLines: LineRange[] = [];
  let headers: string[] = [];
  const rows: string[][] = [];
  let alignments: Alignment[] = [];

  const cursor = tableNode.cursor();
  if (!cursor.firstChild()) return null;

  do {
    const lineRange = { from: cursor.from, to: cursor.to, lineFrom: state.doc.lineAt(cursor.from).from };
    if (cursor.name === 'TableHeader') {
      headerLine = lineRange;
      headers = splitRowIntoCells(state.doc.sliceString(cursor.from, cursor.to));
    } else if (cursor.name === 'TableDelimiter') {
      separatorLine = lineRange;
      alignments = parseAlignments(state.doc.sliceString(cursor.from, cursor.to));
    } else if (cursor.name === 'TableRow') {
      bodyLines.push(lineRange);
      rows.push(splitRowIntoCells(state.doc.sliceString(cursor.from, cursor.to)));
    }
  } while (cursor.nextSibling());

  if (!headerLine || headers.length === 0) return null;

  // Pad alignments to header width
  while (alignments.length < headers.length) alignments.push('none');

  return {
    fromPos: tableNode.from,
    toPos: tableNode.to,
    headers,
    rows,
    alignments,
    headerLine,
    separatorLine,
    bodyLines,
    linePrefix: separatorLine ? state.doc.sliceString(separatorLine.lineFrom, separatorLine.from) : '',
  };
}

/** Joins table lines, repeating the container prefix on every line after the first. */
function joinTableLines(model: TableModel, lines: string[]): string {
  return lines.join('\n' + model.linePrefix);
}

// ---------------------------------------------------------------------------
// Inline rendering — bold/italic/strike/code/math/links
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Render markdown inline formatting to HTML.
 * Handles **bold**, *italic*, ~~strike~~, `code`, $math$, [text](url).
 */
function renderInlineMarkdown(text: string): string {
  const placeholders: string[] = [];
  // Placeholders nest (a link label holds code or maths), so restore deeply;
  // the depth cap is a backstop, as each one only holds earlier ones.
  const restore = (html: string, depth: number): string =>
    html.replace(/\x00PH(\d+)\x00/g, (_m, idx: string) =>
      depth > placeholders.length ? '' : restore(placeholders[parseInt(idx, 10)] ?? '', depth + 1));
  // NUL becomes U+FFFD (CommonMark), so the text cannot forge a placeholder.
  return restore(renderInlineWithPlaceholders(text.replace(/\x00/g, '�'), placeholders, new Map()), 0);
}

/**
 * A link destination or title as plain text: backslash escapes back to their
 * characters, or null when it holds code or maths, which never belong there.
 */
function placeholdersToText(text: string, escapes: Map<number, string>): string | null {
  const plain = text.replace(/\x00PH(\d+)\x00/g, (m, idx: string) => escapes.get(parseInt(idx, 10)) ?? m);
  return plain.includes('\x00') ? null : plain;
}

function renderInlineWithPlaceholders(text: string, placeholders: string[], escapes: Map<number, string>): string {
  function placeholder(rendered: string): string {
    const idx = placeholders.length;
    placeholders.push(rendered);
    return `\x00PH${idx}\x00`;
  }

  // Comment markers an agent put inside a cell stay hidden, as in the text.
  // An escaped pipe is a plain pipe once the row is split (GFM), code included.
  let processed = text.replace(/<!--\/?c\d+-->/g, '').replace(/\\\|/g, '|');

  // Code spans first (so $/[ inside code aren't treated as math/links)
  processed = processed.replace(/`([^`]+)`/g, (_m, code: string) =>
    placeholder(`<code class="cm-md-table-code">${escapeHtml(code)}</code>`)
  );

  // Display math
  processed = processed.replace(/\$\$([\s\S]+?)\$\$/g, (_m, latex: string) =>
    placeholder(renderMath(latex, true))
  );

  // Inline math, with math.ts's Pandoc delimiter rules so dollar amounts
  // ("$5 to $10") and escaped dollars stay text
  processed = processed.replace(
    /(?<![$\\])\$(?![\s$])((?:[^$\\]|\\.)+?)(?<=\S)\$(?![\d$])/g,
    (_m, latex: string) => placeholder(renderMath(latex, false))
  );

  // Backslash escapes (after code and maths, which keep their backslashes):
  // the character shows literally and starts no emphasis or link.
  processed = processed.replace(/\\([!-/:-@[-`{-~])/g, (_m, ch: string) => {
    escapes.set(placeholders.length, ch);
    return placeholder(escapeHtml(ch));
  });

  // Links: [text](url)
  processed = processed.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (match, label: string, rawUrl: string, rawTitle?: string) => {
      // The destination is sanitized as the characters it stands for
      // (javascript\:… is javascript:…); code or maths in it, or in the
      // title, leaves the whole link as text.
      const url = placeholdersToText(rawUrl, escapes);
      const title = rawTitle === undefined ? '' : placeholdersToText(rawTitle, escapes);
      if (url === null || title === null) return match;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      // Render label content recursively (bold/italic inside link), sharing
      // the placeholders its code and maths already became.
      const inner = renderInlineWithPlaceholders(label, placeholders, escapes);
      const safeUrl = escapeHtml(sanitizeUrl(url));
      return placeholder(
        `<a class="cm-md-table-link" data-href="${safeUrl}" href="${safeUrl}"${titleAttr}>${inner}</a>`
      );
    }
  );

  // Now escape what remains, then apply text-level formatting
  let html = escapeHtml(processed);
  html = html.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_]+?)__/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*]+?)\*(?!\*)/g, '$1<em>$2</em>');
  html = html.replace(/(^|[^_])_([^_]+?)_(?!_)/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~]+?)~~/g, '<del>$1</del>');
  html = html.replace(/==([^=]+?)==/g, '<span class="cm-md-highlight">$1</span>');
  return html;
}

// ---------------------------------------------------------------------------
// TableWidget
// ---------------------------------------------------------------------------

/**
 * Snapshot of structural data used for `eq()`.
 * If the snapshot is identical, we skip a DOM rebuild — preserving cell focus,
 * caret position, multi-cell selection, etc.
 */
function snapshotKey(model: TableModel): string {
  return JSON.stringify({
    h: model.headers,
    r: model.rows,
    a: model.alignments,
    f: model.fromPos,
    t: model.toPos,
  });
}

const TABLE_SINGLE_LINE_ROW_HEIGHT = 31;
const TABLE_EXTRA_VISUAL_LINE_HEIGHT = 22;
const TABLE_WIDGET_VERTICAL_PADDING = 20;
const TABLE_ESTIMATED_CHARS_PER_VISUAL_LINE = 105;
const TABLE_MIN_CHARS_PER_CELL_LINE = 12;

function estimateRenderedCellText(rawText: string): string {
  return rawText
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`$]/g, '')
    .trim();
}

function estimateWrappedLineCount(text: string, charsPerLine: number): number {
  const trimmedText = text.trim();
  if (trimmedText.length === 0) return 1;

  const words = trimmedText.split(/\s+/);
  let lines = 1;
  let currentLineLength = 0;
  for (const word of words) {
    const nextLength = currentLineLength === 0 ? word.length : currentLineLength + 1 + word.length;
    if (currentLineLength > 0 && nextLength > charsPerLine) {
      lines++;
      currentLineLength = Math.min(word.length, charsPerLine);
    } else {
      currentLineLength = nextLength;
    }
  }
  return lines;
}

function estimateColumnCharBudgets(renderedRows: string[][], columnCount: number): number[] {
  const maxCellLengths = Array.from({ length: columnCount }, () => 1);
  for (const row of renderedRows) {
    for (let col = 0; col < columnCount; col++) {
      maxCellLengths[col] = Math.max(maxCellLengths[col], (row[col] ?? '').length);
    }
  }

  const totalMaxLength = maxCellLengths.reduce((sum, length) => sum + length, 0);
  const equalColumnChars = Math.ceil(TABLE_ESTIMATED_CHARS_PER_VISUAL_LINE / columnCount);
  const maxColumnChars = columnCount <= 2
    ? TABLE_ESTIMATED_CHARS_PER_VISUAL_LINE
    : Math.max(TABLE_MIN_CHARS_PER_CELL_LINE, Math.floor(equalColumnChars * 0.9));
  return maxCellLengths.map((length) => {
    const proportionalChars = Math.floor(
      (TABLE_ESTIMATED_CHARS_PER_VISUAL_LINE * length) / totalMaxLength
    );
    return Math.min(
      maxColumnChars,
      Math.max(TABLE_MIN_CHARS_PER_CELL_LINE, proportionalChars)
    );
  });
}

function estimateRowVisualLineCount(renderedCells: string[], columnCharBudgets: number[]): number {
  const tableWideLines = estimateWrappedLineCount(
    renderedCells.join(' '),
    TABLE_ESTIMATED_CHARS_PER_VISUAL_LINE
  );

  let cellLines = 1;
  for (let col = 0; col < renderedCells.length; col++) {
    const charsPerLine = columnCharBudgets[col] ?? TABLE_MIN_CHARS_PER_CELL_LINE;
    cellLines = Math.max(cellLines, estimateWrappedLineCount(renderedCells[col], charsPerLine));
  }

  return Math.max(tableWideLines, cellLines);
}

function estimateTableHeight(model: TableModel): number {
  const rows = [model.headers, ...model.rows];
  const renderedRows = rows.map((row) => row.map(estimateRenderedCellText));
  const columnCount = Math.max(1, model.headers.length);
  const columnCharBudgets = estimateColumnCharBudgets(renderedRows, columnCount);
  const visualLines = renderedRows.reduce(
    (sum, row) => sum + estimateRowVisualLineCount(row, columnCharBudgets),
    0
  );
  const extraVisualLines = Math.max(0, visualLines - renderedRows.length);
  return (
    renderedRows.length * TABLE_SINGLE_LINE_ROW_HEIGHT +
    extraVisualLines * TABLE_EXTRA_VISUAL_LINE_HEIGHT +
    TABLE_WIDGET_VERTICAL_PADDING
  );
}

class TableWidget extends WidgetType {
  readonly key: string;
  private readonly heightEstimate: number;

  constructor(public readonly model: TableModel) {
    super();
    this.key = snapshotKey(model);
    this.heightEstimate = estimateTableHeight(model);
  }

  eq(other: TableWidget): boolean {
    return this.key === other.key;
  }

  toDOM(_view: EditorView): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-table-wrapper';
    wrapper.dataset.tableFrom = String(this.model.fromPos);
    wrapper.dataset.tableTo = String(this.model.toPos);
    // Make the wrapper opaque to CodeMirror selection logic — we manage
    // selection inside the widget ourselves.
    wrapper.contentEditable = 'false';

    const table = document.createElement('table');
    table.className = 'cm-md-table-widget';
    table.dataset.tableFrom = String(this.model.fromPos);

    // Header
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headerRow.dataset.row = '-1';
    for (let c = 0; c < this.model.headers.length; c++) {
      const th = buildCellElement(
        'th',
        this.model.headers[c],
        -1,
        c,
        this.model.fromPos,
        this.model.alignments[c] || 'none'
      );
      headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);

    // Body
    const tbody = document.createElement('tbody');
    for (let r = 0; r < this.model.rows.length; r++) {
      const tr = document.createElement('tr');
      tr.dataset.row = String(r);
      const row = this.model.rows[r];
      for (let c = 0; c < this.model.headers.length; c++) {
        const td = buildCellElement(
          'td',
          row[c] || '',
          r,
          c,
          this.model.fromPos,
          this.model.alignments[c] || 'none'
        );
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    wrapper.appendChild(table);
    wrapper.appendChild(buildAddButton('add-col', 'Add column', this.model.fromPos));
    wrapper.appendChild(buildAddButton('add-row', 'Add row', this.model.fromPos));

    return wrapper;
  }

  get estimatedHeight(): number {
    return this.heightEstimate;
  }

  ignoreEvent(event: Event): boolean {
    // Keys, clipboard and input in a cell being edited belong to the cell's
    // own text. Left to CodeMirror, its keymap and clipboard handlers act on
    // the document selection outside the table: Backspace deleted the
    // character before that caret and Cut removed its whole line.
    const target = event.target;
    return target instanceof Element && target.closest('.cm-md-cell-editing') !== null;
  }
}

function buildAddButton(action: 'add-row' | 'add-col', title: string, tableFrom: number): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = action === 'add-row' ? 'cm-md-table-add-row' : 'cm-md-table-add-col';
  btn.title = title;
  btn.dataset.tableFrom = String(tableFrom);
  btn.dataset.action = action;
  btn.textContent = '+';
  return btn;
}

function buildCellElement(
  tag: 'th' | 'td',
  rawText: string,
  row: number,
  col: number,
  tableFrom: number,
  alignment: Alignment
): HTMLElement {
  const cell = document.createElement(tag);
  cell.dataset.row = String(row);
  cell.dataset.col = String(col);
  cell.dataset.tableFrom = String(tableFrom);
  cell.dataset.raw = rawText;
  if (alignment !== 'none') {
    cell.style.textAlign = alignment;
    cell.dataset.align = alignment;
  }
  // Render mode: HTML rendering of inline markdown
  cell.innerHTML = renderInlineMarkdown(rawText);
  return cell;
}

// ---------------------------------------------------------------------------
// Decoration computation
// ---------------------------------------------------------------------------

/**
 * Compute table decorations for the given state. Tables ALWAYS render as
 * widgets (no fallback to raw markdown when cursor is "on" the table line) —
 * editing happens through contenteditable cells inside the widget.
 *
 * Exported for unit testing.
 */
export function getTableDecorations(state: EditorState): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];

  tree.iterate({
    enter(node) {
      if (node.name !== 'Table') return;

      const parsed = parseTable(state, node.node);
      if (!parsed) return false;

      decorations.push({
        from: node.from,
        to: node.to,
        decoration: Decoration.replace({
          widget: new TableWidget(parsed),
          block: true,
        }),
      });

      return false;
    },
  });

  decorations.sort((a, b) => a.from - b.from || a.to - b.to);

  return RangeSet.of(decorations.map((d) => d.decoration.range(d.from, d.to)));
}

export const tableDecorationField = StateField.define<DecorationSet>({
  create(state) {
    return getTableDecorations(state);
  },
  update(value, tr) {
    if (tr.docChanged) {
      return getTableDecorations(tr.state);
    }
    return value;
  },
  provide(field) {
    return EditorView.decorations.from(field);
  },
});

// ---------------------------------------------------------------------------
// Mutation helpers — surgical edits to the underlying markdown source
// ---------------------------------------------------------------------------

/** Rewrite the whole table with new headers / alignments / body rows. */
function rebuildTable(
  model: TableModel,
  headers: string[],
  alignments: Alignment[],
  rows: string[][]
): Change {
  const width = headers.length;
  const lines = [
    buildRowLine(headers, width),
    buildSeparatorLine(alignments),
    ...rows.map((r) => buildRowLine(r, width)),
  ];
  return { from: model.fromPos, to: model.toPos, insert: joinTableLines(model, lines) };
}

/** Replace a single cell's raw text. */
export function buildCellChange(model: TableModel, row: number, col: number, newText: string): Change {
  const cells = row === -1 ? [...model.headers] : [...model.rows[row]];
  while (cells.length <= col) cells.push('');
  cells[col] = newText.trim();
  const line = row === -1 ? model.headerLine : model.bodyLines[row];
  return {
    from: line.from,
    to: line.to,
    // Cells past the header's width never show (GFM ignores them); keep them
    // rather than silently deleting them with an edit to a visible cell.
    insert: buildRowLine(cells, Math.max(model.headers.length, cells.length)),
  };
}

/** Insert a new empty row at `index` (0..rows.length). */
export function buildInsertRowChange(model: TableModel, index: number): Change {
  const newLine = buildRowLine(new Array(model.headers.length).fill(''), model.headers.length);
  if (index >= model.bodyLines.length) {
    // Append after last body row (or after separator if no body)
    const lastLine = model.bodyLines.length > 0
      ? model.bodyLines[model.bodyLines.length - 1]
      : model.separatorLine || model.headerLine;
    return { from: lastLine.to, to: lastLine.to, insert: '\n' + model.linePrefix + newLine };
  }
  const target = model.bodyLines[index];
  return { from: target.from, to: target.from, insert: newLine + '\n' + model.linePrefix };
}

/** Delete a body row. */
export function buildDeleteRowChange(model: TableModel, index: number): Change | null {
  if (index < 0 || index >= model.bodyLines.length) return null;
  const target = model.bodyLines[index];
  // Delete the whole line (with any `> ` or indent) and its preceding newline
  return { from: target.lineFrom - 1, to: target.to, insert: '' };
}

/** Insert a column at `index` (0..headers.length). */
export function buildInsertColumnChange(model: TableModel, index: number): Change {
  const headers = [...model.headers];
  headers.splice(index, 0, '');
  const alignments = [...model.alignments];
  alignments.splice(index, 0, 'none');
  const rows = model.rows.map((row) => {
    const cells = [...row];
    cells.splice(index, 0, '');
    return cells;
  });
  return rebuildTable(model, headers, alignments, rows);
}

/** Delete a column. */
export function buildDeleteColumnChange(model: TableModel, index: number): Change | null {
  if (index < 0 || index >= model.headers.length) return null;
  if (model.headers.length === 1) return null; // refuse to delete the last column
  const headers = [...model.headers];
  headers.splice(index, 1);
  const alignments = [...model.alignments];
  alignments.splice(index, 1);
  const rows = model.rows.map((row) => {
    const cells = [...row];
    cells.splice(index, 1);
    return cells;
  });
  return rebuildTable(model, headers, alignments, rows);
}

/** Swap items `i` and `j` in a copy of `arr`. */
function swap<T>(arr: T[], i: number, j: number): T[] {
  const result = [...arr];
  [result[i], result[j]] = [result[j], result[i]];
  return result;
}

/** Move a row by delta (+1 down / -1 up). */
export function buildMoveRowChange(model: TableModel, index: number, delta: -1 | 1): Change | null {
  const target = index + delta;
  if (index < 0 || index >= model.rows.length) return null;
  if (target < 0 || target >= model.rows.length) return null;
  const rows = swap(model.rows.map((r) => [...r]), index, target);
  return rebuildTable(model, model.headers, model.alignments, rows);
}

/** Move a column by delta. */
export function buildMoveColumnChange(model: TableModel, index: number, delta: -1 | 1): Change | null {
  const target = index + delta;
  if (index < 0 || index >= model.headers.length) return null;
  if (target < 0 || target >= model.headers.length) return null;
  const width = model.headers.length;
  const headers = swap(model.headers, index, target);
  const alignments = swap(model.alignments, index, target);
  const rows = model.rows.map((row) => {
    const padded = [...row];
    while (padded.length < width) padded.push('');
    return swap(padded, index, target);
  });
  return rebuildTable(model, headers, alignments, rows);
}

/** Set a column's alignment. */
export function buildSetAlignmentChange(model: TableModel, index: number, alignment: Alignment): Change | null {
  if (index < 0 || index >= model.alignments.length) return null;
  const alignments = [...model.alignments];
  alignments[index] = alignment;
  if (model.separatorLine) {
    return {
      from: model.separatorLine.from,
      to: model.separatorLine.to,
      insert: buildSeparatorLine(alignments),
    };
  }
  // No separator line — insert one after header
  return {
    from: model.headerLine.to,
    to: model.headerLine.to,
    insert: '\n' + buildSeparatorLine(alignments),
  };
}

// ---------------------------------------------------------------------------
// Clipboard formatting
// ---------------------------------------------------------------------------

interface CellRange {
  minRow: number; // -1 = header
  maxRow: number;
  minCol: number;
  maxCol: number;
}

/** Build a markdown sub-table from a cell range. */
export function buildMarkdownFragment(model: TableModel, sel: CellRange): string {
  const headers: string[] = [];
  const alignments: Alignment[] = [];
  for (let c = sel.minCol; c <= sel.maxCol; c++) {
    if (sel.minRow === -1) {
      headers.push(model.headers[c] ?? '');
    } else {
      headers.push('');
    }
    alignments.push(model.alignments[c] ?? 'none');
  }

  const rows: string[][] = [];
  const rowStart = sel.minRow === -1 ? 0 : sel.minRow;
  for (let r = rowStart; r <= sel.maxRow; r++) {
    if (r < 0 || r >= model.rows.length) continue;
    const row: string[] = [];
    for (let c = sel.minCol; c <= sel.maxCol; c++) {
      row.push(model.rows[r][c] ?? '');
    }
    rows.push(row);
  }

  const width = headers.length;
  const lines: string[] = [
    buildRowLine(headers, width),
    buildSeparatorLine(alignments),
    ...rows.map((r) => buildRowLine(r, width)),
  ];
  return lines.join('\n');
}

/** Build an HTML <table> fragment from a cell range. */
export function buildHtmlFragment(model: TableModel, sel: CellRange): string {
  let html = '<table>';
  if (sel.minRow === -1) {
    html += '<thead><tr>';
    for (let c = sel.minCol; c <= sel.maxCol; c++) {
      const align = model.alignments[c] || 'none';
      const style = align !== 'none' ? ` style="text-align:${align}"` : '';
      html += `<th${style}>${renderInlineMarkdown(model.headers[c] ?? '')}</th>`;
    }
    html += '</tr></thead>';
  }
  html += '<tbody>';
  const rowStart = sel.minRow === -1 ? 0 : sel.minRow;
  for (let r = rowStart; r <= sel.maxRow; r++) {
    if (r < 0 || r >= model.rows.length) continue;
    html += '<tr>';
    for (let c = sel.minCol; c <= sel.maxCol; c++) {
      const align = model.alignments[c] || 'none';
      const style = align !== 'none' ? ` style="text-align:${align}"` : '';
      html += `<td${style}>${renderInlineMarkdown(model.rows[r][c] ?? '')}</td>`;
    }
    html += '</tr>';
  }
  html += '</tbody></table>';
  return html;
}

// ---------------------------------------------------------------------------
// View-side interaction handler — clicks, drag-select, copy, keyboard
// ---------------------------------------------------------------------------

/** Locate a parsed table at the given doc position (table start). */
function findModelAt(state: EditorState, tableFrom: number): TableModel | null {
  const tree = syntaxTree(state);
  let result: TableModel | null = null;
  tree.iterate({
    from: tableFrom,
    to: tableFrom + 1,
    enter(node) {
      if (node.name === 'Table' && node.from === tableFrom) {
        result = parseTable(state, node.node);
        return false;
      }
      return undefined;
    },
  });
  return result;
}

interface DragState {
  tableFrom: number;
  startRow: number;
  startCol: number;
  curRow: number;
  curCol: number;
  inCellTextDrag: boolean;
}

interface OpenLinkOpts {
  onOpenLink?: OpenLinkHandler;
  onLinkClick?: (view: EditorView, pos: number, anchor: DOMRect) => boolean;
}

export function tableInteraction(opts: OpenLinkOpts = {}) {
  return ViewPlugin.fromClass(
    class {
      private view: EditorView;
      private dragState: DragState | null = null;
      private mousedownHandler: (e: MouseEvent) => void;
      private mousemoveHandler: (e: MouseEvent) => void;
      private mouseupHandler: (e: MouseEvent) => void;
      private keydownHandler: (e: KeyboardEvent) => void;
      private copyHandler: (e: ClipboardEvent) => void;
      private cutHandler: (e: ClipboardEvent) => void;
      private pasteHandler: (e: ClipboardEvent) => void;
      private contextHandler: (e: MouseEvent) => void;
      private clickHandler: (e: MouseEvent) => void;
      private focusOutHandler: (e: FocusEvent) => void;
      private menuEl: HTMLElement | null = null;
      private menuDismissHandler: ((e: MouseEvent) => void) | null = null;
      // One-shot window mouseup listener attached while a drag is in progress,
      // so a mouse released outside view.dom still ends the drag (BUG A).
      private windowMouseUpHandler: (() => void) | null = null;

      constructor(view: EditorView) {
        this.view = view;
        this.mousedownHandler = this.onMouseDown.bind(this);
        this.mousemoveHandler = this.onMouseMove.bind(this);
        this.mouseupHandler = this.onMouseUp.bind(this);
        this.keydownHandler = this.onKeyDown.bind(this);
        this.copyHandler = this.onCopy.bind(this);
        this.cutHandler = this.onCut.bind(this);
        this.pasteHandler = this.onPaste.bind(this);
        this.contextHandler = this.onContextMenu.bind(this);
        this.clickHandler = this.onClick.bind(this);
        this.focusOutHandler = this.onFocusOut.bind(this);

        view.dom.addEventListener('mousedown', this.mousedownHandler, true);
        view.dom.addEventListener('mousemove', this.mousemoveHandler, true);
        view.dom.addEventListener('mouseup', this.mouseupHandler, true);
        view.dom.addEventListener('keydown', this.keydownHandler, true);
        view.dom.addEventListener('copy', this.copyHandler, true);
        view.dom.addEventListener('cut', this.cutHandler, true);
        view.dom.addEventListener('paste', this.pasteHandler, true);
        view.dom.addEventListener('contextmenu', this.contextHandler, true);
        view.dom.addEventListener('click', this.clickHandler, true);
        view.dom.addEventListener('focusout', this.focusOutHandler, true);
        view.dom.addEventListener('beforeinput', this.onBeforeInput, true);
      }

      /**
       * A cell holds Markdown source as plain text: rich formatting commands
       * (Cmd+B in Chromium) would only style the screen and vanish on commit.
       */
      private onBeforeInput = (e: InputEvent): void => {
        const target = e.target as Element | null;
        if (e.inputType.startsWith('format') && target?.closest?.('.cm-md-cell-editing')) e.preventDefault();
      };

      destroy() {
        this.view.dom.removeEventListener('mousedown', this.mousedownHandler, true);
        this.view.dom.removeEventListener('mousemove', this.mousemoveHandler, true);
        this.view.dom.removeEventListener('mouseup', this.mouseupHandler, true);
        this.view.dom.removeEventListener('keydown', this.keydownHandler, true);
        this.view.dom.removeEventListener('copy', this.copyHandler, true);
        this.view.dom.removeEventListener('cut', this.cutHandler, true);
        this.view.dom.removeEventListener('paste', this.pasteHandler, true);
        this.view.dom.removeEventListener('contextmenu', this.contextHandler, true);
        this.view.dom.removeEventListener('click', this.clickHandler, true);
        this.view.dom.removeEventListener('focusout', this.focusOutHandler, true);
        this.view.dom.removeEventListener('beforeinput', this.onBeforeInput, true);
        this.endDrag();
        this.dismissMenu();
      }

      update(update: ViewUpdate) {
        // A doc change mid-drag rebuilds the table widget, leaving dragState
        // pointing at stale offsets / detached DOM. Cancel the drag (BUG E).
        if (update.docChanged && this.dragState) {
          this.endDrag();
        }
      }

      // ----- Helpers -----

      private cellFromEvent(e: Event): HTMLElement | null {
        const target = e.target as HTMLElement | null;
        if (!target) return null;
        return target.closest<HTMLElement>('td[data-row], th[data-row]');
      }

      private wrapperFromEvent(e: Event): HTMLElement | null {
        const target = e.target as HTMLElement | null;
        if (!target) return null;
        return target.closest<HTMLElement>('.cm-md-table-wrapper');
      }

      private getCellInfo(cell: HTMLElement): { tableFrom: number; row: number; col: number } | null {
        const tableFrom = Number(cell.dataset.tableFrom);
        const row = Number(cell.dataset.row);
        const col = Number(cell.dataset.col);
        if (Number.isNaN(tableFrom) || Number.isNaN(row) || Number.isNaN(col)) return null;
        return { tableFrom, row, col };
      }

      private clearSelection(table: HTMLElement) {
        table
          .querySelectorAll<HTMLElement>('.cm-md-cell-selected')
          .forEach((el) => el.classList.remove('cm-md-cell-selected'));
      }

      /** Clear cell-selection highlights across every table in the view. */
      private clearAllSelections() {
        this.clearSelection(this.view.dom);
      }

      private applySelection(table: HTMLElement, sel: CellRange) {
        this.clearSelection(table);
        const cells = table.querySelectorAll<HTMLElement>('td[data-row], th[data-row]');
        cells.forEach((c) => {
          const r = Number(c.dataset.row);
          const co = Number(c.dataset.col);
          if (r >= sel.minRow && r <= sel.maxRow && co >= sel.minCol && co <= sel.maxCol) {
            c.classList.add('cm-md-cell-selected');
          }
        });
      }

      private getCurrentSelection(table: HTMLElement): CellRange | null {
        const cells = table.querySelectorAll<HTMLElement>('.cm-md-cell-selected');
        if (cells.length === 0) return null;
        let minRow = Infinity, maxRow = -Infinity, minCol = Infinity, maxCol = -Infinity;
        cells.forEach((c) => {
          const r = Number(c.dataset.row);
          const co = Number(c.dataset.col);
          if (r < minRow) minRow = r;
          if (r > maxRow) maxRow = r;
          if (co < minCol) minCol = co;
          if (co > maxCol) maxCol = co;
        });
        return { minRow, maxRow, minCol, maxCol };
      }

      private getTableModel(tableFrom: number): TableModel | null {
        return findModelAt(this.view.state, tableFrom);
      }

      private flushFocusedCell(): void {
        const focused = this.view.state.field(focusedCellField, false);
        if (!focused) return;
        const cellEl = this.findCellEl(focused.tableFrom, focused.row, focused.col);
        if (!cellEl) return;
        // Only flush a genuinely in-progress editor. If the DOM was rebuilt to
        // render mode between blur and this (deferred) flush, cellEl.textContent
        // is the RENDERED text (e.g. "b" for "**b**") — writing it back as
        // source would corrupt the markdown (BUG F). Clear focus tracking only.
        if (!cellEl.isContentEditable && !cellEl.classList.contains('cm-md-cell-editing')) {
          this.view.dispatch({ effects: setFocusedCell.of(null) });
          return;
        }
        const newText = cellEl.textContent ?? '';
        const model = this.getTableModel(focused.tableFrom);
        if (!model) return;
        const orig = focused.row === -1 ? model.headers[focused.col] : model.rows[focused.row]?.[focused.col];
        if (orig !== undefined && orig.trim() === newText.trim()) {
          // No change — just clear focus tracking.
          this.view.dispatch({ effects: setFocusedCell.of(null) });
          return;
        }
        const change = buildCellChange(model, focused.row, focused.col, newText);
        this.view.dispatch({
          changes: change,
          effects: setFocusedCell.of(null),
        });
      }

      private enterEditMode(cellEl: HTMLElement, placeCaretAt: { x: number; y: number } | 'start' | 'end'): void {
        if (this.view.state.readOnly) return;
        const info = this.getCellInfo(cellEl);
        if (!info) return;
        // Replace rendered HTML with raw markdown source for editing.
        const raw = cellEl.dataset.raw ?? '';
        cellEl.textContent = raw;
        // Plain text only where supported (WebKit, Chromium): no rich drops,
        // pastes or formatting that commit would flatten.
        try {
          cellEl.contentEditable = 'plaintext-only';
        } catch {
          // Unsupported value: falls back to 'true' below.
        }
        if (cellEl.contentEditable !== 'plaintext-only') cellEl.contentEditable = 'true';
        cellEl.classList.add('cm-md-cell-editing');
        cellEl.focus();

        // Place caret
        try {
          const sel = window.getSelection();
          if (!sel) return;
          const range = document.createRange();
          if (placeCaretAt === 'start') {
            range.setStart(cellEl, 0);
            range.collapse(true);
          } else if (placeCaretAt === 'end') {
            range.selectNodeContents(cellEl);
            range.collapse(false);
          } else {
            const docAny = document as Document & {
              caretRangeFromPoint?: (x: number, y: number) => Range | null;
            };
            const r = docAny.caretRangeFromPoint?.(placeCaretAt.x, placeCaretAt.y);
            if (r && cellEl.contains(r.startContainer)) {
              range.setStart(r.startContainer, r.startOffset);
              range.collapse(true);
            } else {
              range.selectNodeContents(cellEl);
              range.collapse(false);
            }
          }
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {
          // best-effort caret placement
        }

        this.view.dispatch({
          effects: setFocusedCell.of({ tableFrom: info.tableFrom, row: info.row, col: info.col }),
        });
      }

      private leaveEditMode(cellEl: HTMLElement): void {
        cellEl.contentEditable = 'false';
        cellEl.classList.remove('cm-md-cell-editing');
      }

      private findCellEl(tableFrom: number, row: number, col: number): HTMLElement | null {
        return this.view.dom.querySelector<HTMLElement>(
          `.cm-md-table-wrapper[data-table-from="${tableFrom}"] [data-row="${row}"][data-col="${col}"]`
        );
      }

      // ----- Mouse -----

      private onMouseDown(e: MouseEvent): void {
        // Right-click is handled by contextmenu
        if (e.button === 2) return;

        const wrapper = this.wrapperFromEvent(e);
        if (!wrapper) {
          // Clicking outside any table clears stale cell-selection highlights
          // (BUG B) — otherwise a finished rect selection stays painted.
          this.clearAllSelections();
          return;
        }

        // Click on add-row / add-col buttons
        const target = e.target as HTMLElement;
        if (this.view.state.readOnly && target.matches('.cm-md-table-add-row, .cm-md-table-add-col')) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (target.classList.contains('cm-md-table-add-row')) {
          e.preventDefault();
          e.stopPropagation();
          this.flushFocusedCell();
          const tableFrom = Number(target.dataset.tableFrom);
          const model = this.getTableModel(tableFrom);
          if (model) {
            const change = buildInsertRowChange(model, model.rows.length);
            this.view.dispatch({ changes: change });
          }
          return;
        }
        if (target.classList.contains('cm-md-table-add-col')) {
          e.preventDefault();
          e.stopPropagation();
          this.flushFocusedCell();
          const tableFrom = Number(target.dataset.tableFrom);
          const model = this.getTableModel(tableFrom);
          if (model) {
            const change = buildInsertColumnChange(model, model.headers.length);
            this.view.dispatch({ changes: change });
          }
          return;
        }

        const cell = this.cellFromEvent(e);
        if (!cell) {
          // Click inside wrapper but outside cells — block CodeMirror.
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        const info = this.getCellInfo(cell);
        if (!info) return;

        // If the user clicked on a link, let the click handler open it
        // via Cmd/Ctrl+click; don't enter edit mode just yet.
        if ((target as HTMLElement).closest('a.cm-md-table-link') && (e.metaKey || e.ctrlKey)) {
          // open in click handler
          return;
        }

        const linkEl = target.closest<HTMLAnchorElement>('a.cm-md-table-link');
        if (linkEl && opts.onLinkClick && !e.shiftKey && !e.altKey) {
          const ordinal = [...cell.querySelectorAll('a.cm-md-table-link')].indexOf(linkEl);
          const anchor = linkEl.getBoundingClientRect();
          const previousFocus = this.view.state.field(focusedCellField, false);
          const previousLength = this.view.state.doc.length;
          this.flushFocusedCell();
          // A draft in an earlier table can shift this table when it commits.
          let tableFrom = info.tableFrom;
          if (previousFocus && previousFocus.tableFrom < info.tableFrom) {
            tableFrom += this.view.state.doc.length - previousLength;
          }
          const tree = ensureSyntaxTree(this.view.state, this.view.state.doc.length, FULL_PARSE_TIMEOUT_MS)
            ?? syntaxTree(this.view.state);
          let table = tree.resolveInner(tableFrom, 1);
          while (table.parent && table.name !== 'Table') table = table.parent;
          const row = info.row === -1 ? table.getChild('TableHeader') : table.getChildren('TableRow')[info.row];
          const sourceCell = row?.getChildren('TableCell')[info.col];
          const sourceLinks: SyntaxNode[] = [];
          if (sourceCell) {
            tree.iterate({
              from: sourceCell.from, to: sourceCell.to,
              enter(node) {
                if (node.name === 'Image') return false;
                if (node.name === 'Link') {
                  sourceLinks.push(node.node);
                  return false;
                }
              },
            });
          }
          const sourceLink = sourceLinks[ordinal];
          if (sourceLink && opts.onLinkClick(this.view, sourceLink.from, anchor)) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }

        // Stop CodeMirror from receiving / processing this event — we own
        // selection inside the table widget.
        e.stopPropagation();
        // Don't preventDefault yet — we want native caret placement when
        // we transition into contenteditable below.

        const focused = this.view.state.field(focusedCellField, false);
        const isAlreadyEditing =
          focused &&
          focused.tableFrom === info.tableFrom &&
          focused.row === info.row &&
          focused.col === info.col &&
          cell.classList.contains('cm-md-cell-editing');

        if (isAlreadyEditing) {
          // Allow native text selection / caret placement within the cell.
          this.dragState = {
            tableFrom: info.tableFrom,
            startRow: info.row,
            startCol: info.col,
            curRow: info.row,
            curCol: info.col,
            inCellTextDrag: true,
          };
          this.armWindowMouseUp();
          this.clearSelection(this.findTableEl(info.tableFrom));
          return;
        }

        // Different cell — flush previous focus, leave its edit mode, then
        // enter edit mode on the new cell (after rebuild if content changed).
        e.preventDefault();
        let targetTableFrom = info.tableFrom;
        const targetRow = info.row;
        const targetCol = info.col;
        const x = e.clientX;
        const y = e.clientY;

        if (focused) {
          const previousLength = this.view.state.doc.length;
          this.flushFocusedCell();
          this.cleanupOldEditCell(focused);
          // A draft committed in an earlier table shifts this one.
          if (focused.tableFrom < targetTableFrom) {
            targetTableFrom += this.view.state.doc.length - previousLength;
          }
          // After potential rebuild, find new cell and enter edit mode there.
          requestAnimationFrame(() => {
            const newCell = this.findCellEl(targetTableFrom, targetRow, targetCol);
            if (newCell) this.enterEditMode(newCell, { x, y });
          });
          return;
        }

        this.dragState = {
          tableFrom: info.tableFrom,
          startRow: info.row,
          startCol: info.col,
          curRow: info.row,
          curCol: info.col,
          inCellTextDrag: false,
        };
        this.armWindowMouseUp();

        // Enter edit mode for this cell on mousedown; if the user actually
        // drags across cells, we'll exit edit mode in mousemove.
        this.enterEditMode(cell, { x, y });
      }

      /**
       * Restore an old focused cell back to render mode (used when the cell
       * has been edited but the underlying doc didn't change, so eq() returns
       * true and the DOM is not rebuilt).
       */
      private cleanupOldEditCell(focused: FocusedCell): void {
        const cellEl = this.findCellEl(focused.tableFrom, focused.row, focused.col);
        if (!cellEl) return;
        cellEl.contentEditable = 'false';
        cellEl.classList.remove('cm-md-cell-editing');
        const model = this.getTableModel(focused.tableFrom);
        if (model) {
          const raw =
            focused.row === -1 ? model.headers[focused.col] : model.rows[focused.row]?.[focused.col];
          if (raw !== undefined) {
            cellEl.dataset.raw = raw;
            cellEl.innerHTML = renderInlineMarkdown(raw);
          }
        }
      }

      private onMouseMove(e: MouseEvent): void {
        if (!this.dragState) return;
        // If no mouse button is held, the drag already ended (possibly via a
        // mouseup outside view.dom) — drop the stale drag instead of resuming
        // rect selection on a button-less hover (BUG A).
        if (e.buttons === 0) {
          this.endDrag();
          return;
        }
        const cell = this.cellFromEvent(e);
        if (!cell) return;
        const info = this.getCellInfo(cell);
        if (!info || info.tableFrom !== this.dragState.tableFrom) return;
        if (info.row === this.dragState.curRow && info.col === this.dragState.curCol) return;

        // If we left the start cell, exit cell-text-drag and enter cell-rect drag.
        if (this.dragState.inCellTextDrag) {
          // Already inside a contenteditable cell — only switch to rect drag
          // when the pointer leaves the start cell.
          if (info.row === this.dragState.startRow && info.col === this.dragState.startCol) return;
          // Convert to rect drag
          this.dragState.inCellTextDrag = false;
          // Leave edit mode on the current focused cell (don't flush — selection drag isn't an edit)
          const focused = this.view.state.field(focusedCellField, false);
          if (focused) {
            const fEl = this.findCellEl(focused.tableFrom, focused.row, focused.col);
            if (fEl) this.leaveEditMode(fEl);
            // Restore rendered content (we mutated to raw on enterEditMode)
            const model = this.getTableModel(focused.tableFrom);
            if (model && fEl) {
              const raw = focused.row === -1 ? model.headers[focused.col] : model.rows[focused.row]?.[focused.col];
              if (raw !== undefined) fEl.innerHTML = renderInlineMarkdown(raw);
            }
            this.view.dispatch({ effects: setFocusedCell.of(null) });
          }
        }

        if (this.dragState.inCellTextDrag) return;

        this.dragState.curRow = info.row;
        this.dragState.curCol = info.col;

        const sel: CellRange = {
          minRow: Math.min(this.dragState.startRow, info.row),
          maxRow: Math.max(this.dragState.startRow, info.row),
          minCol: Math.min(this.dragState.startCol, info.col),
          maxCol: Math.max(this.dragState.startCol, info.col),
        };
        const tableEl = this.findTableEl(this.dragState.tableFrom);
        if (tableEl) this.applySelection(tableEl, sel);

        // Collapse the CodeMirror document selection so the cell rect is the
        // only visible selection (BUG B) — a coexisting range selection is
        // ambiguous and lets a stale doc selection hijack Cmd+C.
        if (!this.view.state.selection.main.empty) {
          this.view.dispatch({ selection: { anchor: this.dragState.tableFrom } });
        }

        e.preventDefault();
        e.stopPropagation();
      }

      private onMouseUp(e: MouseEvent): void {
        if (!this.dragState) return;
        // Click on a link with Cmd/Ctrl is handled by onClick.
        const tableFrom = this.dragState.tableFrom;
        const wasRectDrag = !this.dragState.inCellTextDrag &&
          (this.dragState.curRow !== this.dragState.startRow || this.dragState.curCol !== this.dragState.startCol);
        this.endDrag();
        if (!wasRectDrag) return;
        // If a rect drag completed, ensure no cell is in edit mode.
        const tableEl = this.findTableEl(tableFrom);
        if (tableEl) {
          tableEl.querySelectorAll<HTMLElement>('.cm-md-cell-editing').forEach((el) => this.leaveEditMode(el));
        }
        e.preventDefault();
        e.stopPropagation();
      }

      private findTableEl(tableFrom: number): HTMLElement {
        const el = this.view.dom.querySelector<HTMLElement>(
          `.cm-md-table-wrapper[data-table-from="${tableFrom}"]`
        );
        if (!el) {
          // Return a detached element so callers don't crash.
          return document.createElement('div');
        }
        return el;
      }

      /**
       * Register a one-shot window-level mouseup listener so a drag that ends
       * with the pointer outside view.dom still clears dragState (BUG A).
       */
      private armWindowMouseUp(): void {
        if (this.windowMouseUpHandler) return;
        this.windowMouseUpHandler = () => this.endDrag();
        window.addEventListener('mouseup', this.windowMouseUpHandler, true);
      }

      /** Clear any active drag and detach the window mouseup listener. */
      private endDrag(): void {
        this.dragState = null;
        if (this.windowMouseUpHandler) {
          window.removeEventListener('mouseup', this.windowMouseUpHandler, true);
          this.windowMouseUpHandler = null;
        }
      }

      private onClick(e: MouseEvent): void {
        const linkEl = (e.target as HTMLElement).closest<HTMLAnchorElement>('a.cm-md-table-link');
        if (linkEl) {
          if (e.metaKey || e.ctrlKey) {
            e.preventDefault();
            e.stopPropagation();
            const url = linkEl.dataset.href || linkEl.getAttribute('href') || '';
            opts.onOpenLink?.(url, linkModifiers(e));
          } else {
            // Without modifier, we still want to allow editing rather than
            // navigating — prevent default link click navigation.
            e.preventDefault();
          }
        }
      }

      // ----- Keyboard -----

      private onKeyDown(e: KeyboardEvent): void {
        const focused = this.view.state.field(focusedCellField, false);
        const target = e.target as HTMLElement;
        if (!focused && !target.closest('.cm-md-table-wrapper')) return;

        // If a cell is being edited:
        if (focused) {
          const cellEl = this.findCellEl(focused.tableFrom, focused.row, focused.col);
          if (!cellEl || !cellEl.contains(target)) {
            // The edited cell is gone (an outside write or undo rebuilt its
            // table, and WebKit fires no focusout for a removed element):
            // forget it, so Enter, Tab and arrows typed elsewhere keep their
            // meaning instead of moving into the table.
            if (!cellEl?.classList.contains('cm-md-cell-editing')) {
              this.view.dispatch({ effects: setFocusedCell.of(null) });
            }
            return;
          }
          const model = this.getTableModel(focused.tableFrom);
          if (!model) return;

          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            this.moveFocus(model, focused, e.shiftKey ? 'prev' : 'next');
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            // Move down a row, append if we're on the last body row
            this.moveFocus(model, focused, 'down', /* createIfNeeded */ true);
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            this.flushFocusedCell();
            // An unchanged cell is not rebuilt: leave edit mode here, or it
            // stays editable with nothing tracking it and later typing is lost.
            this.cleanupOldEditCell(focused);
            return;
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            // Move only when caret is at edge of cell text
            if (this.caretAtEdge(cellEl, e.key)) {
              e.preventDefault();
              e.stopPropagation();
              const dir =
                e.key === 'ArrowUp' ? 'up' :
                e.key === 'ArrowDown' ? 'down' :
                e.key === 'ArrowLeft' ? 'left' : 'right';
              this.moveFocus(model, focused, dir);
              return;
            }
          }
        }

        // No focused cell, but the target sits inside a table — handle keys
        // that act on an active rect selection (BUG D).
        if (!focused) {
          const wrapper = target.closest<HTMLElement>('.cm-md-table-wrapper');
          if (!wrapper) return;
          const tableFrom = Number(wrapper.dataset.tableFrom);
          const tableEl = this.findTableEl(tableFrom);
          const sel = this.getCurrentSelection(tableEl);
          if (!sel) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            this.clearSelection(tableEl);
            return;
          }
          if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            e.stopPropagation();
            this.blankCells(tableFrom, sel);
            return;
          }
        }
      }

      private caretAtEdge(cell: HTMLElement, key: string): boolean {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return true;
        const r = sel.getRangeAt(0);
        if (!r.collapsed) return false;
        const text = cell.textContent ?? '';
        const offset = (() => {
          // Sum of preceding text in cell up to caret
          let acc = 0;
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          let node: Node | null = walker.nextNode();
          while (node) {
            if (node === r.startContainer) {
              return acc + r.startOffset;
            }
            acc += (node.textContent ?? '').length;
            node = walker.nextNode();
          }
          return acc;
        })();
        if (key === 'ArrowLeft' || key === 'ArrowUp') return offset === 0;
        if (key === 'ArrowRight' || key === 'ArrowDown') return offset === text.length;
        return true;
      }

      private moveFocus(
        model: TableModel,
        focused: FocusedCell,
        dir: 'next' | 'prev' | 'up' | 'down' | 'left' | 'right',
        createIfNeeded = false
      ): void {
        // Flush current first
        this.flushFocusedCell();
        this.cleanupOldEditCell(focused);
        // After flush, doc may have changed — re-resolve model
        const updatedModel = this.getTableModel(focused.tableFrom);
        if (!updatedModel) return;

        const ncols = updatedModel.headers.length;
        const nrows = updatedModel.rows.length;
        let row = focused.row;
        let col = focused.col;

        if (dir === 'next' || dir === 'right') {
          col++;
          if (col >= ncols) {
            col = 0;
            row++;
          }
        } else if (dir === 'prev' || dir === 'left') {
          col--;
          if (col < 0) {
            col = ncols - 1;
            row--;
          }
        } else if (dir === 'up') {
          row--;
        } else if (dir === 'down') {
          row++;
        }

        // Going past end?
        if (row >= nrows) {
          if (dir === 'down' || dir === 'next' || createIfNeeded) {
            const change = buildInsertRowChange(updatedModel, nrows);
            this.view.dispatch({ changes: change });
            // After insert, focus new row first column
            requestAnimationFrame(() => {
              const m = this.getTableModel(updatedModel.fromPos);
              if (!m) return;
              const cellEl = this.findCellEl(m.fromPos, nrows, dir === 'down' || createIfNeeded ? focused.col : 0);
              if (cellEl) this.enterEditMode(cellEl, 'end');
            });
            return;
          }
          // Past the last cell: stay put (the column had already wrapped).
          row = focused.row;
          col = focused.col;
        }
        if (row < -1) {
          // Before the first header cell: stay put rather than wrap to its end.
          row = focused.row;
          col = focused.col;
        }
        if (col < 0) col = 0;
        if (col >= ncols) col = ncols - 1;

        requestAnimationFrame(() => {
          const m = this.getTableModel(updatedModel.fromPos);
          if (!m) return;
          const cellEl = this.findCellEl(m.fromPos, row, col);
          if (cellEl) this.enterEditMode(cellEl, 'end');
        });
      }

      // ----- Focus -----

      private onFocusOut(e: FocusEvent): void {
        // If focus is leaving the editor entirely, flush.
        const target = e.target as HTMLElement | null;
        if (!target || !target.closest('.cm-md-cell-editing')) return;
        const next = e.relatedTarget as HTMLElement | null;
        if (next && next.closest('.cm-md-table-wrapper')) return; // moving within table
        // Defer flush to next tick so click-into-other-cell can take precedence
        setTimeout(() => {
          const focused = this.view.state.field(focusedCellField, false);
          if (focused) {
            this.flushFocusedCell();
            this.cleanupOldEditCell(focused);
          }
        }, 0);
      }

      // ----- Clipboard -----

      private onCopy(e: ClipboardEvent): void {
        this.handleCopy(e, false);
      }

      private onCut(e: ClipboardEvent): void {
        this.handleCopy(e, true);
      }

      private handleCopy(e: ClipboardEvent, isCut: boolean): void {
        const wrapper = this.wrapperFromEvent(e);
        if (!wrapper) return;
        const tableFrom = Number(wrapper.dataset.tableFrom);
        const tableEl = this.findTableEl(tableFrom);
        const sel = this.getCurrentSelection(tableEl);
        if (!sel) return; // no rect selection — let native handle (in-cell text)
        const model = this.getTableModel(tableFrom);
        if (!model) return;

        const md = buildMarkdownFragment(model, sel);
        const html = buildHtmlFragment(model, sel);
        if (e.clipboardData) {
          e.clipboardData.setData('text/plain', md);
          e.clipboardData.setData('text/html', html);
          e.preventDefault();
          e.stopPropagation();
        }
        if (isCut) {
          this.blankCells(tableFrom, sel);
        }
      }

      /**
       * Blank every cell in `sel` by rewriting the table from the model.
       * Flushes any in-progress edit first and re-resolves — otherwise an
       * unflushed edit (even one outside the range) is discarded by the
       * full-table rewrite (BUG C). Used by cut and by Delete/Backspace (BUG D).
       */
      private blankCells(tableFrom: number, sel: CellRange): void {
        this.flushFocusedCell();
        const model = this.getTableModel(tableFrom);
        if (!model) return;
        const rows: string[][] = model.rows.map((r) => [...r]);
        const headers = [...model.headers];
        for (let r = sel.minRow; r <= sel.maxRow; r++) {
          for (let c = sel.minCol; c <= sel.maxCol; c++) {
            if (r === -1) {
              headers[c] = '';
            } else if (r >= 0 && r < rows.length) {
              rows[r][c] = '';
            }
          }
        }
        const newLines: string[] = [
          buildRowLine(headers, headers.length),
          buildSeparatorLine(model.alignments),
          ...rows.map((row) => buildRowLine(row, headers.length)),
        ];
        this.view.dispatch({
          changes: { from: model.fromPos, to: model.toPos, insert: joinTableLines(model, newLines) },
        });
      }

      /**
       * Pastes into the cell being edited as one line of plain text: a cell
       * cannot hold line breaks (they ran words together on commit) or rich
       * markup, and copied comment markers would become stray anchors.
       */
      private insertPlainText(cell: HTMLElement, data: string): void {
        const text = stripComments(data).replace(/[ \t]*\r?\n[ \t]*/g, ' ');
        // insertText keeps the cell's native undo; jsdom and older engines
        // lack it, so fall back to inserting at the selection by hand.
        try {
          if (document.execCommand('insertText', false, text)) return;
        } catch {
          // fall through
        }
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || !cell.contains(sel.getRangeAt(0).startContainer)) {
          cell.append(text);
          return;
        }
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = document.createTextNode(text);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }

      private onPaste(e: ClipboardEvent): void {
        // Only intercept if the paste target is a cell and we have a tabular paste
        const cell = this.cellFromEvent(e);
        if (!cell) return;
        const info = this.getCellInfo(cell);
        if (!info) return;
        const data = e.clipboardData?.getData('text/plain');
        if (!data) {
          // Nothing textual (an image): a cell holds text only.
          if (cell.classList.contains('cm-md-cell-editing')) e.preventDefault();
          return;
        }
        // Detect markdown table fragment: lines starting with | and a separator line
        const lines = data.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const isTable =
          lines.length >= 2 &&
          lines.every((l) => l.trim().startsWith('|')) &&
          /^\|?\s*:?-{3,}/.test(lines[1].replace(/^\|/, ''));
        if (!isTable) {
          if (cell.classList.contains('cm-md-cell-editing')) {
            e.preventDefault();
            e.stopPropagation();
            this.insertPlainText(cell, data);
          }
          return;
        }
        // Block native paste; handle ourselves.
        e.preventDefault();
        e.stopPropagation();

        const headerCells = splitRowIntoCells(lines[0]);
        const bodyRows: string[][] = [];
        for (let i = 2; i < lines.length; i++) {
          bodyRows.push(splitRowIntoCells(lines[i]));
        }

        const model = this.getTableModel(info.tableFrom);
        if (!model) return;

        // Paste into the existing table starting at `info.row`, `info.col`.
        // Header row of pasted fragment becomes a body row of target.
        const allRows: string[][] = [headerCells, ...bodyRows];
        const headers = [...model.headers];
        const rows = model.rows.map((r) => [...r]);
        for (let r = 0; r < allRows.length; r++) {
          const targetRow = info.row + r;
          if (targetRow === -1) {
            for (let c = 0; c < allRows[r].length; c++) {
              const targetCol = info.col + c;
              if (targetCol < headers.length) headers[targetCol] = allRows[r][c];
            }
          } else if (targetRow >= 0) {
            while (rows.length <= targetRow) rows.push(new Array(model.headers.length).fill(''));
            for (let c = 0; c < allRows[r].length; c++) {
              const targetCol = info.col + c;
              if (targetCol < model.headers.length) rows[targetRow][targetCol] = allRows[r][c];
            }
          }
        }
        const newLines: string[] = [
          buildRowLine(headers, headers.length),
          buildSeparatorLine(model.alignments),
          ...rows.map((r) => buildRowLine(r, headers.length)),
        ];
        // First flush focused cell text (to avoid losing in-progress edits)
        const focused = this.view.state.field(focusedCellField, false);
        if (focused) {
          // We can ignore the focused cell content here; the paste is the new state.
          this.view.dispatch({
            changes: { from: model.fromPos, to: model.toPos, insert: joinTableLines(model, newLines) },
            effects: setFocusedCell.of(null),
          });
        } else {
          this.view.dispatch({
            changes: { from: model.fromPos, to: model.toPos, insert: joinTableLines(model, newLines) },
          });
        }
      }

      // ----- Context menu -----

      private dismissMenu(): void {
        if (this.menuEl && this.menuEl.parentElement) {
          this.menuEl.parentElement.removeChild(this.menuEl);
        }
        this.menuEl = null;
        // Every way the menu closes (item chosen, new menu, destroy) drops its
        // outside-click listener; it used to stay on window for good.
        if (this.menuDismissHandler) {
          window.removeEventListener('mousedown', this.menuDismissHandler, true);
          this.menuDismissHandler = null;
        }
      }

      private onContextMenu(e: MouseEvent): void {
        if (this.view.state.readOnly) return;
        const cell = this.cellFromEvent(e);
        if (!cell) return;
        const info = this.getCellInfo(cell);
        if (!info) return;
        e.preventDefault();
        e.stopPropagation();

        this.dismissMenu();

        const menu = document.createElement('div');
        menu.className = 'cm-md-table-menu';
        menu.style.position = 'fixed';
        menu.style.left = `${e.clientX}px`;
        menu.style.top = `${e.clientY}px`;

        const items: Array<{ label: string; run: () => void; disabled?: boolean }> = [
          {
            label: 'Insert row above',
            run: () => this.runStructural(info.tableFrom, (m) => buildInsertRowChange(m, Math.max(0, info.row))),
            disabled: info.row === -1,
          },
          {
            label: 'Insert row below',
            run: () => this.runStructural(info.tableFrom, (m) => buildInsertRowChange(m, Math.max(0, info.row + 1))),
          },
          {
            label: 'Delete row',
            run: () => this.runStructural(info.tableFrom, (m) => buildDeleteRowChange(m, info.row)),
            disabled: info.row === -1,
          },
          {
            label: 'Move row up',
            run: () => this.runStructural(info.tableFrom, (m) => buildMoveRowChange(m, info.row, -1)),
            disabled: info.row <= 0,
          },
          {
            label: 'Move row down',
            run: () => this.runStructural(info.tableFrom, (m) => buildMoveRowChange(m, info.row, 1)),
            disabled: info.row === -1,
          },
          { label: '---', run: () => {} },
          {
            label: 'Insert column left',
            run: () => this.runStructural(info.tableFrom, (m) => buildInsertColumnChange(m, info.col)),
          },
          {
            label: 'Insert column right',
            run: () => this.runStructural(info.tableFrom, (m) => buildInsertColumnChange(m, info.col + 1)),
          },
          {
            label: 'Delete column',
            run: () => this.runStructural(info.tableFrom, (m) => buildDeleteColumnChange(m, info.col)),
          },
          {
            label: 'Move column left',
            run: () => this.runStructural(info.tableFrom, (m) => buildMoveColumnChange(m, info.col, -1)),
          },
          {
            label: 'Move column right',
            run: () => this.runStructural(info.tableFrom, (m) => buildMoveColumnChange(m, info.col, 1)),
          },
          { label: '---', run: () => {} },
          {
            label: 'Align left',
            run: () => this.runStructural(info.tableFrom, (m) => buildSetAlignmentChange(m, info.col, 'left')),
          },
          {
            label: 'Align center',
            run: () => this.runStructural(info.tableFrom, (m) => buildSetAlignmentChange(m, info.col, 'center')),
          },
          {
            label: 'Align right',
            run: () => this.runStructural(info.tableFrom, (m) => buildSetAlignmentChange(m, info.col, 'right')),
          },
          {
            label: 'Align none',
            run: () => this.runStructural(info.tableFrom, (m) => buildSetAlignmentChange(m, info.col, 'none')),
          },
        ];

        for (const item of items) {
          if (item.label === '---') {
            const sep = document.createElement('div');
            sep.className = 'cm-md-table-menu-sep';
            menu.appendChild(sep);
            continue;
          }
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'cm-md-table-menu-item';
          btn.textContent = item.label;
          if (item.disabled) {
            btn.disabled = true;
          } else {
            btn.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              this.dismissMenu();
              item.run();
            });
          }
          menu.appendChild(btn);
        }

        // Inside the editor, never document.body: embedding hosts scope
        // Marker's stylesheet to their editor element.
        this.view.dom.appendChild(menu);
        this.menuEl = menu;

        this.menuDismissHandler = (ev: MouseEvent) => {
          if (this.menuEl && !this.menuEl.contains(ev.target as Node)) this.dismissMenu();
        };
        window.addEventListener('mousedown', this.menuDismissHandler, true);
      }

      private runStructural(
        tableFrom: number,
        build: (model: TableModel) => { from: number; to: number; insert: string } | null
      ): void {
        this.flushFocusedCell();
        const model = this.getTableModel(tableFrom);
        if (!model) return;
        const change = build(model);
        if (!change) return;
        this.view.dispatch({ changes: change, annotations: Transaction.userEvent.of('table.structural') });
      }
    }
  );
}
