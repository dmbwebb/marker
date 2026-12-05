import { describe, expect, it } from 'vitest';
import {
  addThreadChanges,
  deleteCommentChanges,
  deleteThreadChanges,
  editChanges,
  escapeText,
  findThread,
  hiddenRanges,
  nextThreadId,
  parseComments,
  plainQuote,
  protectedRanges,
  replyChanges,
  resolveChanges,
  unescapeText,
  type Change,
} from '../../../src/webview/comments/format';

function apply(doc: string, changes: Change[]): string {
  // Changes are against the original document; apply from the end.
  const sorted = [...changes].sort((a, b) => b.from - a.from || (b.to ?? b.from) - (a.to ?? a.from));
  for (const c of sorted) doc = doc.slice(0, c.from) + (c.insert ?? '') + doc.slice(c.to ?? c.from);
  return doc;
}

const DOC = [
  '# Notes',
  '',
  'The <!--c1-->response rate held above 91%<!--/c1--> across all of them.',
  '',
  '<!-- Comments (Marker)',
  'c1 on "response rate held above 91%"',
  '  Duncan 2026-10-31 14:02: Is this weighted?',
  '  Claude 2026-10-31 14:05: Unweighted.',
  '    Weighted it is 89.4%.',
  'c4 on "balance \\"tables\\"" (resolved)',
  '  Duncan: Use the 18.',
  '-->',
  '',
].join('\n');

