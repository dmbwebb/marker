import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import {
  frontmatterBoxLines,
  getFrontmatterDecorations,
  getFrontmatterRange,
} from '../../../src/webview/decorations/frontmatter';
import { getBlockDecorations } from '../../../src/webview/decorations/blocks';
import { getHeadingDecorations } from '../../../src/webview/decorations/headings';
import { combineDecorations } from '../../../src/webview/decorations/index';

interface DecorationRange {
  from: number;
  to: number;
  class: string;
  isReplace: boolean;
}

function createState(doc: string, cursorPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown()],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function createSelState(doc: string, anchor: number, head: number): EditorState {
  return EditorState.create({ doc, extensions: [markdown()], selection: { anchor, head } });
}

function getDecorationRanges(state: EditorState): DecorationRange[] {
  const decorations = getFrontmatterDecorations(state);
  const ranges: DecorationRange[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    const cls = spec.class || spec.attributes?.class || '';
    ranges.push({
      from: iter.from,
      to: iter.to,
      class: cls,
      isReplace: !cls && !spec.widget,
    });
    iter.next();
  }
  return ranges;
}

const replaces = (rs: DecorationRange[]) => rs.filter((r) => r.isReplace);
const lineDecos = (rs: DecorationRange[]) =>
  rs.filter((r) => r.class.includes('cm-md-frontmatter-line'));
const delimDecos = (rs: DecorationRange[]) =>
  rs.filter((r) => r.class.includes('cm-md-frontmatter-delim-line'));
const keyMarks = (rs: DecorationRange[]) =>
  rs.filter((r) => r.class.includes('cm-md-frontmatter-key'));

// Typical doc used throughout. Line layout:
//   line 1: 0-3   '---'
//   line 2: 4-18  'title: My note'
//   line 3: 19-31 'tags: [a, b]'
//   line 4: 32-35 '---'
//   line 5: 36-36 ''
//   line 6: 37-46 'body text'
const DOC = '---\ntitle: My note\ntags: [a, b]\n---\n\nbody text';

describe('discovery: how Lezer parses frontmatter (documents why detection is line-based)', () => {
  it('parses the opening --- as HorizontalRule and content+--- as SetextHeading2', () => {
    const state = createState(DOC, DOC.length);
    const nodes: string[] = [];
    syntaxTree(state).iterate({
      enter(node) {
        nodes.push(`${node.name} ${node.from}-${node.to}`);
      },
    });
    // The opening delimiter is mis-parsed as a horizontal rule...
    expect(nodes).toContain('HorizontalRule 0-3');
    // ...and the content lines + closing --- become a Setext heading.
    expect(nodes).toContain('SetextHeading2 4-35');
  });

  it('parses empty frontmatter as two HorizontalRules', () => {
    const state = createState('---\n---\nbody', 10);
    const nodes: string[] = [];
    syntaxTree(state).iterate({
      enter(node) {
        nodes.push(`${node.name} ${node.from}-${node.to}`);
      },
    });
    expect(nodes).toContain('HorizontalRule 0-3');
    expect(nodes).toContain('HorizontalRule 4-7');
  });
});

