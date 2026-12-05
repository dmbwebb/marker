import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { commentsState } from '../../../src/webview/comments/state';
import { compareChain } from '../../../src/webview/changes/model';
import { applyReplacements, keepComments } from '../../../src/webview/changes/revert';

const block = (id: string, quote: string) => `\n\n<!-- Comments (Marker)\n${id} on "${quote}"\n  Duncan 2026-10-31 12:02: Why?\n-->\n`;

/** Reverts every visible change of a → b, one at a time, through the real comment protection. */
function revertAll(a: string, b: string): string {
  let doc = b;
  for (let guard = 0; guard < 10; guard++) {
    const cmp = compareChain([{ id: 'old', text: a, kind: 'git', who: { author: 'claude' } }, { id: 'now', text: doc, kind: 'held' }]);
    const c = cmp.changes.find(x => !x.hidden);
    if (!c) break;
    const kept = keepComments(doc, [{ from: c.bFrom, to: c.bTo, insert: a.slice(c.aFrom, c.aTo) }]);
    expect(kept).not.toBeNull();
    const expected = applyReplacements(doc, kept!);
    const state = EditorState.create({ doc, extensions: commentsState({ author: 'Duncan' }) });
    const tr = state.update({ changes: kept!, userEvent: 'input.revert' });
    // Comment protection lets the planned edit through untouched.
    expect(tr.newDoc.toString()).toBe(expected);
    doc = expected;
  }
  return doc;
}

describe('keepComments', () => {
  it('keeps a comment on a replaced word, now on the older word', () => {
    const doc = 'The <!--c1-->dog<!--/c1--> sat.' + block('c1', 'dog');
    expect(keepComments(doc, [{ from: 4, to: 26, insert: 'cat' }])).toEqual([{ from: 4, to: 26, insert: '<!--c1-->cat<!--/c1-->' }]);
  });

  it('reverts the reviewer’s cases word for word, markers paired and in order', () => {
    const cases: Array<[string, string]> = [
      ['The cat sat on the mat.\n', 'The <!--c1-->dog<!--/c1--> sat on the mat.' + block('c1', 'dog')],
      ['The cat sat on the mat.\n', 'The big <!--c1-->dog<!--/c1--> lay on the mat.' + block('c1', 'dog')],
      ['The cat sat on the mat.' + block('c1', 'mat'), 'The dog sat on the <!--c1-->mat<!--/c1-->.' + block('c1', 'mat')],
      ['Alpha beta gamma delta.\n', 'Alpha <!--c1-->one two<!--/c1--> three delta.' + block('c1', 'one two')],
    ];
    for (const [a, b] of cases) {
      const out = revertAll(a, b);
      const line = out.split('\n')[0];
      expect(line.replace(/<!--\/?c\d+-->/g, '')).toBe(a.split('\n')[0]);
      expect(line.match(/<!--\/?c1-->/g)).toEqual(['<!--c1-->', '<!--/c1-->']);
      expect(out).toContain('<!-- Comments (Marker)');
    }
  });

  it('keeps marker lines around a block as whole lines', () => {
    const doc = 'Intro\n\n<!--c1-->\n| a | b |\n| - | - |\n| 1 | 2 |\n<!--/c1-->\n\nEnd' + block('c1', 'table');
    const from = doc.indexOf('<!--c1-->');
    const to = doc.indexOf('<!--/c1-->') + '<!--/c1-->\n'.length;
    const [r] = keepComments(doc, [{ from, to, insert: '| a | b |\n| - | - |\n| 9 | 2 |\n' }])!;
    expect(r.insert).toBe('<!--c1-->\n| a | b |\n| - | - |\n| 9 | 2 |\n<!--/c1-->\n');
  });

  it('drops markers the older text brings back for a thread that is gone or still elsewhere', () => {
    const doc = 'The cat sat. More <!--c2-->here<!--/c2-->.' + block('c2', 'here');
    const [r] = keepComments(doc, [{ from: 4, to: 7, insert: '<!--c1-->cow<!--/c1--> <!--c2-->x<!--/c2-->' }])!;
    expect(r.insert).toBe('cow x');
  });

  it('refuses a range that would cut a marker in two', () => {
    const doc = 'The <!--c1-->dog<!--/c1--> sat.' + block('c1', 'dog');
    expect(keepComments(doc, [{ from: 6, to: 16, insert: 'x' }])).toBeNull();
  });

  it('leaves documents without comments alone', () => {
    expect(keepComments('plain text', [{ from: 0, to: 5, insert: 'other' }])).toEqual([{ from: 0, to: 5, insert: 'other' }]);
  });
});
