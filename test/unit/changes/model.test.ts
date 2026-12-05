import { describe, expect, it } from 'vitest';
import {
  chainSpecs, compareChain, countByWho, defaultFrom, filterChanges, loadChain, readText, shownChanges,
  NOW_ID, SESSION_OPEN_ID, TEXT_CACHE_SIZE, type SessionLog,
} from '../../../src/webview/changes/model';
import type { Version } from '../../../src/webview/history-host';
import { fakeHost, NOW, textAt, VERSIONS } from './fixture';

const STAMP = 'git:a41c2e9aaaa';
const FIRST = 'git:3d7a110cccc';

async function compare(fromId: string, toId = NOW_ID, nowText = textAt(4), session: SessionLog | null = null, versions = VERSIONS, host = fakeHost()) {
  const specs = chainSpecs(versions, fromId, toId, session, nowText);
  expect(specs).not.toBeNull();
  const chain = await loadChain(specs!, host, new Map());
  expect(chain).not.toBeNull();
  return { comparison: compareChain(chain!), chain: chain!, specs: specs! };
}

const summary = (counts: ReturnType<typeof countByWho>) => Object.fromEntries(counts.map(c => [c.key, c.count]));

describe('chainSpecs', () => {
  it('runs from the stamp through the outside write to now', () => {
    const specs = chainSpecs(VERSIONS, STAMP, NOW_ID, null, 'x')!;
    expect(specs.map(s => `${s.id}${s.outside ? ' (outside)' : ''}`)).toEqual([STAMP, 'cp:k1:pre', 'cp:k1 (outside)', NOW_ID]);
  });

  it('keeps only the last of several commits by one author', () => {
    const versions: Version[] = [
      { id: 'git:3', kind: 'commit', title: 'c', author: 'claude', time: 3 },
      { id: 'git:2', kind: 'commit', title: 'b', author: 'claude', time: 2 },
      { id: 'git:1', kind: 'commit', title: 'a', author: 'you', time: 1 },
    ];
    expect(chainSpecs(versions, 'git:1', NOW_ID, null, 'x')!.map(s => s.id)).toEqual(['git:1', 'git:3', NOW_ID]);
  });

  it('starts after an outside write when comparing from it, and swaps reversed ends', () => {
    expect(chainSpecs(VERSIONS, 'cp:k1', NOW_ID, null, 'x')!.map(s => s.id)).toEqual(['cp:k1', NOW_ID]);
    expect(chainSpecs(VERSIONS, 'cp:k1', FIRST, null, 'x')!.map(s => s.id)[0]).toBe(FIRST);
  });

  it('is null for an unknown end', () => {
    expect(chainSpecs(VERSIONS, 'git:nope', NOW_ID, null, 'x')).toBeNull();
  });
});

