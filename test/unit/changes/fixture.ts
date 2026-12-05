/**
 * The rail mockup's fieldwork document and its history, as Markdown texts.
 * Versions (oldest first): 0 first draft (You), 1 Claude's sampling and budget
 * notes, 2 a stamp (You), 3 an outside write (typo pass, plus a reply in the
 * comment block), 4 now (You: a new list item and a sentence).
 */
import type { HistoryHost, HistoryStatus, Version } from '../../../src/webview/history-host';

type Seg = string | { old: string; new: string; v: number };
interface Block {
  t: 'h1' | 'h2' | 'p' | 'li';
  v?: number;
  s: Seg[];
}

const C = (o: string, n: string, v: number): Seg => ({ old: o, new: n, v });

const DOC: Block[] = [
  { t: 'h1', s: ['Fieldwork notes: Lakeside'] },
  { t: 'p', s: ['The pilot ran for three weeks in the dry ', C('seasn', 'season', 3), '. Enumerators ', C('coverd', 'covered', 3), ' twenty-two villages, and the <!--c1-->response rate held above 91%<!--/c1--> across all of them. The tablet sync failed twice', C('; both times the backup ran overnight', ', and both times the overnight backup recovered the data', 3), '.'] },
  { t: 'h2', s: ['What worked'] },
  { t: 'li', s: ['The short module on savings goals, which ', C('respondants', 'respondents', 3), ' finished in under four minutes'] },
  { t: 'li', s: ['Paying the enumerator bonus ', C('', 'weekly rather than ', 2), 'at the endline'] },
  { t: 'li', s: ['A printed map per team, since the GPS drifted indoors'] },
  { t: 'li', v: 4, s: ['Starting interviews before nine, ahead of the midday heat'] },
  { t: 'h2', s: ['Sampling'] },
  { t: 'p', s: ['We drew households from the 2024 village registers rather than a fresh listing. The registers were out of date in the two ', C('periurban', 'peri-urban', 3), ' wards, where about one in six sampled households had moved.', C('', ' Replacement followed the pre-specified order, so the replacement rate is reportable.', 1)] },
  { t: 'h2', s: ['Survey instruments'] },
  { t: 'p', s: ['The savings module now takes four minutes on average, down from eleven in the first draft. Comprehension checks on the ', C('time preference', 'time-preference', 3), ' questions failed for 14% of respondents, mostly older women answering in the local language; the translation of “half as much, but now” was the problem.', C('', ' Sam has a revised wording to test next week.', 2)] },
  { t: 'h2', s: ['Open questions'] },
  { t: 'p', s: ['Whether the <!--c2-->attrition in Ward 4<!--/c2--> is seasonal or a sampling artefact is still open. How much of the effect is driven by the reminder SMS is the other question. Whether we can shorten the consent script without ', C('loosing', 'losing', 3), ' comprehension is the third; the [pre-analysis plan](pre-analysis-plan.md) commits us to testing it.'] },
  { t: 'h2', s: ['Next steps'] },
  { t: 'p', s: ['Rerun the <!--c3-->balance tables<!--/c3--> on the 18 sampled villages before ', C('Fridays', 'Friday’s', 3), ' call, then send the cleaned file to the field team with a short note on the two sync failures.', C('', ' Ask Sam whether Ward 4 can be revisited in January.', 4)] },
  { t: 'h2', v: 1, s: ['Budget'] },
  { t: 'p', v: 1, s: ['Field costs came to ', C('to ', '', 3), '3.1 million pesos against a budget of 3.4 million. Most of the saving was fuel: two teams shared a vehicle in the second week.'] },
];

function commentBlock(k: number): string {
  return [
    '<!-- Comments (Marker)',
    'c1 on "response rate held above 91%"',
    '  Duncan 2026-10-31 12:02: Is this weighted by village size?',
    ...(k >= 3 ? ['  Claude 2026-10-31 12:06: Unweighted. Weighted by household count it is 89.4%.'] : []),
    'c2 on "attrition in Ward 4"',
    '  Duncan 2026-10-31 11:40: Check with Sam whether the Ward 4 drop-outs moved or refused.',
    'c3 on "balance tables" (resolved)',
    '  Duncan 2026-10-30 17:20: Use the 18 sampled villages, not all 22.',
    '-->',
  ].join('\n');
}

/** The document as it was at version k (0..4). */
export function textAt(k: number): string {
  const parts: string[] = [];
  let prevLi = false;
  for (const b of DOC) {
    if ((b.v ?? 0) > k) continue;
    const body = b.s.map(s => (typeof s === 'string' ? s : s.v <= k ? s.new : s.old)).join('');
    const line = b.t === 'h1' ? `# ${body}` : b.t === 'h2' ? `## ${body}` : b.t === 'li' ? `- ${body}` : body;
    if (parts.length) parts.push(b.t === 'li' && prevLi ? '\n' : '\n\n');
    parts.push(line);
    prevLi = b.t === 'li';
  }
  return `${parts.join('')}\n\n${commentBlock(k)}\n`;
}

const H = 3_600_000;
export const NOW = Date.UTC(2026, 9, 31, 12, 30);

/** host.list() for the fixture, newest first. */
export const VERSIONS: Version[] = [
  { id: 'cp:k1', kind: 'checkpoint', title: 'Outside edit', author: 'outside', time: NOW - 0.42 * H, preId: 'cp:k1:pre' },
  { id: 'git:a41c2e9aaaa', kind: 'stamp', title: 'Marker stamp: fieldwork_notes.md', author: 'you', time: NOW - 0.53 * H, sha: 'a41c2e9' },
  { id: 'git:9be03f1bbbb', kind: 'commit', title: 'Add sampling and budget notes', author: 'claude', time: NOW - 19.3 * H, sha: '9be03f1' },
  { id: 'git:3d7a110cccc', kind: 'commit', title: 'Fieldwork notes: first draft', author: 'you', time: NOW - 41.8 * H, sha: '3d7a110' },
];

export const TEXTS: Record<string, string> = {
  'git:3d7a110cccc': textAt(0),
  'git:9be03f1bbbb': textAt(1),
  'git:a41c2e9aaaa': textAt(2),
  'cp:k1:pre': textAt(2),
  'cp:k1': textAt(3),
};

export interface FakeHost extends HistoryHost {
  versions: Version[];
  texts: Record<string, string>;
  statusValue: HistoryStatus;
  stampResult: { ok: true; sha: string } | { ok: false; error: string };
  stamps: number;
  textCalls: string[];
  fire(): void;
}

/** A HistoryHost over the fixture (or given versions and texts). */
export function fakeHost(versions = VERSIONS, texts = TEXTS): FakeHost {
  const listeners = new Set<() => void>();
  const host: FakeHost = {
    versions: [...versions],
    texts: { ...texts },
    statusValue: { git: 'tracked', branch: 'main' },
    stampResult: { ok: true, sha: 'f00dfeedcafe0000111122223333444455556666' },
    stamps: 0,
    textCalls: [],
    status: async () => host.statusValue,
    list: async () => host.versions,
    text: async (id) => {
      host.textCalls.push(id);
      return host.texts[id] ?? null;
    },
    stamp: async () => {
      host.stamps++;
      return host.stampResult;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fire() {
      for (const l of [...listeners]) l();
    },
  };
  return host;
}
