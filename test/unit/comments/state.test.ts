import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { Highlight } from '../../../src/webview/highlight-extension';
import { externalChange } from '../../../src/webview/change-marks';
import { commentRange, commentsField, commentsState, stripComments } from '../../../src/webview/comments/state';
import { hiddenRanges, parseComments } from '../../../src/webview/comments/format';

const BLOCK = '\n\n<!-- Comments (Marker)\nc1 on "rate"\n  Duncan 2026-10-31 14:02: Weighted?\n-->\n';
const DOC = 'The <!--c1-->rate<!--/c1--> held.' + BLOCK;

function make(doc: string, pos = 0): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.cursor(pos),
    extensions: [markdown({ extensions: [GFM, Highlight] }), commentsState({ author: 'Duncan' })],
  });
}

function range(doc: string, from: string, to = from) {
  const state = make(doc);
  const a = doc.indexOf(from);
  const b = doc.indexOf(to, a) + to.length;
  const r = commentRange(state, a, b);
  return r && { ...r, text: doc.slice(r.from, r.to) };
}

describe('comments state', () => {
  it('opens the thread whose text the caret enters, and closes it on leaving', () => {
    let state = make(DOC);
    state = state.update({ selection: { anchor: DOC.indexOf('rate') + 2 }, userEvent: 'select' }).state;
    expect(state.field(commentsField).active).toBe('c1');
    state = state.update({ selection: { anchor: DOC.indexOf('held') }, userEvent: 'select' }).state;
    expect(state.field(commentsField).active).toBeNull();
  });

  it('keeps markers when a deletion covers them', () => {
    const state = make(DOC);
    const from = DOC.indexOf('The');
    const to = DOC.indexOf('held');
    const next = state.update({ changes: { from, to }, userEvent: 'delete' }).state;
    expect(next.doc.toString().startsWith('<!--c1--><!--/c1-->held.')).toBe(true);
    const a = next.field(commentsField).parsed.anchors.get('c1')!;
    expect(a.from).toBe(a.to);
  });

  it('lets external updates change markers', () => {
    const state = make(DOC);
    const from = DOC.indexOf('<!--c1-->');
    const next = state.update({ changes: { from, to: from + 9 }, annotations: externalChange.of(true) }).state;
    expect(next.doc.toString()).not.toContain('<!--c1-->');
  });

  it('never puts the caret past the hidden block at the end', () => {
    const state = make(DOC);
    const next = state.update({ selection: { anchor: DOC.length }, userEvent: 'select.pointer' }).state;
    expect(next.selection.main.head).toBe(DOC.indexOf('held.') + 'held.'.length);
    const all = state.update({ selection: { anchor: 0, head: DOC.length }, userEvent: 'select' }).state;
    expect(all.selection.main.to).toBe(DOC.indexOf('held.') + 'held.'.length);
  });

  it('an arrow press that only crossed a hidden marker takes one more step', () => {
    const before = DOC.indexOf('<!--c1-->');
    const state = make(DOC, before);
    const crossed = before + '<!--c1-->'.length;
    const next = state.update({ selection: { anchor: crossed }, userEvent: 'select' }).state;
    expect(next.selection.main.head).toBe(crossed + 1);
    const back = make(DOC, crossed).update({ selection: { anchor: before }, userEvent: 'select' }).state;
    expect(back.selection.main.head).toBe(before - 1);
  });

  it('marks threads with new comments from someone else after an external update', () => {
    const state = make(DOC);
    const reply = DOC.replace('Weighted?\n', 'Weighted?\n  Claude 2026-10-31 14:05: No.\n');
    const next = state.update({
      changes: { from: 0, to: DOC.length, insert: reply },
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
    }).state;
    expect([...next.field(commentsField).unseen]).toEqual(['c1']);
    const opened = next.update({ selection: { anchor: reply.indexOf('rate') + 1 }, userEvent: 'select' }).state;
    expect(opened.field(commentsField).unseen.size).toBe(0);
  });
});