describe('parseComments', () => {
  it('returns nothing for a document without HTML comments', () => {
    const parsed = parseComments('# Plain\n\ntext');
    expect(parsed.block).toBeNull();
    expect(parsed.markers).toEqual([]);
  });

  it('reads anchors, threads, replies, continuation lines and resolved state', () => {
    const parsed = parseComments(DOC);
    const a = parsed.anchors.get('c1')!;
    expect(DOC.slice(a.from, a.to)).toBe('response rate held above 91%');
    expect(a.block).toBe(false);
    const [c1, c4] = parsed.block!.threads;
    expect(c1.id).toBe('c1');
    expect(c1.quote).toBe('response rate held above 91%');
    expect(c1.resolved).toBe(false);
    expect(c1.comments.map(c => [c.author, c.time, c.text])).toEqual([
      ['Duncan', '2026-10-31 14:02', 'Is this weighted?'],
      ['Claude', '2026-10-31 14:05', 'Unweighted.\nWeighted it is 89.4%.'],
    ]);
    expect(c4.quote).toBe('balance "tables"');
    expect(c4.resolved).toBe(true);
    expect(c4.comments[0]).toMatchObject({ author: 'Duncan', time: '', text: 'Use the 18.' });
  });

  it('hides the block with the blank line before it when it ends the document', () => {
    const parsed = parseComments(DOC);
    const b = parsed.block!;
    expect(DOC.slice(0, b.hideFrom).endsWith('all of them.')).toBe(true);
    expect(b.hideTo).toBe(DOC.length);
    expect(hiddenRanges(parsed).find(r => r.from === b.hideFrom)).toMatchObject({ lines: false });
  });

  it('hides a block that text follows as whole lines', () => {
    const doc = 'a\n\n<!-- Comments (Marker)\nc1 on "a"\n  D: x\n-->\nmore text\n';
    const parsed = parseComments(doc);
    const r = hiddenRanges(parsed).at(-1)!;
    expect(r.lines).toBe(true);
    expect(doc.slice(r.from, r.to)).toBe('<!-- Comments (Marker)\nc1 on "a"\n  D: x\n-->');
  });

  it('ignores markers inside fenced code and an unrelated HTML comment', () => {
    const doc = '```\n<!--c1-->x<!--/c1-->\n```\n<!-- Comments: fix later -->\n';
    const parsed = parseComments(doc);
    expect(parsed.markers).toEqual([]);
    expect(parsed.block).toBeNull();
  });

  it('treats markers on lines of their own as a block anchor', () => {
    const doc = 'before\n<!--c2-->\n| a | b |\n|---|---|\n<!--/c2-->\nafter\n\n<!-- Comments (Marker)\nc2 on "a b"\n  D: x\n-->\n';
    const parsed = parseComments(doc);
    const a = parsed.anchors.get('c2')!;
    expect(a.block).toBe(true);
    expect(doc.slice(a.from, a.to)).toBe('| a | b |\n|---|---|');
    expect(parsed.markers.every(m => m.line)).toBe(true);
    expect(protectedRanges(parsed, doc.length).map(([f, t]) => doc.slice(f, t)).slice(0, 2)).toEqual(['<!--c2-->\n', '<!--/c2-->\n']);
    // A marker whose thread is gone stays hidden but is not protected.
    const orphan = parseComments('x <!--c7-->y<!--/c7--> z');
    expect(protectedRanges(orphan, 24)).toEqual([]);
  });

  it('keeps an anchor whose text was all deleted, and one whose closing marker is gone', () => {
    const parsed = parseComments('x <!--c1--><!--/c1--> y <!--c2-->z');
    expect(parsed.anchors.get('c1')).toMatchObject({ from: 11, to: 11 });
    const c2 = parsed.anchors.get('c2')!;
    expect(c2.from).toBe(c2.to);
  });

  it('ignores the syntax written inside inline code', () => {
    const doc = 'Use `<!--c1-->` and ``<!--/c1-->`` to mark it; real <!--c2-->text<!--/c2-->.';
    const parsed = parseComments(doc);
    expect(parsed.markers.map(m => m.id)).toEqual(['c2', 'c2']);
  });

  it('reads a block closed at the end of its last comment line, and times with seconds', () => {
    const doc = 'x <!--c1-->y<!--/c1-->\n\n<!-- Comments (Marker)\nc1 on "y"\n  Claude 2026-10-31 14:02:33: Done. -->\n';
    const parsed = parseComments(doc);
    const t = parsed.block!.threads[0];
    expect(t.comments[0]).toMatchObject({ author: 'Claude', time: '2026-10-31 14:02:33', text: 'Done.' });
    expect(parsed.block!.closeInline).toBe(true);
    const out = apply(doc, addThreadChanges(doc, parsed, { from: 0, to: 1, block: false }, 'c2', 'x', { author: 'D', time: '', text: 'Hi' }));
    expect(out.endsWith('  Claude 2026-10-31 14:02:33: Done.\nc2 on "x"\n  D: Hi\n-->\n')).toBe(true);
    expect(parseComments(out).block!.threads.map(th => th.id)).toEqual(['c1', 'c2']);
  });

  it('a marker line keeps a list item\'s indent or a quote\'s marks', () => {
    const doc = '1. Step\n   ```bash\n   ls\n   ```\n2. Next\n';
    const from = doc.indexOf('   ```bash');
    const to = doc.indexOf('2. Next') - 1;
    const out = apply(doc, addThreadChanges(doc, parseComments(doc), { from, to, block: true }, 'c1', 'ls', { author: 'D', time: '', text: 'x' }));
    expect(out.startsWith('1. Step\n   <!--c1-->\n   ```bash\n   ls\n   ```\n   <!--/c1-->\n2. Next\n')).toBe(true);
    const quoted = '> ```\n> code\n> ```\n';
    const q = apply(quoted, addThreadChanges(quoted, parseComments(quoted), { from: 0, to: quoted.length - 1, block: true }, 'c1', 'code', { author: 'D', time: '', text: 'x' }));
    expect(q.startsWith('> <!--c1-->\n> ```\n> code\n> ```\n> <!--/c1-->\n')).toBe(true);
    expect(parseComments(q).anchors.get('c1')!.block).toBe(true);
  });

  it('prefers the pair that still holds text when an id is duplicated', () => {
    const parsed = parseComments('<!--c1--><!--/c1-->a <!--c1-->kept<!--/c1--> b');
    const a = parsed.anchors.get('c1')!;
    expect(a.to - a.from).toBe(4);
  });

  it('round-trips --> inside comment text', () => {
    expect(unescapeText(escapeText('a --> b --\\> c'))).toBe('a --> b --\\> c');
    expect(escapeText('a --> b')).not.toContain('-->');
  });

  it('a comment line that reads like a thread header stays part of the comment', () => {
    const doc = 'x\n\n<!-- Comments (Marker)\nc1 on "x"\n  Duncan: First line\n    c2 on "y"\nc3 on "z"\n  Duncan: Next.\n-->\n';
    const threads = parseComments(doc).block!.threads;
    expect(threads.map(t => t.id)).toEqual(['c1', 'c3']);
    expect(threads[0].comments[0].text).toBe('First line\nc2 on "y"');
  });
});