describe('getFrontmatterRange detection', () => {
  it('detects valid frontmatter, range spans doc start to end of closing line', () => {
    const state = createState(DOC, 40);
    expect(getFrontmatterRange(state)).toEqual({ from: 0, to: 35 });
  });

  it('returns null when there is no closing delimiter', () => {
    const state = createState('---\ntitle: x\nbody text', 0);
    expect(getFrontmatterRange(state)).toBeNull();
  });

  it('returns null when the doc does not start with ---', () => {
    const state = createState('text\n---\ntitle: x\n---', 0);
    expect(getFrontmatterRange(state)).toBeNull();
  });

  it('returns null for a lone --- doc (single line)', () => {
    const state = createState('---', 0);
    expect(getFrontmatterRange(state)).toBeNull();
  });

  it('returns null for an empty doc', () => {
    const state = createState('', 0);
    expect(getFrontmatterRange(state)).toBeNull();
  });

  it('accepts the ... closing variant', () => {
    const state = createState('---\na: 1\n...\nbody', 15);
    expect(getFrontmatterRange(state)).toEqual({ from: 0, to: 12 });
  });

  it('tolerates trailing whitespace on delimiter lines', () => {
    const doc = '---  \na: 1\n---\t\nbody';
    const state = createState(doc, doc.length);
    // closing line is '---\t' = positions 11-15
    expect(getFrontmatterRange(state)).toEqual({ from: 0, to: 15 });
  });

  it('rejects leading whitespace on the opening delimiter', () => {
    const state = createState(' ---\na: 1\n---', 0);
    expect(getFrontmatterRange(state)).toBeNull();
  });

  it('detects empty frontmatter (--- immediately followed by ---)', () => {
    const state = createState('---\n---\nbody', 10);
    expect(getFrontmatterRange(state)).toEqual({ from: 0, to: 7 });
  });

  it('detects a frontmatter-only doc (no body)', () => {
    const doc = '---\ntitle: x\n---';
    const state = createState(doc, 0);
    expect(getFrontmatterRange(state)).toEqual({ from: 0, to: doc.length });
  });

  it('accepts a closing delimiter exactly at line 100', () => {
    const doc = ['---', ...Array(98).fill('a: 1'), '---', 'body'].join('\n');
    const state = createState(doc, doc.length);
    const range = getFrontmatterRange(state);
    expect(range).not.toBeNull();
    expect(state.doc.lineAt(range!.to).number).toBe(100);
  });

  it('rejects a closing delimiter past line 100', () => {
    const doc = ['---', ...Array(99).fill('a: 1'), '---', 'body'].join('\n');
    const state = createState(doc, doc.length);
    expect(getFrontmatterRange(state)).toBeNull();
  });
});

describe('frontmatter decorations: cursor outside (hidden delimiters)', () => {
  it('hides both delimiter lines with full-line replaces', () => {
    const state = createState(DOC, 40); // cursor in body
    const ranges = getDecorationRanges(state);
    const hidden = replaces(ranges);
    expect(hidden).toHaveLength(2);
    expect(hidden[0]).toMatchObject({ from: 0, to: 3 });
    expect(hidden[1]).toMatchObject({ from: 32, to: 35 });
  });

  it('keeps the delimiter line class while hidden, so revealing does not change line heights', () => {
    const hidden = delimDecos(getDecorationRanges(createState(DOC, 40)));
    const revealed = delimDecos(getDecorationRanges(createState(DOC, 10)));
    expect(hidden.map((d) => d.from)).toEqual([0, 32]);
    expect(revealed.map((d) => d.from)).toEqual([0, 32]);
  });

  it('adds cm-md-frontmatter-line to every content line', () => {
    const state = createState(DOC, 40);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines.map((l) => l.from)).toEqual([4, 19]);
    // Line decorations are zero-length at the line start
    expect(lines.every((l) => l.from === l.to)).toBe(true);
  });

  it('marks boundary content lines with -first and -last', () => {
    const state = createState(DOC, 40);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines[0].class).toContain('cm-md-frontmatter-first');
    expect(lines[0].class).not.toContain('cm-md-frontmatter-last');
    expect(lines[1].class).toContain('cm-md-frontmatter-last');
    expect(lines[1].class).not.toContain('cm-md-frontmatter-first');
  });

  it('gives a single content line both -first and -last', () => {
    const state = createState('---\ntitle: x\n---\nbody', 18);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(1);
    expect(lines[0].class).toContain('cm-md-frontmatter-first');
    expect(lines[0].class).toContain('cm-md-frontmatter-last');
  });

  it('does not crash on empty frontmatter and produces no content-line decorations', () => {
    const state = createState('---\n---\nbody', 10);
    const ranges = getDecorationRanges(state);
    expect(replaces(ranges)).toHaveLength(2);
    expect(lineDecos(ranges)).toHaveLength(0);
    expect(keyMarks(ranges)).toHaveLength(0);
  });

  it('returns no decorations when the doc has no frontmatter', () => {
    const state = createState('text\n\n---\n\nmore text', 0);
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('leaves a mid-doc --- block alone (still a horizontal rule for blocks.ts)', () => {
    const doc = 'intro\n\n---\nkey: value\n---\n\nend';
    const state = createState(doc, 0);
    expect(getFrontmatterRange(state)).toBeNull();
    expect(getDecorationRanges(state)).toHaveLength(0);
    // blocks.ts still treats the first --- as a horizontal rule
    const blockRanges: string[] = [];
    const iter = getBlockDecorations(state).iter();
    while (iter.value) {
      blockRanges.push(iter.value.spec.class || '');
      iter.next();
    }
    expect(blockRanges.some((c) => c.includes('cm-md-hr'))).toBe(true);
  });
});

