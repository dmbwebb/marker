/**
 * Real-WebKit harness for the changes view: Marker's editor (as Marker.app
 * configures it) with changes(host) over a fake history host and the fake
 * rail. changes_webkit.py drives it through window.harness.
 */
import { createEditor, type EditorHandle } from '../../../src/webview/core';
import { changes, changesController, type ChangesController } from '../../../src/webview/changes/index';
import type { Version } from '../../../src/webview/history-host';
import { fakeHost, textAt, VERSIONS, TEXTS, NOW, type FakeHost } from '../../unit/changes/fixture';
import { fakeRail } from './fake-rail';

let editor: EditorHandle | null = null;

/** A long version of the fieldwork notes: 40 sections, typos fixed in some. */
function longTexts(): { versions: Version[]; texts: Record<string, string>; now: string } {
  const section = (i: number, fixed: boolean, extra: boolean): string => [
    `## Site ${i + 1}: village ${['Hillside', 'Riverside', 'Old Town', 'Market Street'][i % 4]}`,
    '',
    `The team spent ${2 + (i % 3)} days here. ${fixed ? 'Respondents' : 'Respondants'} were reached at home in the ${fixed ? 'morning' : 'mornng'}, and the tablet synced each evening.${extra ? ' The chief asked for a summary in the local language.' : ''}`,
    '',
    `- Households sampled: ${18 + i}`,
    `- Refusals: ${i % 4}`,
  ].join('\n');
  const doc = (fixed: (i: number) => boolean, extra: (i: number) => boolean): string =>
    `# Fieldwork notes: all sites\n\n${Array.from({ length: 40 }, (_, i) => section(i, fixed(i), extra(i))).join('\n\n')}\n`;
  const stamp = doc(() => false, () => false);
  const outside = doc(i => i % 5 === 0, () => false);
  const now = doc(i => i % 5 === 0, i => i % 9 === 4);
  return {
    versions: [
      { id: 'cp:L1', kind: 'checkpoint', title: 'Outside edit', author: 'outside', time: NOW - 1_500_000, preId: 'cp:L1:pre' },
      { id: 'git:longstamp', kind: 'stamp', title: 'Marker stamp: all_sites.md', author: 'you', time: NOW - 1_900_000, sha: 'b7e1c04' },
    ],
    texts: { 'git:longstamp': stamp, 'cp:L1:pre': stamp, 'cp:L1': outside },
    now,
  };
}

function load(kind: 'fieldwork' | 'long' | 'nogit' = 'fieldwork', realRail = false): void {
  const parent = document.getElementById('editor')!;
  editor?.destroy();
  parent.innerHTML = '';
  let host: FakeHost;
  let content = textAt(4);
  if (kind === 'long') {
    const long = longTexts();
    host = fakeHost(long.versions, long.texts);
    content = long.now;
  } else if (kind === 'nogit') {
    const versions: Version[] = [
      VERSIONS[0],
      { id: 'cp:opened', kind: 'checkpoint', title: 'Opened', author: 'you', time: NOW - 2_400_000 },
    ];
    host = fakeHost(versions, { ...TEXTS, 'cp:opened': textAt(2) });
    host.statusValue = { git: 'none', reason: 'not in a git repository' };
  } else {
    host = fakeHost();
  }
  editor = createEditor({
    parent,
    content,
    baseUri: '',
    changeMarks: true,
    comments: { author: 'Duncan' },
    rail: realRail ? {} : false,
    // In rail mode the outline lives in the rail; the stand-in rail has none.
    contents: false,
    onEdit: () => {},
    onOpenLink: () => {},
    extensions: [changes(host), realRail ? [] : fakeRail],
  });
  (window as unknown as { harness: Harness }).harness.host = host;
}

interface Harness {
  load: typeof load;
  host: FakeHost | null;
  ctrl(): ChangesController | null;
  doc(): string;
  external(text: string): void;
  textAt: typeof textAt;
}

(window as unknown as { harness: Harness }).harness = {
  load,
  host: null,
  ctrl: () => (editor ? changesController(editor.view) : null),
  doc: () => editor?.view.state.doc.toString() ?? '',
  external: (text: string) => { editor?.updateContent(text, undefined, { mark: true }); },
  textAt,
};