describe('writing comments', () => {
  const comment = { author: 'Duncan', time: '2026-10-31 15:00', text: 'Why?' };

  it('creates the block on the first comment, one blank line after the text', () => {
    const doc = 'Hello world.\n';
    const out = apply(doc, addThreadChanges(doc, parseComments(doc), { from: 6, to: 11, block: false }, 'c1', 'world', comment));
    expect(out).toBe('Hello <!--c1-->world<!--/c1-->.\n\n<!-- Comments (Marker)\nc1 on "world"\n  Duncan 2026-10-31 15:00: Why?\n-->\n');
    const parsed = parseComments(out);
    expect(findThread(parsed, 'c1')!.comments[0].text).toBe('Why?');
  });

  it('adds a block anchor on lines of its own', () => {
    const doc = 'a\n```\ncode\n```\nb\n';
    const out = apply(doc, addThreadChanges(doc, parseComments(doc), { from: 2, to: 14, block: true }, 'c1', 'code', comment));
    expect(out.startsWith('a\n<!--c1-->\n```\ncode\n```\n<!--/c1-->\nb\n')).toBe(true);
    expect(parseComments(out).anchors.get('c1')!.block).toBe(true);
  });

  it('appends later threads inside the existing block', () => {
    const parsed = parseComments(DOC);
    const out = apply(DOC, addThreadChanges(DOC, parsed, { from: 2, to: 7, block: false }, nextThreadId(parsed), 'Notes', comment));
    const threads = parseComments(out).block!.threads;
    expect(threads.map(t => t.id)).toEqual(['c1', 'c4', 'c5']);
    expect(out.endsWith('  Duncan 2026-10-31 15:00: Why?\n-->\n')).toBe(true);
  });

  it('replies, resolves, edits and deletes replies in place', () => {
    let doc = DOC;
    let t = findThread(parseComments(doc), 'c1')!;
    doc = apply(doc, replyChanges(t, { author: 'Duncan', time: '2026-10-31 15:01', text: 'Thanks.\n\nBoth, then.' }));
    t = findThread(parseComments(doc), 'c1')!;
    expect(t.comments.map(c => c.text)).toEqual(['Is this weighted?', 'Unweighted.\nWeighted it is 89.4%.', 'Thanks.\n\nBoth, then.']);
    expect(findThread(parseComments(doc), 'c4')!.comments).toHaveLength(1);

    doc = apply(doc, resolveChanges(t, true));
    t = findThread(parseComments(doc), 'c1')!;
    expect(t.resolved).toBe(true);

    doc = apply(doc, editChanges(t, 0, 'Is this weighted by size?'));
    t = findThread(parseComments(doc), 'c1')!;
    expect(t.comments[0]).toMatchObject({ author: 'Duncan', time: '2026-10-31 14:02', text: 'Is this weighted by size?' });

    doc = apply(doc, deleteCommentChanges(doc, parseComments(doc), t, 1));
    t = findThread(parseComments(doc), 'c1')!;
    expect(t.comments.map(c => c.author)).toEqual(['Duncan', 'Duncan']);
  });

  it('deleting a thread removes its markers; deleting the last removes the block', () => {
    let doc = DOC;
    doc = apply(doc, deleteThreadChanges(doc, parseComments(doc), 'c4'));
    expect(parseComments(doc).block!.threads.map(t => t.id)).toEqual(['c1']);
    doc = apply(doc, deleteThreadChanges(doc, parseComments(doc), 'c1'));
    expect(doc).toBe('# Notes\n\nThe response rate held above 91% across all of them.\n');
  });

  it('gives the next id past every id in use', () => {
    expect(nextThreadId(parseComments(DOC))).toBe('c5');
    expect(nextThreadId(parseComments('plain'))).toBe('c1');
  });

  it('quotes Markdown as plain text', () => {
    expect(plainQuote('the **bold** [link](http://x) `code` ==hi== <!--c2-->x<!--/c2-->')).toBe('the bold link code hi x');
    expect(plainQuote('- item one\n- item two')).toBe('item one item two');
  });
});
