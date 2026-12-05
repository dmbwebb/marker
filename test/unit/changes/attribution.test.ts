import { describe, expect, it } from 'vitest';
import { attributedDiff, stepAuthor, whoKey, type ChainState } from '../../../src/webview/changes/attribution';
import { applyChanges } from '../../../src/webview/changes/diff';

const git = (id: string, text: string, author: ChainState['who'] = { author: 'you' }): ChainState => ({ id, text, kind: 'git', who: author });
const held = (id: string, text: string): ChainState => ({ id, text, kind: 'held' });
const pre = (id: string, text: string): ChainState => ({ id: `${id}:pre`, text, kind: 'held' });
const post = (id: string, text: string): ChainState => ({ id, text, kind: 'held', outside: true, preId: `${id}:pre` });

/** Each change as `who: "old" -> "new"`. */
function blame(chain: ChainState[]): string[] {
  const a = chain[0].text;
  const b = chain[chain.length - 1].text;
  const { changes } = attributedDiff(chain);
  expect(applyChanges(a, b, changes)).toBe(b);
  return changes.map(c => `${whoKey(c.who)}: ${JSON.stringify(a.slice(c.aFrom, c.aTo))} -> ${JSON.stringify(b.slice(c.bFrom, c.bTo))}`);
}

describe('stepAuthor', () => {
  it('names outside writes, commits and Marker-held stretches', () => {
    const claude = { author: 'claude' } as const;
    expect(stepAuthor(pre('cp', 'a'), post('cp', 'b'))).toEqual({ author: 'outside' });
    expect(stepAuthor(git('1', 'a'), git('2', 'b', claude))).toEqual(claude);
    expect(stepAuthor(git('1', 'a'), git('2', 'b', { author: 'other', name: 'Sam' }))).toEqual({ author: 'other', name: 'Sam' });
    // A stretch touching a state Marker held is the user's (contract: commit authors only between commits).
    expect(stepAuthor(git('1', 'a'), held('now', 'b'))).toEqual({ author: 'you' });
    expect(stepAuthor(held('cp', 'a'), git('2', 'b', claude))).toEqual({ author: 'you' });
  });
});