describe('compareChain on the fieldwork history', () => {
  it('since the stamp: the typo pass is an outside edit, the rest is yours, the comment reply is hidden', async () => {
    const { comparison } = await compare(STAMP);
    const rendered = shownChanges(comparison, false);
    // As in the mockup: All 11, Outside edit 9, You 2.
    expect(summary(countByWho(rendered))).toEqual({ outside: 9, you: 2 });
    expect(comparison.changes.filter(c => c.hidden)).toHaveLength(1);
    expect(summary(countByWho(shownChanges(comparison, true)))).toEqual({ outside: 10, you: 2 });
    const hidden = comparison.changes.find(c => c.hidden)!;
    expect(comparison.b.slice(hidden.bFrom, hidden.bTo)).toContain('Claude 2026-10-31 12:06');
  });

  it('since the first draft: Claude, the outside edit and you, as in the mockup', async () => {
    const { comparison } = await compare(FIRST);
    expect(summary(countByWho(shownChanges(comparison, false)))).toEqual({ outside: 8, claude: 3, you: 4 });
    const claude = filterChanges(shownChanges(comparison, false), 'claude').map(c => comparison.b.slice(c.bFrom, c.bTo));
    expect(claude[0]).toBe(' Replacement followed the pre-specified order, so the replacement rate is reportable.');
    expect(claude[1]).toBe('## Budget\n\n');
    expect(claude[2]).toMatch(/^Field costs came to 3\.1/);
  });

  it('a comment made, or deleted, on a short word is hidden in rendered layouts', () => {
    const block = (id: string) => `\n\n<!-- Comments (Marker)\n${id} on "mat"\n  Duncan 2026-10-31 12:02: Which mat?\n-->\n`;
    const plain = 'The cat sat on the mat.\n';
    const commented = 'The cat sat on the <!--c1-->mat<!--/c1-->.' + block('c1');
    for (const [a, b] of [[plain, commented], [commented, plain]]) {
      const cmp = compareChain([{ id: 'g', text: a, kind: 'git', who: { author: 'claude' } }, { id: 'now', text: b, kind: 'held' }]);
      expect(cmp.changes.length).toBeGreaterThan(0);
      expect(shownChanges(cmp, false)).toEqual([]);
      expect(shownChanges(cmp, true).length).toBe(cmp.changes.length);
    }
  });

  it('an empty comment anchor (its words reverted or deleted) is hidden, not a change nobody can see', () => {
    const block = '\n\n<!-- Comments (Marker)\nc1 on "big"\n  Duncan 2026-10-31 12:02: Really?\n-->\n';
    const a = 'The cat sat on the mat.\n';
    for (const b of ['The <!--c1--><!--/c1-->cat sat on the mat.' + block, 'The cat sat on the mat.<!--c1--><!--/c1-->' + block]) {
      const cmp = compareChain([{ id: 'g', text: a, kind: 'git', who: { author: 'claude' } }, { id: 'now', text: b, kind: 'held' }]);
      expect(cmp.changes.length).toBeGreaterThan(0);
      expect(shownChanges(cmp, false)).toEqual([]);
    }
  });

  it('between two older versions', async () => {
    const { comparison } = await compare(FIRST, STAMP);
    expect(summary(countByWho(comparison.changes))).toEqual({ claude: 3, you: 2 });
  });

  it('orders the filter chips: outside, agents, others, you', async () => {
    const { comparison } = await compare(FIRST);
    expect(countByWho(comparison.changes).map(c => c.key)).toEqual(['outside', 'claude', 'you']);
  });
});

describe('this editor\'s own record', () => {
  const pre = textAt(2);
  const post = textAt(3);

  it('drops its record of an outside write the host kept too', async () => {
    const session: SessionLog = { openText: pre, openTime: NOW - 3_000_000, writes: [{ time: NOW - 1_400_000, pre, post }] };
    const { chain, comparison } = await compare(STAMP, NOW_ID, textAt(4), session);
    expect(chain.filter(s => s.session)).toHaveLength(0);
    expect(summary(countByWho(shownChanges(comparison, false)))).toEqual({ outside: 9, you: 2 });
  });

  it('keeps its record when the host has not listed the write yet', async () => {
    const versions = VERSIONS.filter(v => v.id !== 'cp:k1');
    const session: SessionLog = { openText: pre, openTime: NOW - 3_000_000, writes: [{ time: NOW - 1_400_000, pre, post }] };
    const { chain, comparison } = await compare(STAMP, NOW_ID, textAt(4), session, versions);
    expect(chain.some(s => s.session && s.outside)).toBe(true);
    expect(summary(countByWho(shownChanges(comparison, false)))).toEqual({ outside: 9, you: 2 });
  });

  it('lines up with the checkpoint the host records on opening (post = the text it opened with)', async () => {
    // Contract v1.2: edits made while Marker was closed arrive as an outside
    // write timed at the file's mtime; the editor then opens with its post text.
    const openCp: Version = { id: 'cp:open', kind: 'checkpoint', title: 'Outside edit', author: 'outside', time: NOW - 1_500_000, preId: 'cp:open:pre' };
    const versions = [openCp, ...VERSIONS.filter(v => v.id !== 'cp:k1')];
    const host = fakeHost(versions, { ...fakeHost().texts, 'cp:open:pre': pre, 'cp:open': post });
    const session: SessionLog = { openText: post, openTime: NOW - 1_000_000, writes: [] };
    const { chain, comparison } = await compare(STAMP, NOW_ID, textAt(4), session, versions, host);
    expect(chain.map(s => s.id)).toEqual([STAMP, 'cp:open:pre', 'cp:open', SESSION_OPEN_ID, NOW_ID]);
    expect(summary(countByWho(shownChanges(comparison, false)))).toEqual({ outside: 9, you: 2 });
  });

  it('compares from the text it opened with when there is no history', async () => {
    const session: SessionLog = { openText: 'Hello there.', openTime: NOW, writes: [] };
    expect(defaultFrom([])).toBe(SESSION_OPEN_ID);
    const { comparison } = await compare(SESSION_OPEN_ID, NOW_ID, 'Hello there, friend.', session, []);
    expect(comparison.changes.map(c => [c.who.author, comparison.b.slice(c.bFrom, c.bTo)])).toEqual([['you', ', friend']]);
  });
});

