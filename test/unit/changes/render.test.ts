import { describe, expect, it } from 'vitest';
import { blockHTML, deletedInlineHTML, inlineHTML } from '../../../src/webview/changes/lite';
import { alignment } from '../../../src/webview/changes/panes';
import { diffTexts } from '../../../src/webview/changes/diff';
import { faceHTML, shortWhen, whenLabel, whoName } from '../../../src/webview/changes/faces';
import { versionLabel, versionTitle } from '../../../src/webview/changes/history';

describe('removed text, rendered', () => {
  it('draws headings with Marker’s classes, list items with bullets, quotes and code', () => {
    const html = blockHTML('\n## Budget\n\n- one\n  - two\n> said\n```\ncode\n```\n');
    expect(html).toContain('class="cm-md-h2 cm-md-chg-lite-line">Budget</div>');
    expect(html).toContain('cm-md-chg-lite-bullet">•</span><span>one</span>');
    expect(html).toContain('--depth:1');
    expect(html).toContain('cm-md-chg-lite-quote">said');
    expect(html).toContain('cm-md-chg-lite-code">code');
  });

  it('renders inline marks and drops comment markers, escaping everything else', () => {
    expect(inlineHTML('a **b** *c* `d<e>` [f](g) ==h== <!--c1-->i<!--/c1-->')).toBe(
      'a <strong>b</strong> <em>c</em> <code class="cm-md-chg-code">d&lt;e&gt;</code> <span class="cm-md-chg-link">f</span> <mark>h</mark> i',
    );
    expect(deletedInlineHTML('x\ny <b>')).toBe('x<span class="cm-md-chg-pilcrow">¶</span>y &lt;b&gt;');
  });
});

describe('side by side alignment', () => {
  it('anchors after each changed stretch and hatches the side that has nothing', () => {
    const a = 'Intro\n\n- one\n- two\n\nEnd\n';
    const b = 'Intro\n\n- one\n- two\n- three\n\nEnd\n';
    const changes = diffTexts(a, b).changes.map((c, index) => ({ ...c, index }));
    const al = alignment(a, b, changes);
    const anchor = al.anchors.find(x => x.hatchA);
    expect(anchor).toBeDefined();
    expect(a.slice(anchor!.a)).toBe('\nEnd\n');
    expect(b.slice(anchor!.b)).toBe('\nEnd\n');
    expect(al.rows).toHaveLength(1);
    expect(al.rows[0].indices).toEqual([0]);
  });

  it('keeps changes on one line in one row', () => {
    const a = 'The cat sat on the mat.\n\nNext\n';
    const b = 'The dog sat on the rug.\n\nNext\n';
    const changes = diffTexts(a, b).changes.map((c, index) => ({ ...c, index }));
    const al = alignment(a, b, changes);
    expect(al.rows).toHaveLength(1);
    expect(al.rows[0].indices).toEqual(changes.map(c => c.index));
  });
});

describe('names, faces and times', () => {
  it('names authors in plain words', () => {
    expect(whoName({ author: 'you' })).toBe('You');
    expect(whoName({ author: 'outside' })).toBe('Outside edit');
    expect(whoName({ author: 'other', name: 'Sam Rivers' })).toBe('Sam Rivers');
    expect(faceHTML({ author: 'other', name: 'Sam Rivers' })).toContain('>SR</span>');
    expect(faceHTML({ author: 'you' })).toContain('>D</span>');
  });

  it('labels times relative to today', () => {
    const now = new Date(2026, 9, 31, 15, 0).getTime();
    expect(whenLabel(new Date(2026, 9, 31, 12, 5).getTime(), now)).toBe('Today, 12:05');
    expect(whenLabel(new Date(2026, 9, 30, 17, 12).getTime(), now)).toBe('Yesterday, 17:12');
    expect(whenLabel(new Date(2026, 9, 29, 18, 40).getTime(), now)).toBe('29 Oct, 18:40');
    expect(whenLabel(new Date(2025, 2, 3, 9, 0).getTime(), now)).toBe('3 Mar 2025');
    expect(shortWhen(new Date(2026, 9, 31, 12, 5).getTime(), now)).toBe('12:05');
  });

  it('calls stamps Stamp, with the time where it tells them apart', () => {
    const now = new Date(2026, 9, 31, 15, 0).getTime();
    const stamp = { id: 'git:x', kind: 'stamp' as const, title: 'Marker stamp: notes.md', author: 'you' as const, time: new Date(2026, 9, 31, 11, 58).getTime() };
    expect(versionTitle(stamp)).toBe('Stamp');
    expect(versionLabel(stamp, now)).toBe('Stamp, 11:58');
    expect(versionLabel({ ...stamp, kind: 'commit', title: 'Add budget' }, now)).toBe('Add budget');
  });
});