describe('attribute', () => {
  it('gives every change to the only author when there is one step', () => {
    expect(blame([git('1', 'One two three.'), git('2', 'One 2 three. Four.', { author: 'claude' })]))
      .toEqual(['claude: "two" -> "2"', 'claude: "" -> " Four."']);
  });

  it('separates an outside write from the typing before and after it', () => {
    const s0 = 'The pilot ran in the dry seasn.\n';
    const typed = 'The pilot ran in the dry seasn. More.\n';
    const outside = 'The pilot ran in the dry season. More.\n';
    const now = 'The pilot ran for weeks in the dry season. More.\n';
    expect(blame([git('stamp', s0), pre('cp', typed), post('cp', outside), held('now', now)])).toEqual([
      'you: "" -> "for weeks "',
      'outside: "seasn" -> "season"',
      'you: "" -> " More."',
    ]);
  });

  it('uses commit authors between commits', () => {
    const chain = [
      git('1', 'The cat sat.'),
      git('2', 'The dog sat.', { author: 'claude' }),
      git('3', 'The dog sat on the mat.', { author: 'codex' }),
      held('now', 'The dog sat on the mat. Fine.'),
    ];
    expect(blame(chain)).toEqual(['claude: "cat" -> "dog"', 'codex: "" -> " on the mat"', 'you: "" -> " Fine."']);
  });

  it('splits one change made by two authors', () => {
    const chain = [git('1', 'alpha.'), git('2', 'alpha beta.', { author: 'claude' }), held('now', 'alpha beta gamma.')];
    expect(blame(chain)).toEqual(['claude: "" -> " beta"', 'you: "" -> " gamma"']);
  });

  it('credits a deletion to whoever deleted it', () => {
    const chain = [git('1', 'Keep this. Drop this. End.'), pre('cp', 'Keep this. Drop this. End.'), post('cp', 'Keep this. End.'), held('now', 'Keep this. End. Mine.')];
    expect(blame(chain)).toEqual(['outside: " Drop this." -> ""', 'you: "" -> " Mine."']);
  });

  it('shows nothing for an outside change you reverted, and keeps the rest', () => {
    const s0 = 'Alpha seasn. Beta coverd.';
    const out = 'Alpha season. Beta covered.';
    const now = 'Alpha seasn. Beta covered.';
    expect(blame([git('1', s0), pre('cp', s0), post('cp', out), held('now', now)])).toEqual(['outside: "coverd" -> "covered"']);
  });

  it('gives a change back to the outside writer when it reapplies what you undid', () => {
    const s0 = 'Alpha seasn.';
    const out = 'Alpha season.';
    const chain = [git('1', s0), pre('cp1', s0), post('cp1', out), pre('cp2', s0), post('cp2', out), held('now', out)];
    expect(blame(chain)).toEqual(['outside: "seasn" -> "season"']);
  });

  it('keeps several outside writes and your edits between them apart', () => {
    const chain = [
      git('1', 'One. Two. Three.'),
      pre('cp1', 'One. Two. Three.'),
      post('cp1', 'One! Two. Three.'),
      pre('cp2', 'One! Two, yes. Three.'),
      post('cp2', 'One! Two, yes. Three?'),
      held('now', 'One! Two, yes. Three? Four.'),
    ];
    expect(blame(chain)).toEqual([
      'outside: "." -> "!"',
      'you: "" -> ", yes"',
      'outside: "." -> "?"',
      'you: "" -> " Four."',
    ]);
  });

  it('does not invent changes for text inserted and then removed in between', () => {
    const chain = [git('1', 'Base text.'), git('2', 'Base text. Temp.', { author: 'claude' }), held('now', 'Base text!')];
    expect(blame(chain)).toEqual(['you: "." -> "!"']);
  });

  it('copes with text that moved (falls back to a known author)', () => {
    const chain = [git('1', 'First line\n\nSecond line\n'), git('2', 'Second line\n\nFirst line\n', { author: 'claude' }), held('now', 'Second line\n\nFirst line\n')];
    const result = blame(chain);
    expect(result.length).toBeGreaterThan(0);
    expect(result.every(r => r.startsWith('claude:'))).toBe(true);
  });

  it('keeps a whole new line on its own line when several authors are involved', () => {
    const s0 = '# T\n\n- a\n- b\n\nNext\n';
    const out = '# T\n\n- A\n- b\n\nNext\n';
    const now = '# T\n\n- A\n- b\n- c\n\nNext\n';
    const chain = [git('1', s0), pre('cp', s0), post('cp', out), held('now', now)];
    expect(blame(chain)).toEqual(['outside: "a" -> "A"', 'you: "" -> "- c\\n"']);
    const { changes } = attributedDiff(chain);
    expect(changes[1].block).toBe(true);
  });

  it('dates each change by the state it first appears in', () => {
    const chain: ChainState[] = [
      { ...git('1', 'One.'), time: 100 },
      { ...pre('cp', 'One.'), time: 200 },
      { ...post('cp', 'One. Two.'), time: 200 },
      { ...held('now', 'One. Two. Three.'), time: Infinity },
    ];
    const { changes } = attributedDiff(chain);
    expect(changes.map(c => [c.who.author, c.time])).toEqual([['outside', 200], ['you', Infinity]]);
  });

  it('attributes block insertions and deletions', () => {
    const chain = [
      git('1', '# T\n\n- a\n- b\n'),
      git('2', '# T\n\n- a\n- b\n- c\n', { author: 'claude' }),
      held('now', '# T\n\n- b\n- c\n'),
    ];
    expect(blame(chain)).toEqual(['you: "- a\\n" -> ""', 'claude: "" -> "- c\\n"']);
  });
});