describe('frontmatter decorations: reveal semantics', () => {
  it('reveals delimiters when the caret is on the opening delimiter line', () => {
    for (const pos of [0, 2, 3]) {
      const ranges = getDecorationRanges(createState(DOC, pos));
      expect(replaces(ranges)).toHaveLength(0);
      expect(delimDecos(ranges).map((d) => d.from)).toEqual([0, 32]);
    }
  });

  it('reveals delimiters when the caret is on a content line', () => {
    const ranges = getDecorationRanges(createState(DOC, 10));
    expect(replaces(ranges)).toHaveLength(0);
  });

  it('reveals delimiters when the caret is on the closing delimiter line', () => {
    for (const pos of [32, 35]) {
      const ranges = getDecorationRanges(createState(DOC, pos));
      expect(replaces(ranges)).toHaveLength(0);
    }
  });

  it('hides delimiters when the caret is just past the block', () => {
    const ranges = getDecorationRanges(createState(DOC, 36));
    expect(replaces(ranges)).toHaveLength(2);
  });

  it('keeps content-line styling and key marks while revealed (no flash)', () => {
    const ranges = getDecorationRanges(createState(DOC, 10));
    expect(lineDecos(ranges).map((l) => l.from)).toEqual([4, 19]);
    expect(keyMarks(ranges)).toHaveLength(2);
  });

  it('reveals when a non-empty selection touches the block from outside', () => {
    const ranges = getDecorationRanges(createSelState(DOC, 40, 30));
    expect(replaces(ranges)).toHaveLength(0);
  });

  it('reveals for reversed selections reaching into the block', () => {
    const ranges = getDecorationRanges(createSelState(DOC, 30, 40));
    expect(replaces(ranges)).toHaveLength(0);
  });

  it('reveals when a selection endpoint sits exactly at the block end (inclusive)', () => {
    const ranges = getDecorationRanges(createSelState(DOC, 35, 46));
    expect(replaces(ranges)).toHaveLength(0);
  });

  it('keeps delimiters hidden when the selection is entirely below the block', () => {
    const ranges = getDecorationRanges(createSelState(DOC, 37, 46));
    expect(replaces(ranges)).toHaveLength(2);
  });

  it('always reveals in a frontmatter-only doc (caret can never leave the block)', () => {
    const doc = '---\ntitle: x\n---';
    const ranges = getDecorationRanges(createState(doc, doc.length));
    expect(replaces(ranges)).toHaveLength(0);
  });

  it('does not crash revealing empty frontmatter', () => {
    const ranges = getDecorationRanges(createState('---\n---\nbody', 0));
    expect(replaces(ranges)).toHaveLength(0);
    expect(delimDecos(ranges)).toHaveLength(2);
  });
});