describe('review regressions', () => {
  it('text an agent appends after the block stays visible and editable', () => {
    const state = make(DOC);
    const next = state.update({
      changes: { from: DOC.length, insert: '\n## Appendix\n\nAgent wrote this.\n' },
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)],
    }).state;
    const b = next.field(commentsField).parsed.block!;
    const tail = next.doc.toString().slice(b.hideTo);
    expect(tail).toContain('Agent wrote this.');
  });

  describe('a block with text after it keeps its own lines', () => {
    const MID = 'Body.\n<!-- Comments (Marker)\nc1 on "x"\n  D: x\n-->\nAppended <!--c1-->x<!--/c1-->.\n';
    const from = MID.indexOf('<!-- Comments');
    const threads = (s: EditorState) => s.field(commentsField).parsed.block?.threads.length ?? 0;

    it('Backspace after it cannot join its first line to the text above', () => {
      const next = make(MID).update({ changes: { from: from - 1, to: from }, userEvent: 'delete.backward' }).state;
      expect(next.doc.toString()).toBe(MID);
      expect(threads(next)).toBe(1);
    });

    it('a deletion across it keeps the line break in front of it', () => {
      const next = make(MID).update({ changes: { from: 2, to: MID.indexOf('Appended') }, userEvent: 'delete' }).state;
      expect(next.doc.toString()).toBe('Bo\n' + MID.slice(from));
      expect(threads(next)).toBe(1);
    });

    it('nothing is typed onto its first or last line', () => {
      const end = MID.indexOf('-->\nAppended') + 3;
      for (const at of [from, end]) {
        const next = make(MID).update({ changes: { from: at, insert: 'x' }, userEvent: 'input.type' }).state;
        expect(next.doc.toString()).toBe(MID);
      }
    });

    it('blank lines next to it can still be removed', () => {
      const doc = MID.replace('Body.\n', 'Body.\n\n');
      const at = doc.indexOf('<!-- Comments');
      const next = make(doc).update({ changes: { from: at - 1, to: at }, userEvent: 'delete.backward' }).state;
      expect(next.doc.toString()).toBe(MID);
    });
  });

  it('closing a code fence typed above commented text brings its comments back', () => {
    const doc = 'Intro.\n\nThe <!--c1-->rate<!--/c1--> held.' + BLOCK;
    let state = make(doc);
    const type = (text: string) => {
      const at = state.doc.toString().indexOf('\n\nThe');
      state = state.update({ changes: { from: at, insert: text }, userEvent: 'input.type' }).state;
    };
    type('\n```');
    type('\na < b');
    expect(state.field(commentsField).parsed.block).toBeNull();
    type('\n```');
    expect(state.field(commentsField).parsed.block?.threads.map(t => t.id)).toEqual(['c1']);
  });

  it('a marker left alone on its line by a deletion hides as a whole line', () => {
    const doc = 'Some <!--c1-->words here.\n<!--/c1--> Next\n\nMore.' + BLOCK;
    const at = doc.indexOf(' Next') + 1;
    const state = make(doc).update({ changes: { from: at, to: at + 4 }, userEvent: 'delete' }).state;
    expect(state.field(commentsField).parsed.markers.find(m => m.close)?.line).toBe(true);
  });

  it('typing keeps the parsed comments equal to a full parse', () => {
    const docs = [
      'The <!--c1-->rate<!--/c1--> held. More.\n\nNext <!--c2-->para<!--/c2--> here `x`.\n\n<!-- Comments (Marker)\nc1 on "rate"\n  Duncan 2026-10-31 14:02: Weighted?\nc2 on "para"\n  D: x\n-->\n',
      'Some <!--c1-->words here.\n<!--/c1--> Next para.\n\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan 2026-10-31 14:02: Hm.\n-->\n',
      'Body.\n\n<!-- Comments (Marker)\nc1 on "x"\n  Duncan 2026-10-31 14:02: Hm.\n-->\n\nAppended <!--c1-->x<!--/c1--> abc.\n',
      '> <!--c1-->\n> ```\n> code\n> ```\n> <!--/c1-->\n\nafter ``\n\n<!-- Comments (Marker)\nc1 on "code"\n  D: y -->',
      '- <!--c1-->item<!--/c1--> one\n  - <!--c2-->nested `a` b<!--/c2-->\n\n~~~\n<!--c3-->\n~~~\n\n<!-- Comments (Marker)\nc1 on "item"\n  D: x\nc2 on "n"\n  D: y\n-->\n\n',
    ];
    // Inline markers' line bounds are only read for markers alone on their line.
    const comparable = (p: ReturnType<typeof parseComments>) => JSON.stringify({
      block: p.block, anchors: [...p.anchors.entries()].sort(),
      markers: p.markers.map(m => (m.line ? m : { ...m, lineFrom: 0, lineTo: 0 })),
    });
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const inserts = ['a', ' ', '\n', '`', '```', '~~~', '-', 'x\n', '\n\n', ''];
    for (const start of docs) {
      for (let run = 0; run < 150; run++) {
        let state = make(start);
        for (let step = 0; step < 6; step++) {
          const len = state.doc.length;
          const from = rnd(len + 1);
          const to = Math.min(len, from + (rnd(3) === 0 ? rnd(5) : 0));
          // The caret never rests inside a hidden range (atomic, or past the trailing block).
          const parsed = state.field(commentsField).parsed;
          if (hiddenRanges(parsed).some(r => from > r.from && from < (r.lines ? r.to + 1 : r.to))) continue;
          const before = state.doc.toString();
          state = state.update({ changes: { from, to, insert: inserts[rnd(inserts.length)] }, userEvent: 'input' }).state;
          const full = comparable(parseComments(state.doc.toString()));
          if (comparable(state.field(commentsField).parsed) !== full) {
            expect({ before, after: state.doc.toString(), parsed: comparable(state.field(commentsField).parsed) }).toEqual({ before, after: state.doc.toString(), parsed: full });
          }
        }
      }
    }
  });

  it('typing at the edge of a hidden range does not join it', () => {
    const doc = 'a\n\n<!-- Comments (Marker)\nc1 on "a"\n  D: x\n-->\nAfter.\n';
    let state = make(doc);
    const at = doc.indexOf('After.');
    state = state.update({ changes: { from: at, insert: 'xy' }, userEvent: 'input.type' }).state;
    state = state.update({ changes: { from: at + 1, to: at + 2 }, userEvent: 'delete.backward' }).state;
    expect(state.doc.toString()).toContain('\n-->\nxAfter.');
  });

  it('moving a commented line carries its markers instead of duplicating them', () => {
    const doc = 'First line.\nThe <!--c1-->rate<!--/c1--> held.\nThird.' + BLOCK;
    const state = make(doc);
    const lineEnd = doc.indexOf('\nThird.');
    // What Alt+Up does: delete the line and insert it above.
    const moved = state.update({
      changes: [{ from: 0, insert: 'The <!--c1-->rate<!--/c1--> held.\n' }, { from: doc.indexOf('The'), to: lineEnd + 1 }],
      userEvent: 'move.line',
    }).state;
    const out = moved.doc.toString();
    expect(out.match(/<!--c1-->/g)).toHaveLength(1);
    expect(out.startsWith('The <!--c1-->rate<!--/c1--> held.\nFirst line.\nThird.')).toBe(true);
  });

  it('copying text drops hidden markers but keeps the same syntax shown inside code', () => {
    const doc = 'Use `<!--c9-->` in code. The <!--c1-->rate<!--/c1--> held.' + BLOCK;
    const state = make(doc).update({ selection: { anchor: 0, head: doc.indexOf(' held.') } }).state;
    const filter = state.facet(EditorView.clipboardOutputFilter)[0];
    expect(filter(state.sliceDoc(0, doc.indexOf(' held.')), state)).toBe('Use `<!--c9-->` in code. The rate');
  });

  it('keeps markers out of inline maths', () => {
    const doc = 'The effect $\\beta + \\gamma$ is large.\n';
    const state = make(doc);
    const r = commentRange(state, doc.indexOf('effect'), doc.indexOf('\\beta') + 5)!;
    expect(doc.slice(r.from, r.to)).toBe('effect $\\beta + \\gamma$');
  });
});

