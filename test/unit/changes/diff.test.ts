import { describe, expect, it } from 'vitest';
import { applyChanges, diffTexts, tokenize, type DiffChange } from '../../../src/webview/changes/diff';
import { textAt } from './fixture';

const show = (a: string, b: string, changes: DiffChange[]): string[] =>
  changes.map(c => `${c.block ? 'B ' : ''}${JSON.stringify(a.slice(c.aFrom, c.aTo))} -> ${JSON.stringify(b.slice(c.bFrom, c.bTo))}`);

function diff(a: string, b: string): string[] {
  const r = diffTexts(a, b);
  expect(applyChanges(a, b, r.changes)).toBe(b);
  return show(a, b, r.changes);
}

/** A small seeded generator, so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const WORDS = ['the', 'pilot', 'ran', 'for', 'three', 'weeks', '**bold**', 'Ward', '4', 'of', '—', 'a', ',', '.', '<!--c1-->', 'villages', 'season'];

function randomDoc(r: () => number, paragraphs: number): string {
  const out: string[] = [];
  for (let p = 0; p < paragraphs; p++) {
    const n = 3 + Math.floor(r() * 25);
    const words = Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]);
    const kind = r();
    out.push((kind < 0.15 ? '## ' : kind < 0.35 ? '- ' : '') + words.join(' '));
  }
  return out.join(r() < 0.5 ? '\n\n' : '\n');
}

function mutate(r: () => number, text: string, edits: number): string {
  let t = text;
  for (let i = 0; i < edits; i++) {
    const pos = Math.floor(r() * (t.length + 1));
    const len = Math.floor(r() * 12);
    const ins = r() < 0.5 ? '' : WORDS[Math.floor(r() * WORDS.length)] + (r() < 0.3 ? '\n\n' : ' ');
    t = t.slice(0, pos) + ins + t.slice(pos + len);
  }
  return t;
}

describe('tokenize', () => {
  it('covers every character with words, spaces, punctuation runs, line breaks and comment markers', () => {
    const text = 'A **bold** move—Friday’s <!--c12-->call<!--/c12-->,\n\n  next';
    const starts = tokenize(text);
    const tokens = starts.slice(0, -1).map((s, i) => text.slice(s, starts[i + 1]));
    expect(tokens.join('')).toBe(text);
    expect(tokens).toContain('**');
    expect(tokens).toContain('Friday’s');
    expect(tokens).toContain('<!--c12-->');
    expect(tokens).toContain('<!--/c12-->');
    expect(tokens.filter(t => t === '\n')).toHaveLength(2);
  });
});

describe('diffTexts', () => {
  it('finds nothing in identical texts', () => {
    expect(diffTexts('same\ntext', 'same\ntext')).toEqual({ changes: [], coarse: false });
  });

  it('reads the fieldwork typo pass word by word, with whole new lines as blocks', () => {
    expect(diff(textAt(2), textAt(4))).toEqual([
      '"seasn" -> "season"',
      '"coverd" -> "covered"',
      '"; both times the backup ran overnight" -> ", and both times the overnight backup recovered the data"',
      '"respondants" -> "respondents"',
      'B "" -> "- Starting interviews before nine, ahead of the midday heat\\n"',
      '"periurban" -> "peri-urban"',
      '"time preference" -> "time-preference"',
      '"loosing" -> "losing"',
      '"Fridays" -> "Friday’s"',
      '"" -> " Ask Sam whether Ward 4 can be revisited in January."',
      '"to " -> ""',
      'B "" -> "  Claude 2026-10-31 12:06: Unweighted. Weighted by household count it is 89.4%.\\n"',
    ]);
  });

  it('splits inserted sections into one block per heading or paragraph', () => {
    const changes = diff(textAt(0), textAt(1));
    expect(changes).toContain('B "" -> "## Budget\\n\\n"');
    expect(changes.find(c => c.includes('Field costs'))).toMatch(/^B "" -> "Field costs/);
  });

  it('puts an added sentence between the full stops, not across them', () => {
    expect(diff('The sync failed twice.\n', 'The sync failed twice. Ask Sam.\n')).toEqual(['"" -> " Ask Sam."']);
  });

  it('prefers the later of two equally good places for an insertion', () => {
    expect(diff('Paying the bonus at the endline', 'Paying the bonus weekly rather than at the endline'))
      .toEqual(['"" -> "weekly rather than "']);
  });

  it('shows markup added around words as one change', () => {
    expect(diff('a word here', 'a **word** here')).toEqual(['"word" -> "**word**"']);
    expect(diff('see the plan now', 'see the [plan](plan.md) now')).toEqual(['"plan" -> "[plan](plan.md)"']);
    expect(diff('two words here', 'two *words here*')).toEqual(['"words here" -> "*words here*"']);
  });

  it('grows punctuation glued between words to the whole word', () => {
    expect(diff('the time preference questions', 'the time-preference questions')).toEqual(['"time preference" -> "time-preference"']);
  });

  it('merges edits separated by a single space', () => {
    expect(diff('the quick brown fox', 'the slow red fox')).toEqual(['"quick brown" -> "slow red"']);
  });

  it('keeps separate edits apart when real words sit between them', () => {
    expect(diff('one seasn and covred words', 'one season and covered words')).toEqual([
      '"seasn" -> "season"',
      '"covred" -> "covered"',
    ]);
  });

  it('marks whole removed lines as blocks, anywhere in the document', () => {
    expect(diff('# T\n\n- a\n- b\n- c\n', '# T\n\n- a\n- c\n')).toEqual(['B "- b\\n" -> ""']);
    expect(diff('Intro\n\nGone para\n', 'Intro\n')).toEqual(['B "\\nGone para\\n" -> ""']);
    expect(diff('First\n\nSecond', 'Second')).toEqual(['B "First\\n\\n" -> ""']);
  });

  it('marks whole new lines at the start and end as blocks', () => {
    expect(diff('Body', '# Title\n\nBody')).toEqual(['B "" -> "# Title\\n\\n"']);
    expect(diff('Body', 'Body\n\nMore')).toEqual(['B "" -> "\\n\\nMore"']);
  });

  it('splits a sentence and a new paragraph added together', () => {
    expect(diff('Rerun the tables.\n\nEnd', 'Rerun the tables. Then send.\n\nNew para here.\n\nEnd')).toEqual([
      '"" -> " Then send."',
      'B "" -> "\\n\\nNew para here."',
    ]);
  });

  it('shows a rewritten paragraph as removed and new lines', () => {
    const a = 'Intro\n\nThe pilot ran for three weeks in the dry season.\n\nEnd';
    const b = 'Intro\n\nBudget overruns came mostly from fuel and vehicles.\n\nEnd';
    expect(diff(a, b)).toEqual(['B "The pilot ran for three weeks in the dry season." -> "Budget overruns came mostly from fuel and vehicles."']);
  });

  it('never merges a comment made on a short word with the word itself', () => {
    for (const word of ['mat', '91%', 'Q3', 'a']) {
      expect(diff(`on the ${word}. Next`, `on the <!--c1-->${word}<!--/c1-->. Next`)).toEqual(['"" -> "<!--c1-->"', '"" -> "<!--/c1-->"']);
      expect(diff(`on the <!--c4-->${word}<!--/c4-->. Next`, `on the ${word}. Next`)).toEqual(['"<!--c4-->" -> ""', '"<!--/c4-->" -> ""']);
    }
  });

  it('reads a rewritten clause as one change, without a lone punctuation deletion', () => {
    expect(diff('The sync failed twice; both times the backup ran overnight.', 'The sync failed twice, and both times the overnight backup recovered the data.'))
      .toEqual(['"; both times the backup ran overnight" -> ", and both times the overnight backup recovered the data"']);
  });

  it('keeps whole new or removed lines apart from a word replaced at the end of the line before them', () => {
    expect(diff('Intro\n\nThe end is near\n', 'Intro\n\nThe end is close\n\nA new paragraph here.\n'))
      .toEqual(['"near" -> "close"', 'B "" -> "\\n\\nA new paragraph here."']);
    expect(diff('Intro\n\nThe end is near\n\nOld para goes.\n', 'Intro\n\nThe end is close\n'))
      .toEqual(['"near" -> "close"', 'B "\\n\\nOld para goes." -> ""']);
    // A comment block added after a changed last word is a block of its own.
    const block = '<!-- Comments (Marker)\nc1 on "x"\n  Duncan 2026-10-31 12:02: Hi\n-->';
    expect(diff('- call Sam\n', `- call Rado\n\n${block}\n`)).toEqual(['"Sam" -> "Rado"', `B "" -> ${JSON.stringify(`\n\n${block}`)}`]);
  });

  it('never slides a change into the middle of an emoji or an accented letter', () => {
    // 😃 and 😁 share their first UTF-16 unit, so sliding by code unit split both.
    expect(diff('😀😁', '😀😃😁')).toEqual(['"" -> "😃"']);
    expect(diff('a 😀😁 b', 'a 😀😃😁 b')).toEqual(['"" -> "😃"']);
    const splits = (s: string, p: number): boolean => p > 0 && p < s.length &&
      /[\uD800-\uDBFF]/.test(s[p - 1]) && /[\uDC00-\uDFFF]/.test(s[p]);
    for (const [a, b] of [['😀😁😂', '😀😂'], ['x 😀😁 y', 'x 😀😃😁 y'], ['note 😃😁', 'note 😃😃😁']]) {
      for (const c of diffTexts(a, b).changes) {
        expect([splits(a, c.aFrom), splits(a, c.aTo), splits(b, c.bFrom), splits(b, c.bTo)]).toEqual([false, false, false, false]);
      }
    }
  });

  it('keeps comment markers whole', () => {
    expect(diff('the response rate held', 'the <!--c1-->response rate<!--/c1--> held')).toEqual([
      '"" -> "<!--c1-->"',
      '"" -> "<!--/c1-->"',
    ]);
  });

  it('reconstructs the new text exactly for random edits', () => {
    const r = rng(7);
    for (let i = 0; i < 300; i++) {
      const a = randomDoc(r, 1 + Math.floor(r() * 8));
      const b = mutate(r, a, 1 + Math.floor(r() * 6));
      for (const cleanup of [true, false]) {
        const { changes } = diffTexts(a, b, { cleanup });
        expect(applyChanges(a, b, changes)).toBe(b);
        for (let k = 1; k < changes.length; k++) {
          expect(changes[k].aFrom).toBeGreaterThanOrEqual(changes[k - 1].aTo);
          expect(changes[k].bFrom).toBeGreaterThanOrEqual(changes[k - 1].bTo);
        }
        for (const c of changes) expect(c.aTo > c.aFrom || c.bTo > c.bFrom).toBe(true);
      }
    }
  });

  it('falls back to whole lines past the edit limit, still exact', () => {
    const r = rng(11);
    const a = randomDoc(r, 3);
    const b = mutate(r, a, 40);
    const result = diffTexts(a, b, { maxTokenEdits: 2 });
    expect(result.coarse).toBe(true);
    expect(result.changes.every(c => c.block)).toBe(true);
    expect(applyChanges(a, b, result.changes)).toBe(b);
  });

  it('falls back to whole lines when the time budget runs out', () => {
    let t = 0;
    const r = rng(3);
    const a = randomDoc(r, 40);
    const b = mutate(r, a, 30);
    const result = diffTexts(a, b, { now: () => (t += 50), budgetMs: 100 });
    expect(result.coarse).toBe(true);
    expect(applyChanges(a, b, result.changes)).toBe(b);
  });

  it('stays fast on a long document with scattered edits', () => {
    const r = rng(5);
    const a = randomDoc(r, 4000);
    const b = mutate(r, a, 200);
    expect(a.length).toBeGreaterThan(200_000);
    const start = performance.now();
    const result = diffTexts(a, b);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(applyChanges(a, b, result.changes)).toBe(b);
    expect(result.changes.length).toBeGreaterThan(50);
  });

  it('bounds a document rewritten from top to bottom', () => {
    const r = rng(9);
    const a = randomDoc(r, 3000);
    const b = randomDoc(r, 3000);
    const start = performance.now();
    const result = diffTexts(a, b);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(applyChanges(a, b, result.changes)).toBe(b);
  });
});
