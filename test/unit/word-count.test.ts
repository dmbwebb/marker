import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { Highlight } from '../../src/webview/highlight-extension';
import {
  countCharacters,
  countWords,
  hiddenText,
  isWordCountShortcut,
  readingMinutes,
  textStats,
  visibleText,
} from '../../src/webview/word-count';

function state(doc: string) {
  return EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, Highlight] })] });
}

function seen(doc: string) {
  const s = state(doc);
  return visibleText(s, hiddenText(s), 0, s.doc.length);
}

function words(doc: string) {
  return countWords(seen(doc));
}

function selected(doc: string, ranges: { from: number; to: number }[]) {
  const s = state(doc);
  return textStats(s, hiddenText(s), ranges);
}

describe('word count: what a reader sees', () => {
  it('counts plain prose, hyphenated words and numbers once each', () => {
    expect(words('A well-known result: 2,431 people (n = 40).')).toBe(7);
    expect(words('')).toBe(0);
    expect(words('   \n\n  ')).toBe(0);
  });

  it('ignores punctuation-only tokens such as spaced dashes', () => {
    expect(words('before — after & so on ...')).toBe(4);
  });

  it('drops inline syntax without splitting the word it sits in', () => {
    expect(words('un**believ**able and *one* ~~two~~ ==three== `four`')).toBe(6);
    expect(seen('un**believ**able')).toBe('unbelievable');
  });

  it('drops heading, list, quote and task markers', () => {
    expect(words('# Title here\n\n- one\n- [ ] two\n1. three\n\n> four')).toBe(6);
  });

  it('counts table cells even without spaces around the pipes', () => {
    expect(words('| a | b |\n|---|---|\n|c|d|')).toBe(4);
  });

  it('counts link text but not its destination, title or reference label', () => {
    expect(words('See [the paper](https://x.org/a-b "A title") and [that one][ref] now.')).toBe(7);
    expect(seen('[the paper](https://x.org "A title")').trim()).toBe('the paper');
  });

  it('leaves out images and link reference definitions', () => {
    expect(words('Before ![alt words here](img.png) after\n\n[ref]: https://x.org "Title"')).toBe(2);
  });

  it('counts a bare URL or autolink as one word, since it shows', () => {
    expect(words('Visit https://example.com/path or <https://auto.link> today')).toBe(5);
  });

  it('leaves out YAML front matter', () => {
    expect(words('---\ntitle: Many words in here\ntags: [a, b]\n---\n\nTwo words')).toBe(2);
  });

  it('leaves out fenced and indented code blocks but keeps inline code', () => {
    const doc = 'Run `npm test` now.\n\n```js\nconst lots = of(words);\n```\n\n    indented code here\n\nEnd.';
    expect(words(doc)).toBe(5);
  });

  it('leaves out HTML comments and tags but keeps the text between them', () => {
    expect(words('One <!-- hidden note --> two <span class="x">three</span>')).toBe(3);
    expect(words('<div class="box">block html</div>\n\n<!--\nblock comment\n-->')).toBe(2);
  });

  it('treats entities as the characters they render', () => {
    expect(words('Tom&nbsp;Jerry and AT&amp;T')).toBe(4);
  });

  it('leaves out Marker review comments but keeps the commented text', () => {
    const doc =
      'The <!--c1-->response rate held<!--/c1--> up.\n\n' +
      '<!-- Comments (Marker)\nc1 on "response rate held"\n' +
      '  Duncan 2026-10-31 14:02: Is this weighted?\n\n' +
      '  Claude 2026-10-31 14:05: Unweighted.\n    A second paragraph.\n-->\n';
    expect(words(doc)).toBe(5);
  });

  it('leaves out footnotes: references, labels and the notes themselves', () => {
    expect(words('A claim.[^1]\n\n[^1]: The footnote text.')).toBe(2);
    expect(words('A claim.[^long]\n\n[^long]: First paragraph.\n\n    Second paragraph.\n\nAfter.')).toBe(3);
  });

  it('counts each equation as one word, attached as written', () => {
    expect(words('Let $x^2 + y^2$ hold on the $x$-axis.')).toBe(6);
    expect(words('Before\n\n$$\n\\int_0^1 f(x)\\,dx = 1\n$$\n\nafter')).toBe(3);
    expect(words('Code `$not math$` stays.')).toBe(4);
  });
});

describe('word count: selections', () => {
  const doc = 'Alpha **beta** gamma.\n\nDelta [epsilon](https://x.org) zeta.';

  it('counts only the selected text, partial words included', () => {
    expect(selected(doc, [{ from: 0, to: 14 }]).words).toBe(2);
    expect(selected(doc, [{ from: 2, to: 4 }]).words).toBe(1);
  });

  it('adds up several selections', () => {
    const second = doc.indexOf('Delta');
    expect(selected(doc, [{ from: 0, to: 5 }, { from: second, to: second + 5 }]).words).toBe(2);
  });

  it('never counts a hidden destination inside the selection', () => {
    const from = doc.indexOf('[epsilon]');
    expect(selected(doc, [{ from, to: doc.length }]).words).toBe(2);
  });

  it('counts characters as written prose, single-spaced', () => {
    expect(selected('**Hi** there\n\nyou', [{ from: 0, to: 17 }]).characters).toBe('Hi there you'.length);
  });

  it('does not count horizontal rules or hard line break backslashes as characters', () => {
    const rule = 'one\n\n---\n\ntwo\n\n* * *\n\nthree';
    expect(selected(rule, [{ from: 0, to: rule.length }]).characters).toBe('one two three'.length);
    const hardBreak = 'one\\\ntwo';
    expect(selected(hardBreak, [{ from: 0, to: hardBreak.length }]).characters).toBe('one two'.length);
  });
});

describe('word count helpers', () => {
  it('counts an emoji as one character', () => {
    expect(countCharacters('ok 👍')).toBe(4);
  });

  it('rounds reading time to whole minutes, at least one', () => {
    expect(readingMinutes(10)).toBe(1);
    expect(readingMinutes(238 * 11)).toBe(11);
  });

  it('matches Option+Shift+W by key, since macOS Option types a character', () => {
    const key = (init: KeyboardEventInit & { keyCode?: number }) => init as unknown as KeyboardEvent;
    expect(isWordCountShortcut(key({ key: '„', code: 'KeyW', keyCode: 87, altKey: true, shiftKey: true }))).toBe(true);
    expect(isWordCountShortcut(key({ key: '„', code: 'KeyW', altKey: true, shiftKey: true }))).toBe(true);
    expect(isWordCountShortcut(key({ key: 'W', code: 'KeyW', keyCode: 87, shiftKey: true }))).toBe(false);
    expect(isWordCountShortcut(key({ key: 'w', code: 'KeyW', keyCode: 87, altKey: true, shiftKey: true, metaKey: true }))).toBe(false);
    // AZERTY: the physical KeyW position types Z.
    expect(isWordCountShortcut(key({ key: 'Z', code: 'KeyW', keyCode: 90, altKey: true, shiftKey: true }))).toBe(false);
  });
});
