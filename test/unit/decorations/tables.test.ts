import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { syntaxTree } from '@codemirror/language';
import {
  getTableDecorations,
  buildCellChange,
  buildInsertRowChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildDeleteColumnChange,
  buildMoveRowChange,
  buildMoveColumnChange,
  buildSetAlignmentChange,
  buildMarkdownFragment,
  buildHtmlFragment,
  splitRowIntoCells,
  encodeCell,
  tableInteraction,
  tableDecorationField,
  focusedCellField,
  setFocusedCell,
} from '../../../src/webview/decorations/tables';

function createState(doc: string, cursorPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

interface DecorationRange {
  from: number;
  to: number;
  type: 'mark' | 'line' | 'replace';
  hasWidget: boolean;
  widget?: any;
}

function getDecorationRanges(state: EditorState): DecorationRange[] {
  const decorations = getTableDecorations(state);
  const ranges: DecorationRange[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    ranges.push({
      from: iter.from,
      to: iter.to,
      type: spec.widget ? 'replace' : iter.from === iter.to ? 'line' : 'mark',
      hasWidget: !!spec.widget,
      widget: spec.widget,
    });
    iter.next();
  }
  return ranges;
}

// Re-parse a table at a known position. We import parseTable indirectly via
// helpers — for tests we'll reach into syntax tree directly.
function parseFirstTable(state: EditorState) {
  const tree = syntaxTree(state);
  let firstTable: { from: number; to: number } | null = null;
  tree.iterate({
    enter(node) {
      if (node.name === 'Table' && !firstTable) {
        firstTable = { from: node.from, to: node.to };
        return false;
      }
      return undefined;
    },
  });
  if (!firstTable) throw new Error('no table found');
  // Use the widget's model — extract via getDecorationRanges
  const widget = getDecorationRanges(state).find((r) => r.hasWidget)?.widget;
  if (!widget) throw new Error('no widget found');
  return widget.model;
}

const simpleTable = [
  '| Name  | Age |',
  '|-------|-----|',
  '| Alice | 30  |',
  '| Bob   | 25  |',
].join('\n');

describe('table decorations', () => {
  describe('always-rendered behavior', () => {
    it('replaces table with widget when cursor is outside', () => {
      const doc = 'Hello world\n\n' + simpleTable;
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(1);
      expect(ranges[0].hasWidget).toBe(true);
    });

    it('STILL replaces table with widget when cursor is on a table row (always rendered)', () => {
      const doc = 'Hello\n\n' + simpleTable;
      const tableStart = doc.indexOf('| Name');
      const state = createState(doc, tableStart + 3);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(1);
      expect(ranges[0].hasWidget).toBe(true);
    });

    it('STILL replaces table with widget when cursor is on the delimiter row', () => {
      const doc = 'Hello\n\n' + simpleTable;
      const delimStart = doc.indexOf('|---');
      const state = createState(doc, delimStart + 2);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(1);
      expect(ranges[0].hasWidget).toBe(true);
    });

    it('STILL replaces table with widget when cursor is on last body row', () => {
      const doc = 'Hello\n\n' + simpleTable;
      const lastRowStart = doc.indexOf('| Bob');
      const state = createState(doc, lastRowStart + 3);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(1);
      expect(ranges[0].hasWidget).toBe(true);
    });
  });

  describe('multiple tables', () => {
    it('replaces each table independently', () => {
      const doc = 'Before\n\n' + simpleTable + '\n\nMiddle\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter';
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(2);
      expect(ranges[0].hasWidget).toBe(true);
      expect(ranges[1].hasWidget).toBe(true);
    });

    it('still replaces both tables when cursor is inside one of them', () => {
      const doc = 'Before\n\n' + simpleTable + '\n\nMiddle\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter';
      const tableStart = doc.indexOf('| Name');
      const state = createState(doc, tableStart + 3);
      const ranges = getDecorationRanges(state);
      expect(ranges.length).toBe(2);
    });
  });

  describe('widget model (parsing)', () => {
    it('parses headers, rows, alignments', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      expect(model.headers).toEqual(['Name', 'Age']);
      expect(model.rows).toEqual([
        ['Alice', '30'],
        ['Bob', '25'],
      ]);
      expect(model.alignments).toEqual(['none', 'none']);
    });

    it('parses alignments from `:---` separator', () => {
      const doc = ['| L | C | R | N |', '|:--|:-:|--:|---|', '| a | b | c | d |'].join('\n');
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      expect(model.alignments).toEqual(['left', 'center', 'right', 'none']);
    });

    it('handles empty cells', () => {
      const doc = ['| A | B |', '|---|---|', '|   |   |', '| x |   |'].join('\n');
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      expect(model.rows).toEqual([
        ['', ''],
        ['x', ''],
      ]);
    });

    it('handles escaped pipes inside cells', () => {
      const doc = ['| A | B |', '|---|---|', '| a\\|b | c |'].join('\n');
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      expect(model.rows).toEqual([['a\\|b', 'c']]);
    });
  });

  describe('cell mutations', () => {
    it('buildCellChange replaces a body cell preserving width', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildCellChange(model, 0, 1, '99');
      const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
      // Round-trip parse the result
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.rows[0]).toEqual(['Alice', '99']);
      expect(model2.rows[1]).toEqual(['Bob', '25']);
    });

    it('buildCellChange replaces a header cell', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildCellChange(model, -1, 0, 'Person');
      const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.headers).toEqual(['Person', 'Age']);
    });

    it('buildCellChange keeps the extra cells of a row wider than the header', () => {
      // GFM ignores cells past the header's width, so they never show; editing
      // a visible cell must not silently delete them.
      const doc = ['| a | b |', '|---|---|', '| 1 | 2 | hidden note |'].join('\n');
      const model = parseFirstTable(createState(doc, 0));
      const change = buildCellChange(model, 0, 0, 'one');
      expect(change.insert).toBe('| one | 2 | hidden note |');
    });

    it('buildCellChange escapes pipes in cell text', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildCellChange(model, 0, 0, 'a|b');
      expect(change.insert).toContain('a\\|b');
    });
  });

  describe('row mutations', () => {
    it('buildInsertRowChange appends a new empty row', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildInsertRowChange(model, model.rows.length);
      const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.rows.length).toBe(3);
      expect(model2.rows[2]).toEqual(['', '']);
    });

    it('buildInsertRowChange inserts at index', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildInsertRowChange(model, 1);
      const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.rows.length).toBe(3);
      expect(model2.rows[0]).toEqual(['Alice', '30']);
      expect(model2.rows[1]).toEqual(['', '']);
      expect(model2.rows[2]).toEqual(['Bob', '25']);
    });

    it('buildDeleteRowChange removes a row', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildDeleteRowChange(model, 0);
      expect(change).not.toBeNull();
      const text = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.rows).toEqual([['Bob', '25']]);
    });

    it('buildMoveRowChange swaps two rows', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildMoveRowChange(model, 0, 1);
      expect(change).not.toBeNull();
      const text = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.rows).toEqual([
        ['Bob', '25'],
        ['Alice', '30'],
      ]);
    });
  });

  describe('column mutations', () => {
    it('buildInsertColumnChange adds a new column', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildInsertColumnChange(model, model.headers.length);
      const text = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.headers.length).toBe(3);
      expect(model2.rows[0].length).toBe(3);
    });

    it('buildDeleteColumnChange removes a column', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildDeleteColumnChange(model, 1);
      expect(change).not.toBeNull();
      const text = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.headers).toEqual(['Name']);
      expect(model2.rows).toEqual([['Alice'], ['Bob']]);
    });

    it('buildDeleteColumnChange refuses to delete last column', () => {
      const doc = ['| A |', '|---|', '| 1 |'].join('\n');
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildDeleteColumnChange(model, 0);
      expect(change).toBeNull();
    });

    it('buildMoveColumnChange swaps columns', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildMoveColumnChange(model, 0, 1);
      expect(change).not.toBeNull();
      const text = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.headers).toEqual(['Age', 'Name']);
      expect(model2.rows).toEqual([
        ['30', 'Alice'],
        ['25', 'Bob'],
      ]);
    });
  });

  describe('tables inside a blockquote or list item', () => {
    const quoted = ['Intro', '', '> | a | b |', '> |---|---|', '> | 1 | 2 |', '> | 3 | 4 |', '', 'After'].join('\n');
    const listed = ['- item', '', '  | a | b |', '  |---|---|', '  | 1 | 2 |', '  | 3 | 4 |', '', 'After'].join('\n');
    const apply = (doc: string, change: { from: number; to: number; insert: string }) =>
      doc.slice(0, change.from) + change.insert + doc.slice(change.to);

    for (const [name, doc, prefix] of [['blockquote', quoted, '> '], ['list item', listed, '  ']] as const) {
      it(`keeps every row inside the ${name} when a column is added, moved or deleted`, () => {
        const model = parseFirstTable(createState(doc, 0));
        for (const change of [
          buildInsertColumnChange(model, 2),
          buildMoveColumnChange(model, 0, 1)!,
          buildDeleteColumnChange(model, 1)!,
          buildMoveRowChange(model, 0, 1)!,
        ]) {
          const lines = apply(doc, change).split('\n');
          expect(lines.slice(2, 6).every((l) => l.startsWith(prefix + '|'))).toBe(true);
          expect(lines.slice(0, 2)).toEqual(doc.split('\n').slice(0, 2));
          expect(lines.slice(6)).toEqual(['', 'After']);
        }
      });

      it(`adds rows inside the ${name}, at the end and in the middle`, () => {
        const model = parseFirstTable(createState(doc, 0));
        const appended = apply(doc, buildInsertRowChange(model, 2)).split('\n');
        expect(appended[6]).toBe(prefix + '|  |  |');
        expect(appended.slice(7)).toEqual(['', 'After']);
        const middle = apply(doc, buildInsertRowChange(model, 1)).split('\n');
        expect(middle.slice(4, 7)).toEqual([prefix + '| 1 | 2 |', prefix + '|  |  |', prefix + '| 3 | 4 |']);
        expect(parseFirstTable(createState(middle.join('\n'), 0)).rows).toEqual([['1', '2'], ['', ''], ['3', '4']]);
      });

      it(`deletes a row in the ${name} without leaving its prefix behind`, () => {
        const model = parseFirstTable(createState(doc, 0));
        const lines = apply(doc, buildDeleteRowChange(model, 1)!).split('\n');
        expect(lines.slice(2)).toEqual([prefix + '| a | b |', prefix + '|---|---|', prefix + '| 1 | 2 |', '', 'After']);
      });
    }
  });

  describe('alignment mutations', () => {
    it('buildSetAlignmentChange sets a column alignment', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const change = buildSetAlignmentChange(model, 1, 'right');
      expect(change).not.toBeNull();
      const text = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
      const state2 = createState(text, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.alignments).toEqual(['none', 'right']);
    });

    it('buildSetAlignmentChange round-trips through all alignments', () => {
      let doc = simpleTable;
      for (const align of ['left', 'center', 'right', 'none'] as const) {
        const state = createState(doc, 0);
        const model = parseFirstTable(state);
        const change = buildSetAlignmentChange(model, 0, align);
        expect(change).not.toBeNull();
        doc = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
        const state2 = createState(doc, 0);
        const model2 = parseFirstTable(state2);
        expect(model2.alignments[0]).toBe(align);
      }
    });
  });

  describe('clipboard formatting', () => {
    it('buildMarkdownFragment yields a valid sub-table', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const md = buildMarkdownFragment(model, { minRow: -1, maxRow: 1, minCol: 0, maxCol: 1 });
      // Re-parse the markdown fragment as a table on its own
      const state2 = createState(md, 0);
      const model2 = parseFirstTable(state2);
      expect(model2.headers).toEqual(['Name', 'Age']);
      expect(model2.rows).toEqual([
        ['Alice', '30'],
        ['Bob', '25'],
      ]);
    });

    it('buildMarkdownFragment selects a sub-rectangle of body cells', () => {
      const doc = [
        '| A | B | C |',
        '|---|---|---|',
        '| 1 | 2 | 3 |',
        '| 4 | 5 | 6 |',
      ].join('\n');
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const md = buildMarkdownFragment(model, { minRow: 0, maxRow: 1, minCol: 1, maxCol: 2 });
      const state2 = createState(md, 0);
      const model2 = parseFirstTable(state2);
      // Header row of fragment is empty, body has the selected cells
      expect(model2.rows.length).toBe(2);
      expect(model2.rows[0]).toEqual(['2', '3']);
      expect(model2.rows[1]).toEqual(['5', '6']);
    });

    it('buildHtmlFragment produces a <table> string', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const model = parseFirstTable(state);
      const html = buildHtmlFragment(model, { minRow: -1, maxRow: 1, minCol: 0, maxCol: 1 });
      expect(html).toContain('<table>');
      expect(html).toContain('Alice');
      expect(html).toContain('Bob');
      expect(html).toContain('</table>');
    });
  });

  describe('cell encoding/splitting', () => {
    it('does not split on a pipe inside an inline code span', () => {
      // GFM keeps `| `a|b` | c |` as a single TableRow; the splitter is the
      // sole authority and must not split the pipe inside the backticks.
      expect(splitRowIntoCells('| `a|b` | c |')).toEqual(['`a|b`', 'c']);
    });

    it('still splits on a real pipe outside code spans', () => {
      expect(splitRowIntoCells('| a | b | c |')).toEqual(['a', 'b', 'c']);
    });

    it('preserves backslash-escaped pipes as literal cell content', () => {
      expect(splitRowIntoCells('| a\\|b | c |')).toEqual(['a\\|b', 'c']);
    });

    it('escapes every unescaped pipe, including adjacent ones', () => {
      expect(encodeCell('a||b')).toBe('a\\|\\|b');
      expect(encodeCell('|x|')).toBe('\\|x\\|');
    });

    it('does not double-escape pipes that are already escaped', () => {
      expect(encodeCell('a\\|b')).toBe('a\\|b');
    });

    it('does not escape a pipe inside an inline code span (round-trips cleanly)', () => {
      // A pipe inside `...` is literal code, not a column separator, so it must
      // not gain a backslash on write-back (which would render a visible "\").
      expect(encodeCell('`a|b`')).toBe('`a|b`');
      expect(splitRowIntoCells(`| ${encodeCell('`a|b`')} | c |`)).toEqual(['`a|b`', 'c']);
    });

    it('an unmatched backtick is literal and does not swallow the rest of the row', () => {
      expect(splitRowIntoCells('| it`s | b | c |')).toEqual(['it`s', 'b', 'c']);
      expect(encodeCell('it`s a|b')).toBe('it`s a\\|b');
      expect(splitRowIntoCells(`| ${encodeCell('it`s a|b')} | c |`)).toEqual(['it`s a\\|b', 'c']);
    });

    it('a double-backtick code span keeps its pipes, as a single-backtick one does', () => {
      expect(splitRowIntoCells('| ``a|b`` | c |')).toEqual(['``a|b``', 'c']);
      expect(encodeCell('``a|b``')).toBe('``a|b``');
      expect(splitRowIntoCells('| ``a`|b`` | c |')).toEqual(['``a`|b``', 'c']);
    });

    it('round-trips a cell containing adjacent pipes through encode + split', () => {
      const encoded = encodeCell('a||b');
      expect(splitRowIntoCells(`| ${encoded} | c |`)).toEqual(['a\\|\\|b', 'c']);
    });
  });

  describe('link security', () => {
    it('neutralizes javascript: URLs in cell links', () => {
      const doc = ['| H |', '|---|', '| [click](javascript:alert(document.cookie)) |'].join('\n');
      const state = createState(doc, 0);
      const dom = getDecorationRanges(state)[0].widget.toDOM();
      const a = dom.querySelector('a.cm-md-table-link') as HTMLAnchorElement;
      expect(a).toBeTruthy();
      expect(a.getAttribute('href')).not.toMatch(/^javascript:/i);
      expect(a.dataset.href).not.toMatch(/^javascript:/i);
    });

    it('neutralizes javascript: URLs written with backslash escapes', () => {
      const doc = ['| H |', '|---|', '| [x](javascript\\:alert\\(1\\)) |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      for (const el of dom.querySelectorAll<HTMLElement>('[href], [data-href]')) {
        expect(el.getAttribute('href') ?? '').not.toMatch(/^\s*javascript/i);
        expect(el.dataset.href ?? '').not.toMatch(/^\s*javascript/i);
      }
    });

    it('unescapes an escaped character in a safe destination', () => {
      const doc = ['| H |', '|---|', '| [x](https://a.test/\\(b\\)) |'].join('\n');
      const a = getDecorationRanges(createState(doc, 0))[0].widget.toDOM().querySelector('a') as HTMLAnchorElement;
      expect(a.getAttribute('href')).toBe('https://a.test/(b)');
      expect(a.dataset.href).toBe('https://a.test/(b)');
    });

    it('never puts code or maths markup into a destination or title', () => {
      const doc = ['| H |', '|---|', '| [x](`u`) [y](https://ok.test "`t`") |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      for (const el of dom.querySelectorAll<HTMLElement>('a')) {
        for (const attr of ['href', 'data-href', 'title']) {
          expect(el.getAttribute(attr) ?? '').not.toMatch(/[<\x00]/);
        }
      }
    });

    it('renders a NUL character in a cell instead of recursing forever', () => {
      const doc = ['| a |', '| - |', '| `\u0000PH0\u0000` x \u0000PH0\u0000 |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      expect(dom.querySelector('td')!.textContent).toBe('�PH0� x �PH0�');
    });

    it('still allows ordinary https links', () => {
      const doc = ['| H |', '|---|', '| [ok](https://example.com) |'].join('\n');
      const state = createState(doc, 0);
      const dom = getDecorationRanges(state)[0].widget.toDOM();
      const a = dom.querySelector('a.cm-md-table-link') as HTMLAnchorElement;
      expect(a.getAttribute('href')).toBe('https://example.com');
    });
  });

  describe('inline rendering', () => {
    it('renders bold/italic/code inside cells', () => {
      const doc = ['| H |', '|---|', '| **b** |', '| *i* |', '| `c` |'].join('\n');
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);
      const widget = ranges[0].widget;
      const dom = widget.toDOM();
      const html = dom.outerHTML;
      expect(html).toContain('<strong>b</strong>');
      expect(html).toContain('<em>i</em>');
      expect(html).toContain('cm-md-table-code');
    });

    it('renders links inside cells', () => {
      const doc = ['| H |', '|---|', '| [hi](https://x.test) |'].join('\n');
      const state = createState(doc, 0);
      const ranges = getDecorationRanges(state);
      const dom = ranges[0].widget.toDOM();
      const a = dom.querySelector('a.cm-md-table-link');
      expect(a).toBeTruthy();
      expect(a!.getAttribute('href')).toBe('https://x.test');
      expect(a!.textContent).toBe('hi');
    });

    it('renders ==highlight== inside cells', () => {
      const doc = ['| H |', '|---|', '| ==hot== |'].join('\n');
      const state = createState(doc, 0);
      const dom = getDecorationRanges(state)[0].widget.toDOM();
      const span = dom.querySelector('td span.cm-md-highlight');
      expect(span).toBeTruthy();
      expect(span!.textContent).toBe('hot');
    });

    it('keeps == literal inside a code span in a cell', () => {
      const doc = ['| H |', '|---|', '| `a==b` |'].join('\n');
      const state = createState(doc, 0);
      const dom = getDecorationRanges(state)[0].widget.toDOM();
      expect(dom.querySelector('.cm-md-highlight')).toBeNull();
      const code = dom.querySelector('td code.cm-md-table-code');
      expect(code).toBeTruthy();
      expect(code!.textContent).toBe('a==b');
    });

    it('renders code and maths inside a link label instead of "undefined"', () => {
      const doc = ['| H | I |', '|---|---|', '| [`code`](https://x.test) | [see $x$](https://y.test) |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      const [codeLink, mathLink] = [...dom.querySelectorAll('a.cm-md-table-link')] as HTMLElement[];
      expect(codeLink.innerHTML).toBe('<code class="cm-md-table-code">code</code>');
      expect(mathLink.textContent).toMatch(/^see /);
      expect(mathLink.innerHTML).not.toContain('undefined');
      expect(mathLink.innerHTML).not.toContain('\x00');
    });

    it('renders backslash escapes as the escaped character', () => {
      const doc = ['| H | I |', '|---|---|', '| a \\| b | \\*not italic\\* |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      const [pipe, stars] = [...dom.querySelectorAll('td')] as HTMLElement[];
      expect(pipe.textContent).toBe('a | b');
      expect(stars.innerHTML).toBe('*not italic*');
      // The source keeps its escapes for editing.
      expect(stars.dataset.raw).toBe('\\*not italic\\*');
    });

    it('leaves dollar amounts in a cell as text, as the editor does outside tables', () => {
      const doc = ['| Budget |', '|---|', '| $5,000 to $10,000 |', '| \\$5 and $x$ |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      const [money, escaped] = [...dom.querySelectorAll('td')] as HTMLElement[];
      expect(money.textContent).toBe('$5,000 to $10,000');
      expect(escaped.innerHTML.startsWith('$5 and ')).toBe(true);
      expect(escaped.querySelectorAll('mjx-container, svg').length).toBeGreaterThan(0);
    });

    it('keeps backslashes inside code spans and maths', () => {
      const doc = ['| H |', '|---|', '| `a\\*b` |'].join('\n');
      const dom = getDecorationRanges(createState(doc, 0))[0].widget.toDOM();
      expect(dom.querySelector('td code')!.textContent).toBe('a\\*b');
    });

    it('keeps unmatched == literal in a cell', () => {
      const doc = ['| H |', '|---|', '| ==hot |'].join('\n');
      const state = createState(doc, 0);
      const dom = getDecorationRanges(state)[0].widget.toDOM();
      expect(dom.querySelector('.cm-md-highlight')).toBeNull();
      const td = dom.querySelector('td[data-row="0"]') as HTMLElement;
      expect(td.textContent).toBe('==hot');
    });
  });

  describe('widget eq()', () => {
    it('returns true when structural data is identical', () => {
      const doc = simpleTable;
      const state1 = createState(doc, 0);
      const state2 = createState(doc, doc.length);
      const w1 = getDecorationRanges(state1)[0].widget;
      const w2 = getDecorationRanges(state2)[0].widget;
      expect(w1.eq(w2)).toBe(true);
    });

    it('returns false when content changes', () => {
      const doc1 = simpleTable;
      const doc2 = simpleTable.replace('Alice', 'Alex');
      const w1 = getDecorationRanges(createState(doc1, 0))[0].widget;
      const w2 = getDecorationRanges(createState(doc2, 0))[0].widget;
      expect(w1.eq(w2)).toBe(false);
    });
  });

  describe('estimatedHeight', () => {
    it('accounts for wrapped cell text in long tables', () => {
      const longDescription = [
        'Alternative IV specification with all fixed effects and controls retained',
        'using a long robustness description that wraps across several visual lines',
        'inside the rendered table cell when the table is constrained to the editor width.',
      ].join(' ');
      const doc = [
        '| Check | Cleaned AER robustness description |',
        '|---:|---|',
        ...Array.from({ length: 12 }, (_, i) => `| ${i + 1} | ${longDescription} |`),
      ].join('\n');
      const state = createState(doc, 0);
      const widget = getDecorationRanges(state)[0].widget;
      const flatRowEstimate = (widget.model.rows.length + 1) * 32 + 20;

      expect(widget.estimatedHeight).toBeGreaterThan(flatRowEstimate + 200);
    });

    it('uses narrower wrapping budgets for long multi-column tables', () => {
      const doc = [
        '| Issue class | Checks/rows | Expected value | Pipeline joined value | Pipeline output after correcting extraction | Mechanism |',
        '|---|---:|---|---|---|---|',
        '| Column extraction only | 46 rows | Main price coefficient | Originally the interaction term; now patched to the main term | Main term matches | The config selected the wrong column from an otherwise matching run; fixed |',
        '| Input preprocessing | 7 rows | Main price effect with unprocessed input series | Main term from the processed input variant | Main term still misses | The expected value differs because preprocessing changes the estimation path. |',
        '| Asymmetric branch spec | 12 rows | Positive and negative branch main effects | Null after patch because branch main effects were not joined | Separate branch coefficients absent | Branch-specific specifications need a separate mapping from the source log output. |',
        '| Outlier trim target | 4 rows | Main effects after outcome-side outlier trims | Main term after first-stage outlier exclusion | Main term still misses | The trimming code changes the sample before the final table is produced. |',
      ].join('\n');
      const state = createState(doc, 0);
      const widget = getDecorationRanges(state)[0].widget;

      expect(widget.estimatedHeight).toBeGreaterThan(600);
    });
  });

  describe('toDOM in jsdom', () => {
    it('renders the wrapper, table, header cells, body cells, and + buttons', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const widget = getDecorationRanges(state)[0].widget;
      const dom = widget.toDOM();
      expect(dom.classList.contains('cm-md-table-wrapper')).toBe(true);
      expect(dom.querySelector('table.cm-md-table-widget')).toBeTruthy();
      expect(dom.querySelectorAll('th').length).toBe(2);
      expect(dom.querySelectorAll('tbody tr').length).toBe(2);
      expect(dom.querySelector('.cm-md-table-add-row')).toBeTruthy();
      expect(dom.querySelector('.cm-md-table-add-col')).toBeTruthy();
    });

    it('cells carry data-row, data-col, data-table-from attributes', () => {
      const doc = simpleTable;
      const state = createState(doc, 0);
      const widget = getDecorationRanges(state)[0].widget;
      const dom = widget.toDOM();
      const headerCell = dom.querySelector('th[data-row="-1"][data-col="0"]');
      expect(headerCell).toBeTruthy();
      const bodyCell = dom.querySelector('td[data-row="1"][data-col="1"]');
      expect(bodyCell).toBeTruthy();
      expect((bodyCell as HTMLElement).dataset.tableFrom).toBe(String(widget.model.fromPos));
    });

    it('applies text-align style on cells when alignment is set', () => {
      const doc = ['| L | C |', '|:--|:-:|', '| a | b |'].join('\n');
      const state = createState(doc, 0);
      const widget = getDecorationRanges(state)[0].widget;
      const dom = widget.toDOM();
      const colL = dom.querySelector('th[data-col="0"]') as HTMLElement;
      const colC = dom.querySelector('th[data-col="1"]') as HTMLElement;
      expect(colL.style.textAlign).toBe('left');
      expect(colC.style.textAlign).toBe('center');
    });
  });

  // -------------------------------------------------------------------------
  // Interaction-plugin tests (selection state machine). These mount a real
  // EditorView in jsdom and drive the tableInteraction plugin via DOM events.
  // -------------------------------------------------------------------------

  /** Mount an EditorView with the table interaction plugin. */
  function mountView(doc: string) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          markdown({ extensions: [GFM] }),
          focusedCellField,
          tableDecorationField,
          tableInteraction(),
        ],
      }),
      parent: container,
    });
    const cleanup = () => {
      view.destroy();
      container.remove();
    };
    return { view, container, cleanup };
  }

  /** Find a rendered cell element by table position. */
  function cellEl(view: EditorView, tableFrom: number, row: number, col: number): HTMLElement {
    const el = view.dom.querySelector<HTMLElement>(
      `.cm-md-table-wrapper[data-table-from="${tableFrom}"] [data-row="${row}"][data-col="${col}"]`
    );
    if (!el) throw new Error(`cell (${row},${col}) not found`);
    return el;
  }

  /** Dispatch a MouseEvent of the given type on a target. */
  function mouse(target: EventTarget, type: string, init: MouseEventInit = {}): void {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init })
    );
  }

  function selectedCells(view: EditorView): number {
    return view.dom.querySelectorAll('.cm-md-cell-selected').length;
  }

  describe('BUG A — stuck drag when mouseup happens outside the editor', () => {
    it('does not resume rect selection on a button-less hover after the mouse was released outside view.dom', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        const c00 = cellEl(view, 0, 0, 0);
        const c11 = cellEl(view, 0, 1, 1);
        const c01 = cellEl(view, 0, 0, 1);

        // Start a rect drag: mousedown on (0,0), drag to (1,1).
        mouse(c00, 'mousedown', { buttons: 1, clientX: 5, clientY: 5 });
        mouse(c11, 'mousemove', { buttons: 1, clientX: 50, clientY: 50 });
        expect(selectedCells(view)).toBeGreaterThan(1); // rect selection is active

        // Mouse is released OUTSIDE view.dom (e.g. window/body) — no mouseup
        // reaches the view.dom-bound listener, so dragState would persist.
        mouse(window, 'mouseup', { buttons: 0 });

        // Later, the user hovers back over a table cell with NO button held.
        // Buggy behavior: dragState survives and onMouseMove keeps extending
        // the rect selection even though no button is pressed.
        const before = selectedCells(view);
        mouse(c01, 'mousemove', { buttons: 0, clientX: 30, clientY: 5 });
        const after = selectedCells(view);

        // The hover must not change/extend the selection. With the bug present,
        // dragState is still non-null and the move re-applies a (different)
        // rect selection.
        expect(after).toBe(before);
      } finally {
        cleanup();
      }
    });
  });

  describe('BUG B — stale cell selection / coexisting selections', () => {
    it('clears cell-selection highlights when the user clicks outside any table wrapper', () => {
      const { view, cleanup } = mountView('Hello world\n\n' + simpleTable);
      try {
        const tableFrom = Number(
          (view.dom.querySelector('.cm-md-table-wrapper') as HTMLElement).dataset.tableFrom
        );
        const c00 = cellEl(view, tableFrom, 0, 0);
        const c11 = cellEl(view, tableFrom, 1, 1);

        // Build a rect selection.
        mouse(c00, 'mousedown', { buttons: 1, clientX: 5, clientY: 5 });
        mouse(c11, 'mousemove', { buttons: 1, clientX: 50, clientY: 50 });
        mouse(c11, 'mouseup', { buttons: 0, clientX: 50, clientY: 50 });
        expect(selectedCells(view)).toBeGreaterThan(1);

        // Click on content OUTSIDE any table wrapper (the editor content area,
        // not inside .cm-md-table-wrapper).
        mouse(view.contentDOM, 'mousedown', { buttons: 1, clientX: 0, clientY: 0 });

        // Buggy behavior: onMouseDown early-returns on `!wrapper` without
        // clearing, so the stale rect highlight persists.
        expect(selectedCells(view)).toBe(0);
      } finally {
        cleanup();
      }
    });

    it('collapses the CodeMirror document selection when a rect drag begins (no coexisting selections)', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        const c00 = cellEl(view, 0, 0, 0);
        const c11 = cellEl(view, 0, 1, 1);

        // Pre-condition: give the document a non-empty (range) selection, as if
        // text outside/within had been selected before the table drag.
        view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
        expect(view.state.selection.main.empty).toBe(false);

        // Start a rect drag inside the table.
        mouse(c00, 'mousedown', { buttons: 1, clientX: 5, clientY: 5 });
        mouse(c11, 'mousemove', { buttons: 1, clientX: 50, clientY: 50 });

        expect(selectedCells(view)).toBeGreaterThan(1); // cell rect is painted
        // The CM doc selection must be collapsed so only one selection is
        // visible (otherwise doc-selection + cell-rect coexist ambiguously).
        expect(view.state.selection.main.empty).toBe(true);
      } finally {
        cleanup();
      }
    });
  });

  /** Dispatch a clipboard event (cut/copy/paste) on a target. */
  function clip(target: EventTarget, type: 'cut' | 'copy' | 'paste'): void {
    let ev: Event;
    try {
      ev = new ClipboardEvent(type, { bubbles: true, cancelable: true });
    } catch {
      // jsdom may not construct ClipboardEvent — fall back to a plain Event.
      ev = new Event(type, { bubbles: true, cancelable: true });
    }
    target.dispatchEvent(ev);
  }

  describe('BUG C — cut loses an in-progress edit outside the cut range', () => {
    it('flushes the focused cell before rebuilding the table on cut', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        // Enter edit mode on body cell (0,1) ("30") and type an unflushed edit.
        const c01 = cellEl(view, 0, 0, 1);
        mouse(c01, 'mousedown', { buttons: 1, clientX: 60, clientY: 30 });
        const editing = cellEl(view, 0, 0, 1);
        editing.textContent = '999';
        // Sanity: the focused cell field tracks (0,1) and the doc still says 30.
        expect(view.state.field(focusedCellField)).toMatchObject({ row: 0, col: 1 });
        expect(view.state.doc.toString()).toContain('30');

        // A rect selection exists on a DIFFERENT cell (0,0) — this is what gets cut.
        cellEl(view, 0, 0, 0).classList.add('cm-md-cell-selected');

        // Cut. Buggy behavior: handleCopy rebuilds the table from `model`
        // (committed doc) without flushing, so the unflushed "999" edit in
        // cell (0,1) is silently discarded.
        clip(cellEl(view, 0, 0, 0), 'cut');

        // The in-progress edit must survive the cut.
        expect(view.state.doc.toString()).toContain('999');
      } finally {
        cleanup();
      }
    });
  });

  /** Dispatch a KeyboardEvent on a target. */
  function key(target: EventTarget, k: string, init: KeyboardEventInit = {}): void {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: k, ...init })
    );
  }

  describe('BUG D — keyboard handling for an active rect selection (no focused cell)', () => {
    it('Escape clears the cell rect selection when no cell is being edited', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        // Simulate a completed rect selection (no focused/editing cell).
        const a = cellEl(view, 0, 0, 0);
        const b = cellEl(view, 0, 1, 1);
        a.classList.add('cm-md-cell-selected');
        b.classList.add('cm-md-cell-selected');
        cellEl(view, 0, 0, 1).classList.add('cm-md-cell-selected');
        cellEl(view, 0, 1, 0).classList.add('cm-md-cell-selected');
        expect(view.state.field(focusedCellField)).toBeNull();
        expect(selectedCells(view)).toBe(4);

        // Press Escape on a selected cell. Buggy behavior: onKeyDown handles
        // nothing when there's no focused cell, so the rect stays painted.
        key(a, 'Escape');

        expect(selectedCells(view)).toBe(0);
      } finally {
        cleanup();
      }
    });

    it('Delete blanks the selected cells without touching the clipboard', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        // Rect-select the two body cells of column 1 ("30" and "25").
        const top = cellEl(view, 0, 0, 1);
        const bottom = cellEl(view, 0, 1, 1);
        top.classList.add('cm-md-cell-selected');
        bottom.classList.add('cm-md-cell-selected');
        expect(view.state.doc.toString()).toContain('30');
        expect(view.state.doc.toString()).toContain('25');

        // Press Delete on a selected cell.
        key(top, 'Delete');

        const doc = view.state.doc.toString();
        expect(doc).not.toContain('30');
        expect(doc).not.toContain('25');
        // Other columns untouched.
        expect(doc).toContain('Alice');
        expect(doc).toContain('Bob');
      } finally {
        cleanup();
      }
    });
  });

  describe('BUG E — drag is cancelled when the document changes mid-drag', () => {
    it('does not extend the rect selection after a mid-drag doc change', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        const c00 = cellEl(view, 0, 0, 0);
        const c01 = cellEl(view, 0, 0, 1);

        // Begin a rect drag (single-column rect: 2 cells selected).
        mouse(c00, 'mousedown', { buttons: 1, clientX: 5, clientY: 5 });
        mouse(c01, 'mousemove', { buttons: 1, clientX: 50, clientY: 5 });
        expect(selectedCells(view)).toBe(2);

        // A document change occurs mid-drag (e.g. an external edit elsewhere).
        // The old dragState now points at stale offsets; the drag must be
        // cancelled so a continued mouse move can't extend the selection.
        view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\nafter' } });
        const before = selectedCells(view);

        // Continuing to move the (still-held) mouse must NOT extend the rect
        // selection — the drag should have been cancelled by update().
        const c11 = cellEl(view, 0, 1, 1);
        mouse(c11, 'mousemove', { buttons: 1, clientX: 60, clientY: 60 });

        // Buggy behavior: stale dragState extends the rect to 4 cells.
        expect(selectedCells(view)).toBe(before);
      } finally {
        cleanup();
      }
    });
  });

  describe('BUG F — flush must not write rendered text back as markdown source', () => {
    it('does not corrupt **b** to b when the focused cell is in render mode at flush time', () => {
      const doc = ['| H |', '|---|', '| **b** |'].join('\n');
      const { view, cleanup } = mountView(doc);
      try {
        // The body cell renders **b** as "b". It is in RENDER mode (not an
        // in-progress editor) — no cm-md-cell-editing class, not contentEditable.
        const rendered = cellEl(view, 0, 0, 0);
        expect(rendered.textContent).toBe('b');
        expect(rendered.classList.contains('cm-md-cell-editing')).toBe(false);

        // Simulate the dangling-focus state: the field points at (0,0) but the
        // DOM was rebuilt to render mode (e.g. between blur and the deferred
        // flush). The source still holds the markdown **b**.
        view.dispatch({ effects: setFocusedCell.of({ tableFrom: 0, row: 0, col: 0 }) });
        expect(view.state.doc.toString()).toContain('**b**');

        // Trigger a flush via the add-row button (which flushes first).
        const addBtn = view.dom.querySelector('.cm-md-table-add-row') as HTMLElement;
        mouse(addBtn, 'mousedown', { buttons: 1 });

        // Buggy behavior: flush reads the rendered textContent "b" and writes
        // it back as source, destroying the bold markup.
        expect(view.state.doc.toString()).toContain('**b**');
      } finally {
        cleanup();
      }
    });

    it('still flushes a genuine in-progress edit (guard not too aggressive)', () => {
      const { view, cleanup } = mountView(simpleTable);
      try {
        // Enter real edit mode on cell (0,0) and type an edit.
        const c00 = cellEl(view, 0, 0, 0);
        mouse(c00, 'mousedown', { buttons: 1, clientX: 5, clientY: 5 });
        const editing = cellEl(view, 0, 0, 0);
        expect(editing.classList.contains('cm-md-cell-editing')).toBe(true);
        editing.textContent = 'Carol';

        // Flush via the add-row button; the in-progress edit must be committed.
        const addBtn = view.dom.querySelector('.cm-md-table-add-row') as HTMLElement;
        mouse(addBtn, 'mousedown', { buttons: 1 });

        expect(view.state.doc.toString()).toContain('Carol');
        expect(view.state.doc.toString()).not.toContain('Alice');
      } finally {
        cleanup();
      }
    });
  });
});
