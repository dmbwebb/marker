import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import {
  getCalloutDecorations,
  calloutInfoForBlockquote,
  isCalloutBlockquote,
  CalloutTitleWidget,
} from '../../../src/webview/decorations/callouts';
import { combineDecorations } from '../../../src/webview/decorations/index';

interface DecorationRange {
  from: number;
  to: number;
  class: string;
  isReplace: boolean;
  widget: CalloutTitleWidget | null;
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
  const decorations = getCalloutDecorations(state);
  const ranges: DecorationRange[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    const cls = spec.class || spec.attributes?.class || '';
    ranges.push({
      from: iter.from,
      to: iter.to,
      class: cls,
      isReplace: !cls,
      widget: spec.widget instanceof CalloutTitleWidget ? spec.widget : null,
    });
    iter.next();
  }
  return ranges;
}

function lineDecos(ranges: DecorationRange[]): DecorationRange[] {
  return ranges.filter((r) => r.class.includes('cm-md-callout'));
}

function replaceDecos(ranges: DecorationRange[]): DecorationRange[] {
  return ranges.filter((r) => r.isReplace);
}

/** Info for the first (outermost) blockquote in the doc, via the real tree. */
function infoForFirstBlockquote(state: EditorState) {
  let result: ReturnType<typeof calloutInfoForBlockquote> = null;
  let found = false;
  syntaxTree(state).iterate({
    enter(node) {
      if (!found && node.name === 'Blockquote') {
        found = true;
        result = calloutInfoForBlockquote(state, node);
        return false;
      }
    },
  });
  return result;
}

describe('discovery: callout blockquote syntax tree', () => {
  // Facts this module depends on, pinned down from a tree dump:
  // Blockquote nodes start at their own `>` (nested ones too), QuoteMark
  // covers just the `>`, and "[!note]" parses as a URL-less Link node
  // (which links.ts skips because it has no URL child).
  it('parses a callout as Blockquote > QuoteMark + Paragraph with a Link marker', () => {
    const doc = '> [!note] My Title\n> body line';
    const state = createState(doc, doc.length);
    const names: { name: string; from: number; to: number }[] = [];
    syntaxTree(state).iterate({
      enter(node) {
        names.push({ name: node.name, from: node.from, to: node.to });
      },
    });

    expect(names).toContainEqual({ name: 'Blockquote', from: 0, to: 30 });
    expect(names).toContainEqual({ name: 'QuoteMark', from: 0, to: 1 });
    expect(names).toContainEqual({ name: 'QuoteMark', from: 19, to: 20 });
    // "[!note]" is a shortcut-reference Link with no URL child
    expect(names).toContainEqual({ name: 'Link', from: 2, to: 9 });
  });

  it('starts a nested Blockquote node at the inner `>`', () => {
    const doc = '> [!tip]\n> > inner quote';
    const state = createState(doc, doc.length);
    const blockquotes: { from: number; to: number }[] = [];
    syntaxTree(state).iterate({
      enter(node) {
        if (node.name === 'Blockquote') blockquotes.push({ from: node.from, to: node.to });
      },
    });
    expect(blockquotes).toEqual([
      { from: 0, to: 24 },
      { from: 11, to: 24 },
    ]);
  });
});