describe('frontmatterBoxLines (the lines the box layer covers)', () => {
  it('covers only the YAML lines while hidden', () => {
    expect(frontmatterBoxLines(createState(DOC, 40))).toEqual({ first: 2, last: 3 });
  });

  it('grows to include both delimiter lines while revealed', () => {
    for (const pos of [0, 10, 35]) {
      expect(frontmatterBoxLines(createState(DOC, pos))).toEqual({ first: 1, last: 4 });
    }
  });

  it('follows the reveal for a selection reaching into the block', () => {
    expect(frontmatterBoxLines(createSelState(DOC, 46, 30))).toEqual({ first: 1, last: 4 });
    expect(frontmatterBoxLines(createSelState(DOC, 37, 46))).toEqual({ first: 2, last: 3 });
  });

  it('draws nothing for hidden empty frontmatter, and the delimiters once revealed', () => {
    expect(frontmatterBoxLines(createState('---\n---\nbody', 10))).toBeNull();
    expect(frontmatterBoxLines(createState('---\n---\nbody', 0))).toEqual({ first: 1, last: 2 });
  });

  it('is null without frontmatter', () => {
    expect(frontmatterBoxLines(createState('text\n\n---\nkey: v\n---\n', 0))).toBeNull();
  });
});

describe('frontmatter key marks', () => {
  it('marks key + colon on each content line at exact positions', () => {
    const state = createState(DOC, 40);
    const keys = keyMarks(getDecorationRanges(state));
    // 'title:' on line 2 (4-10), 'tags:' on line 3 (19-24)
    expect(keys.map((k) => [k.from, k.to])).toEqual([
      [4, 10],
      [19, 24],
    ]);
  });

  it('marks indented keys after the leading whitespace', () => {
    const doc = '---\nparent:\n  nested: x\n---\nbody';
    const state = createState(doc, doc.length);
    const keys = keyMarks(getDecorationRanges(state));
    // 'parent:' = 4-11, '  nested:' key starts at 14 ('nested:' = 14-21)
    expect(keys.map((k) => [k.from, k.to])).toEqual([
      [4, 11],
      [14, 21],
    ]);
  });

  it('matches keys containing dashes and underscores', () => {
    const doc = '---\nmy-key_2: v\n---\nbody';
    const state = createState(doc, doc.length);
    const keys = keyMarks(getDecorationRanges(state));
    expect(keys.map((k) => [k.from, k.to])).toEqual([[4, 13]]);
  });

  it('gives list continuation lines no key mark', () => {
    const doc = '---\ntags:\n  - a\n  - b\n---\nbody';
    const state = createState(doc, doc.length);
    const keys = keyMarks(getDecorationRanges(state));
    expect(keys.map((k) => [k.from, k.to])).toEqual([[4, 9]]); // only 'tags:'
  });

  it('gives plain text and blank content lines no key mark but still a line class', () => {
    const doc = '---\njust text\n\n---\nbody';
    const state = createState(doc, doc.length);
    const ranges = getDecorationRanges(state);
    expect(keyMarks(ranges)).toHaveLength(0);
    expect(lineDecos(ranges)).toHaveLength(2); // 'just text' + blank line
  });
});

describe('interaction with other decoration modules', () => {
  it('headings.ts does not decorate the Setext heading Lezer sees in frontmatter', () => {
    // Regression guard: if headings.ts ever starts decorating SetextHeading
    // nodes, frontmatter content would get heading styling underneath the
    // frontmatter line classes — that must then be excluded via
    // getFrontmatterRange (see CLAUDE.md decoration pattern).
    const state = createState(DOC, 40);
    const headingDecos = getHeadingDecorations(state);
    expect(headingDecos.size).toBe(0);
  });

  it('combineDecorations suppresses blocks.ts hrMark on the opening delimiter', () => {
    // blocks.ts marks the opening --- (a Lezer HorizontalRule) with cm-md-hr.
    // Frontmatter is raw line-based YAML display, so combineDecorations drops
    // every non-frontmatter decoration inside the block — the hr mark must be
    // gone while frontmatter's own full-line replace survives.
    const state = createState(DOC, 40);
    let hrSeen = false;
    let replaceSeen = false;
    const iter = combineDecorations(state).iter();
    while (iter.value) {
      if (iter.from === 0 && iter.to === 3) {
        const cls = iter.value.spec.class || '';
        if (cls.includes('cm-md-hr')) hrSeen = true;
        if (!cls && !iter.value.spec.widget) replaceSeen = true;
      }
      iter.next();
    }
    expect(hrSeen).toBe(false);
    expect(replaceSeen).toBe(true);
  });
});