describe('where a new comment goes', () => {
  it('trims whitespace and keeps markers after a heading or list marker', () => {
    expect(range('# Title here\n', '# Title')).toMatchObject({ text: 'Title', block: false });
    expect(range('- [ ] task text\n', '- [ ] task')).toMatchObject({ text: 'task' });
    expect(range('> quoted words\n', '> quoted')).toMatchObject({ text: 'quoted' });
    expect(range('a  spaced  b\n', '  spaced  ')).toMatchObject({ text: 'spaced' });
  });

  it('goes outside emphasis and links when the selection reaches their text edges', () => {
    expect(range('x **bold** y\n', 'bold')).toMatchObject({ text: '**bold**' });
    expect(range('see [the plan](pap.md) now\n', 'the plan')).toMatchObject({ text: '[the plan](pap.md)' });
    expect(range('x **bold words** y\n', 'old wo')).toMatchObject({ text: 'old wo' });
  });

  it('widens to whole inline code spans', () => {
    expect(range('run `npm test` now\n', 'test` now')).toMatchObject({ text: '`npm test` now' });
  });

  it('wraps code blocks, tables and maths as whole lines', () => {
    const code = 'intro\n```py\nx = 1\n```\nafter\n';
    expect(range(code, 'x = 1')).toMatchObject({ block: true, text: '```py\nx = 1\n```' });
    const table = 'intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nafter\n';
    expect(range(table, '| 1')).toMatchObject({ block: true, text: '| a | b |\n|---|---|\n| 1 | 2 |' });
    const math = 'intro\n\n$$\nx^2\n$$\n\nafter\n';
    expect(range(math, 'x^2')).toMatchObject({ block: true, text: '$$\nx^2\n$$' });
  });

  it('refuses YAML front matter', () => {
    expect(range('---\ntitle: x\n---\nbody\n', 'title')).toBeNull();
  });
});

describe('stripComments', () => {
  it('removes markers, marker lines and the comment block from copied text', () => {
    expect(stripComments('The <!--c1-->rate<!--/c1--> held.' + BLOCK)).toBe('The rate held.\n');
    expect(stripComments('a\n<!--c2-->\n```\nx\n```\n<!--/c2-->\nb')).toBe('a\n```\nx\n```\nb');
    expect(stripComments('<!-- keep me -->')).toBe('<!-- keep me -->');
    expect(stripComments('```\n<!--c1-->x<!--/c1-->\n```')).toBe('```\n<!--c1-->x<!--/c1-->\n```');
  });

  it('also strips text with Windows line endings, as pasted text can have', () => {
    const crlf = ('The <!--c1-->rate<!--/c1--> held.' + BLOCK).replace(/\n/g, '\r\n');
    expect(stripComments(crlf)).toBe('The rate held.\n');
    const state = make('Text.\n');
    const filters = state.facet(EditorView.clipboardInputFilter);
    expect(filters.reduce((text, f) => f(text, state), crlf)).toBe('The rate held.\n');
  });
});