describe('callout detection', () => {
  describe('type → group mapping', () => {
    const cases: [string, string][] = [
      ['note', 'blue'],
      ['info', 'blue'],
      ['abstract', 'blue'],
      ['summary', 'blue'],
      ['todo', 'blue'],
      ['tip', 'green'],
      ['hint', 'green'],
      ['success', 'green'],
      ['check', 'green'],
      ['done', 'green'],
      ['question', 'purple'],
      ['help', 'purple'],
      ['faq', 'purple'],
      ['warning', 'orange'],
      ['caution', 'orange'],
      ['attention', 'orange'],
      ['danger', 'red'],
      ['error', 'red'],
      ['failure', 'red'],
      ['fail', 'red'],
      ['missing', 'red'],
      ['bug', 'red'],
      ['quote', 'gray'],
      ['cite', 'gray'],
      ['example', 'violet'],
    ];

    it.each(cases)('maps [!%s] to the %s group', (type, group) => {
      const state = createState(`> [!${type}] Title`, undefined);
      const info = infoForFirstBlockquote(state);
      expect(info).not.toBeNull();
      expect(info!.type).toBe(type);
      expect(info!.group).toBe(group);
    });
  });

  it('maps unknown types to blue', () => {
    const state = createState('> [!banana] Title');
    const info = infoForFirstBlockquote(state);
    expect(info).not.toBeNull();
    expect(info!.group).toBe('blue');
    expect(info!.type).toBe('banana');
  });

  it('is case-insensitive about the type', () => {
    for (const raw of ['NOTE', 'Note', 'nOtE']) {
      const state = createState(`> [!${raw}]`);
      const info = infoForFirstBlockquote(state);
      expect(info).not.toBeNull();
      expect(info!.type).toBe('note');
      expect(info!.group).toBe('blue');
    }
  });

  it('uses the explicit title when present', () => {
    const state = createState('> [!warning] Mind the gap');
    const info = infoForFirstBlockquote(state);
    expect(info!.title).toBe('Mind the gap');
    expect(info!.hasExplicitTitle).toBe(true);
  });

  it('right-trims trailing whitespace from the explicit title', () => {
    const state = createState('> [!warning] Mind the gap   ');
    const info = infoForFirstBlockquote(state);
    expect(info!.title).toBe('Mind the gap');
  });

  it('falls back to the capitalized type when no title is given', () => {
    const state = createState('> [!warning]\n> body');
    const info = infoForFirstBlockquote(state);
    expect(info!.title).toBe('Warning');
    expect(info!.hasExplicitTitle).toBe(false);
  });

  it('capitalizes the default title from an uppercase type', () => {
    const state = createState('> [!FAQ]');
    const info = infoForFirstBlockquote(state);
    expect(info!.title).toBe('Faq');
  });

  it('computes marker positions covering "[!type]" plus the following whitespace', () => {
    const doc = '> [!note] Title';
    const state = createState(doc);
    const info = infoForFirstBlockquote(state);
    expect(info!.markerFrom).toBe(2); // the [
    expect(info!.markerTo).toBe(10); // through the space — title stays in flow
    expect(doc.slice(info!.markerFrom, info!.markerTo)).toBe('[!note] ');
  });

  it('includes the whole whitespace run before an explicit title', () => {
    const doc = '> [!note]   Spaced';
    const state = createState(doc);
    const info = infoForFirstBlockquote(state);
    expect(doc.slice(info!.markerFrom, info!.markerTo)).toBe('[!note]   ');
    expect(info!.title).toBe('Spaced');
  });

  it('includes one following space in the marker when there is no title', () => {
    const doc = '> [!note] \n> body';
    const state = createState(doc);
    const info = infoForFirstBlockquote(state);
    expect(doc.slice(info!.markerFrom, info!.markerTo)).toBe('[!note] ');
  });

  it('ends the marker at "]" when the line ends immediately after', () => {
    const doc = '> [!note]\n> body';
    const state = createState(doc);
    const info = infoForFirstBlockquote(state);
    expect(doc.slice(info!.markerFrom, info!.markerTo)).toBe('[!note]');
  });

  it('accepts Obsidian foldable callouts "[!type]-" and "[!type]+", hiding the fold sign', () => {
    for (const [doc, title] of [['> [!faq]- Why?\n> body', 'Why?'], ['> [!tip]+\n> body', 'Tip']] as const) {
      const info = infoForFirstBlockquote(createState(doc));
      expect(info).not.toBeNull();
      expect(info!.group).toBe(doc.includes('faq') ? 'purple' : 'green');
      expect(info!.title).toBe(title);
      expect(doc.slice(info!.markerFrom, info!.markerTo)).toMatch(/^\[!\w+\][+-] ?$/);
    }
  });

  it('rejects "[!note]extra" (no space between marker and text)', () => {
    const state = createState('> [!note]extra');
    expect(infoForFirstBlockquote(state)).toBeNull();
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('rejects "[! note]" (space inside the brackets)', () => {
    const state = createState('> [! note] Title');
    expect(infoForFirstBlockquote(state)).toBeNull();
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('rejects a marker that is not at the start of the blockquote', () => {
    const state = createState('> some text [!note]');
    expect(infoForFirstBlockquote(state)).toBeNull();
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('rejects a marker on a later line of the blockquote', () => {
    const state = createState('> first line\n> [!note] Title');
    expect(infoForFirstBlockquote(state)).toBeNull();
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('rejects an empty type "[!]"', () => {
    const state = createState('> [!] Title');
    expect(infoForFirstBlockquote(state)).toBeNull();
  });

  it('produces nothing for "[!note]" in plain text (no blockquote)', () => {
    const state = createState('just [!note] in a paragraph');
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('produces nothing for an empty document', () => {
    const state = createState('');
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('produces nothing for a callout-looking line inside a fenced code block', () => {
    const state = createState('```\n> [!note] Title\n```');
    expect(getDecorationRanges(state)).toHaveLength(0);
  });

  it('accepts a callout without a space after ">"', () => {
    const state = createState('>[!note] Title');
    const info = infoForFirstBlockquote(state);
    expect(info).not.toBeNull();
    expect(info!.title).toBe('Title');
  });

  it('isCalloutBlockquote mirrors calloutInfoForBlockquote', () => {
    const callout = createState('> [!note] hi');
    const plain = createState('> just a quote');
    expect(isCalloutBlockquote(callout, { from: 0 })).toBe(true);
    expect(isCalloutBlockquote(plain, { from: 0 })).toBe(false);
  });
});

describe('pathological first lines (ReDoS regression)', () => {
  // The original marker pattern used a lazy title group (.*?) overlapping a
  // trailing [ \t]*$ trim — quadratic backtracking on a long interior
  // whitespace run (~900ms at 40k chars, ~3.5s at 80k), re-triggered on
  // every keystroke/cursor move, so a crafted untrusted .md froze the
  // editor. The linear pattern right-trims the title in JS instead.
  // Bare EditorState (no markdown extension): calloutInfoForBlockquote only
  // reads the doc, so these time the regex, not the parser.
  it('completes quickly on a huge interior whitespace run', () => {
    const doc = '> [!note] a' + ' '.repeat(80000) + 'b';
    const state = EditorState.create({ doc });
    const t0 = performance.now();
    const info = calloutInfoForBlockquote(state, { from: 0 });
    const elapsed = performance.now() - t0;
    expect(info).not.toBeNull();
    expect(info!.type).toBe('note');
    expect(info!.hasExplicitTitle).toBe(true);
    expect(elapsed).toBeLessThan(200);
  });

  it('completes quickly and right-trims a long trailing whitespace run', () => {
    const doc = '> [!note] ' + 'a '.repeat(5000) + ' '.repeat(5000);
    const state = EditorState.create({ doc });
    const t0 = performance.now();
    const info = calloutInfoForBlockquote(state, { from: 0 });
    const elapsed = performance.now() - t0;
    expect(info).not.toBeNull();
    expect(info!.title.endsWith('a')).toBe(true);
    expect(elapsed).toBeLessThan(200);
  });
});

describe('callout line decorations', () => {
  it('adds cm-md-callout and the group class to every line', () => {
    const doc = '> [!warning] Title\n> line two\n> line three';
    const state = createState(doc, doc.length); // cursor on last line
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.class).toContain('cm-md-callout');
      expect(line.class).toContain('cm-md-callout-orange');
      expect(line.from).toBe(line.to); // line decorations are point ranges
    }
  });

  it('marks only the first line as the title line', () => {
    const doc = '> [!note] Title\n> body';
    const state = createState(doc, doc.length);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines[0].class).toContain('cm-md-callout-title-line');
    expect(lines[1].class).not.toContain('cm-md-callout-title-line');
  });

  it('marks only the last line as the last line', () => {
    const doc = '> [!note] Title\n> middle\n> end';
    const state = createState(doc, 0);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines[0].class).not.toContain('cm-md-callout-last-line');
    expect(lines[1].class).not.toContain('cm-md-callout-last-line');
    expect(lines[2].class).toContain('cm-md-callout-last-line');
  });

  it('marks a single-line callout as both title and last line', () => {
    const state = createState('> [!note] Title', 0);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(1);
    expect(lines[0].class).toContain('cm-md-callout-title-line');
    expect(lines[0].class).toContain('cm-md-callout-last-line');
  });

  it('keeps line classes when the selection is on the title line (no flash)', () => {
    const state = createState('> [!note] Title\n> body', 3);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(2);
    expect(lines[0].class).toContain('cm-md-callout-title-line');
  });

  it('covers blank quote lines in a multi-paragraph callout', () => {
    const doc = '> [!note] Title\n> first paragraph\n>\n> second paragraph';
    const state = createState(doc, doc.length);
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(4);
  });

  it('decorates a callout at the very start and end of the document', () => {
    const doc = '> [!tip] Edge';
    const state = createState(doc, undefined); // default cursor at 0 → revealed
    const lines = lineDecos(getDecorationRanges(state));
    expect(lines).toHaveLength(1);
    expect(lines[0].from).toBe(0);
  });

  it('decorates two separate callouts independently', () => {
    const doc = '> [!note] One\n\n> [!danger] Two\n\ntext';
    const state = createState(doc, doc.length);
    const ranges = getDecorationRanges(state);
    const lines = lineDecos(ranges);
    expect(lines).toHaveLength(2);
    expect(lines[0].class).toContain('cm-md-callout-blue');
    expect(lines[1].class).toContain('cm-md-callout-red');
    expect(replaceDecos(ranges)).toHaveLength(2);
  });
});

describe('callout title widget reveal semantics', () => {
  const doc = '> [!note] Title\n> body line\n\nafter';
  // Line 1: "> [!note] Title" (0–15), line 2: "> body line" (16–27),
  // line 4: "after" (29–34)

  it('replaces only "[!type]" plus whitespace with an icon widget when the cursor is outside', () => {
    const state = createState(doc, 30); // on "after"
    const replaces = replaceDecos(getDecorationRanges(state));
    expect(replaces).toHaveLength(1);
    expect(replaces[0].from).toBe(2);
    expect(replaces[0].to).toBe(10); // end of "[!note] " — title stays in flow
    expect(replaces[0].widget).not.toBeNull();
    expect(replaces[0].widget!.group).toBe('blue');
    // Explicit title → icon-only widget; the title text remains document
    // text so inline.ts/links.ts can decorate markdown inside it.
    expect(replaces[0].widget!.title).toBe(null);
  });

  it('passes the capitalized type to the widget when there is no explicit title', () => {
    const noTitleDoc = '> [!note]\n> body\n\nafter';
    const state = createState(noTitleDoc, noTitleDoc.length);
    const replaces = replaceDecos(getDecorationRanges(state));
    expect(replaces).toHaveLength(1);
    expect(replaces[0].widget!.title).toBe('Note');
  });

  it('keeps the widget when the cursor is on a body line', () => {
    const state = createState(doc, 20); // inside "body line"
    const replaces = replaceDecos(getDecorationRanges(state));
    expect(replaces).toHaveLength(1);
  });

  it('reveals the raw marker when the cursor is on the first line', () => {
    const state = createState(doc, 5); // inside "[!note]"
    const replaces = replaceDecos(getDecorationRanges(state));
    expect(replaces).toHaveLength(0);
  });

  it('reveals when the cursor is at the very start of the title line', () => {
    const state = createState(doc, 0);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('reveals when the cursor is at the end of the title line', () => {
    const state = createState(doc, 15);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('reveals for a non-empty selection touching the first line', () => {
    const state = createSelState(doc, 5, 10); // selection within the title line
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('reveals for a selection spanning from before the callout into the first line', () => {
    const longDoc = 'before\n' + doc;
    const state = createSelState(longDoc, 0, 10);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('reveals for a reversed selection reaching the first line', () => {
    const state = createSelState(doc, 20, 3); // head on title line, anchor on body
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('reveals for a selection spanning the entire document', () => {
    const state = createSelState(doc, 0, doc.length);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(0);
  });

  it('keeps the widget for a selection that only touches body lines', () => {
    const state = createSelState(doc, 18, 25);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(1);
  });

  it('keeps the widget for a selection entirely after the callout', () => {
    const state = createSelState(doc, 29, 34);
    expect(replaceDecos(getDecorationRanges(state))).toHaveLength(1);
  });
});

describe('inline markdown in explicit titles', () => {
  it('keeps the title in the document flow so inline decorations apply', () => {
    const doc = '> [!tip] has **bold**\n> body\n\nafter';
    const state = createState(doc, doc.length); // cursor outside the callout
    // The callout replace covers only "[!tip] " — never the title text.
    const replaces = replaceDecos(getDecorationRanges(state));
    expect(replaces).toHaveLength(1);
    expect(doc.slice(replaces[0].from, replaces[0].to)).toBe('[!tip] ');
    // The production merge (decorations/index.ts) styles the bold span
    // inside the in-flow title.
    let boldRange: { from: number; to: number } | null = null;
    const iter = combineDecorations(state).iter();
    while (iter.value) {
      if ((iter.value.spec.class ?? '').includes('cm-md-bold')) {
        boldRange = { from: iter.from, to: iter.to };
      }
      iter.next();
    }
    expect(boldRange).not.toBeNull();
    expect(doc.slice(boldRange!.from, boldRange!.to)).toBe('bold');
  });
});

describe('nested blockquotes', () => {
  it('applies callout line classes to a nested plain blockquote inside a callout', () => {
    const doc = '> [!note] Title\n> > nested quote';
    const state = createState(doc, doc.length);
    const lines = lineDecos(getDecorationRanges(state));
    // Both lines belong to the outer callout; the nested plain quote adds none
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.class).toContain('cm-md-callout-blue');
    }
  });

  it('renders a nested callout inside a callout with its own group', () => {
    const doc = '> [!note] Outer\n> > [!danger] Inner';
    const state = createState(doc, 0); // cursor on outer title line
    const ranges = getDecorationRanges(state);
    const lines = lineDecos(ranges);
    // Outer contributes 2 line decos, inner contributes 1 on the second line
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => l.class.includes('cm-md-callout-red'))).toBe(true);
    // Outer title revealed (cursor on line 1); inner widget still rendered
    const replaces = replaceDecos(ranges);
    expect(replaces).toHaveLength(1);
    expect(replaces[0].widget!.group).toBe('red');
  });

  it('does not treat a nested callout marker as the outer callout', () => {
    // Outer blockquote's first line is plain text → outer is not a callout,
    // but the nested blockquote starting on line 2 is.
    const doc = '> plain text\n> > [!tip] Inner';
    const state = createState(doc, 0);
    const ranges = getDecorationRanges(state);
    const lines = lineDecos(ranges);
    expect(lines).toHaveLength(1);
    expect(lines[0].class).toContain('cm-md-callout-green');
  });
});