describe('loadChain', () => {
  it('reads each text once per cache and skips a missing middle state', async () => {
    const host = fakeHost();
    delete host.texts['git:9be03f1bbbb'];
    const cache = new Map<string, Promise<string | null>>();
    const specs = chainSpecs(VERSIONS, FIRST, NOW_ID, null, textAt(4))!;
    const chain = await loadChain(specs, host, cache);
    expect(chain!.map(s => s.id)).not.toContain('git:9be03f1bbbb');
    await loadChain(specs, host, cache);
    expect(host.textCalls.filter(id => id === FIRST)).toHaveLength(1);
  });

  it('keeps at most a dozen texts, the most recently used', async () => {
    const host = fakeHost();
    for (let i = 0; i <= 20; i++) host.texts[`git:v${i}`] = `text ${i}`;
    const cache = new Map<string, Promise<string | null>>();
    for (let i = 0; i < 20; i++) await readText(`git:v${i}`, host, cache);
    await readText('git:v8', host, cache);
    await readText('git:v20', host, cache);
    expect(cache.size).toBe(TEXT_CACHE_SIZE);
    expect(cache.has('git:v8')).toBe(true);
    expect(cache.has('git:v9')).toBe(false);
    expect(cache.has('git:v19')).toBe(true);
  });

  it('is null when an end cannot be read', async () => {
    const host = fakeHost();
    delete host.texts[FIRST];
    expect(await loadChain(chainSpecs(VERSIONS, FIRST, NOW_ID, null, 'x')!, host, new Map())).toBeNull();
  });

  it('normalises Windows line breaks from git', async () => {
    const host = fakeHost();
    host.texts[STAMP] = textAt(2).replace(/\n/g, '\r\n');
    const chain = await loadChain(chainSpecs(VERSIONS, STAMP, NOW_ID, null, textAt(4))!, host, new Map());
    expect(chain![0].text).toBe(textAt(2));
  });
});

describe('defaultFrom', () => {
  it('prefers the newest commit or stamp, then the newest Opened checkpoint', () => {
    expect(defaultFrom(VERSIONS)).toBe(STAMP);
    const noGit: Version[] = [
      { id: 'cp:2', kind: 'checkpoint', title: 'Outside edit', author: 'outside', time: 3, preId: 'cp:2:pre' },
      { id: 'cp:1', kind: 'checkpoint', title: 'Opened', author: 'you', time: 2 },
      { id: 'cp:0', kind: 'checkpoint', title: 'Opened', author: 'you', time: 1 },
    ];
    expect(defaultFrom(noGit)).toBe('cp:1');
    expect(defaultFrom([noGit[0]])).toBe('cp:2');
  });
});
