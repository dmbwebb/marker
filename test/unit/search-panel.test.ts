import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { SearchQuery } from '@codemirror/search';
import {
  MATCH_COUNT_LIMIT,
  caretIsBehindBar,
  countMatches,
  formatMatchCount,
} from '../../src/webview/search-panel';

function state(doc: string, anchor = 0, head = anchor): EditorState {
  return EditorState.create({ doc, selection: { anchor, head } });
}

function query(search: string, options: Partial<ConstructorParameters<typeof SearchQuery>[0]> = {}) {
  return new SearchQuery({ search, ...options });
}

describe('countMatches', () => {
  it('reports nothing for an empty query', () => {
    expect(countMatches(state('alpha alpha'), query(''))).toEqual({
      index: 0,
      total: 0,
      capped: false,
      invalid: false,
    });
  });

  it('reports nothing for a query with no matches', () => {
    const count = countMatches(state('alpha beta'), query('gamma'));
    expect(count.total).toBe(0);
    expect(count.index).toBe(0);
    expect(count.invalid).toBe(false);
  });

  it('counts every match in the document', () => {
    expect(countMatches(state('one two one two one'), query('one')).total).toBe(3);
  });

  it('points at the first match after the caret — the one Enter selects', () => {
    // Matches at 0, 8 and 16; caret sits just after the first.
    const count = countMatches(state('needle  needle  needle', 3), query('needle'));
    expect(count).toMatchObject({ index: 2, total: 3 });
  });

  it('points at the match the selection covers exactly', () => {
    const count = countMatches(state('needle  needle  needle', 8, 14), query('needle'));
    expect(count).toMatchObject({ index: 2, total: 3 });
  });

  it('wraps to the first match when the caret is past the last one', () => {
    const doc = 'needle  needle';
    const count = countMatches(state(doc, doc.length), query('needle'));
    expect(count).toMatchObject({ index: 1, total: 2 });
  });

  it('ignores a selection that merely overlaps a match', () => {
    // Selection 9..13 sits inside the second match (8..14) without covering it,
    // so the count falls through to "next match at or after the caret".
    const count = countMatches(state('needle  needle  needle', 9, 13), query('needle'));
    expect(count).toMatchObject({ index: 3, total: 3 });
  });

  it('is case-insensitive by default and case-sensitive on request', () => {
    expect(countMatches(state('Alpha alpha ALPHA'), query('alpha')).total).toBe(3);
    expect(countMatches(state('Alpha alpha ALPHA'), query('alpha', { caseSensitive: true })).total).toBe(1);
  });

  it('honours whole-word matching', () => {
    const doc = 'cat category cat';
    expect(countMatches(state(doc), query('cat')).total).toBe(3);
    expect(countMatches(state(doc), query('cat', { wholeWord: true })).total).toBe(2);
  });

  it('counts regular expression matches', () => {
    const count = countMatches(state('a1 b22 c333'), query('[a-z]\\d+', { regexp: true }));
    expect(count.total).toBe(3);
    expect(count.invalid).toBe(false);
  });

  it('flags a regular expression that does not compile', () => {
    const count = countMatches(state('anything'), query('(unclosed', { regexp: true }));
    expect(count).toEqual({ index: 0, total: 0, capped: false, invalid: true });
  });

  it('treats \\n in a plain query as a newline unless the query is literal', () => {
    expect(countMatches(state('one\ntwo'), query('one\\ntwo')).total).toBe(1);
    expect(countMatches(state('one\ntwo'), query('one\\ntwo', { literal: true })).total).toBe(0);
  });

  it('stops counting at the cap instead of walking a whole large document', () => {
    const count = countMatches(state('x '.repeat(MATCH_COUNT_LIMIT + 500)), query('x'));
    expect(count.total).toBe(MATCH_COUNT_LIMIT);
    expect(count.capped).toBe(true);
  });

  it('terminates on a pattern that can match the empty string', () => {
    // Without the cap acting as a loop guard this would spin forever.
    const count = countMatches(state('a\nb\nc'), query('.*', { regexp: true }));
    expect(count.capped || count.total > 0).toBe(true);
    expect(Number.isFinite(count.total)).toBe(true);
  });
});

describe('formatMatchCount', () => {
  const base = { index: 0, total: 0, capped: false, invalid: false };

  it('shows nothing while the field is empty', () => {
    expect(formatMatchCount(base, false)).toBe('');
  });

  it('shows a no-results message', () => {
    expect(formatMatchCount(base, true)).toBe('No results');
  });

  it('shows a bad-pattern message for an invalid regexp', () => {
    expect(formatMatchCount({ ...base, invalid: true }, true)).toBe('Bad pattern');
  });

  it('shows position and total', () => {
    expect(formatMatchCount({ ...base, index: 2, total: 7 }, true)).toBe('2/7');
  });

  it('marks a capped total as a lower bound', () => {
    expect(formatMatchCount({ ...base, index: 1, total: 999, capped: true }, true)).toBe('1/999+');
  });
});

describe('caretIsBehindBar', () => {
  // The floating bar as measured in a 1400px-wide Marker window.
  const bar = { left: 966, right: 1386, top: 10, bottom: 54 };
  const caretAt = (left: number, top: number) => ({
    left,
    right: left + 1,
    top,
    bottom: top + 29,
  });

  it('reports a caret sitting under the bar', () => {
    expect(caretIsBehindBar(caretAt(1000, 32), bar)).toBe(true);
  });

  it('ignores a caret further down the document', () => {
    expect(caretIsBehindBar(caretAt(1000, 400), bar)).toBe(false);
  });

  it('ignores a caret on the same line but left of the bar', () => {
    // The common case: caret at the start of the first line, bar off to the right.
    expect(caretIsBehindBar(caretAt(260, 32), bar)).toBe(false);
  });

  it('ignores a caret scrolled above the bar', () => {
    expect(caretIsBehindBar({ left: 1000, right: 1001, top: -40, bottom: 8 }, bar)).toBe(false);
  });

  it('treats touching edges as clear, not covered', () => {
    expect(caretIsBehindBar({ left: 1000, right: 1001, top: 54, bottom: 83 }, bar)).toBe(false);
    expect(caretIsBehindBar({ left: 1386, right: 1387, top: 32, bottom: 61 }, bar)).toBe(false);
  });

  it('catches a caret only partially overlapped by the bar', () => {
    // Line straddles the bar's bottom edge.
    expect(caretIsBehindBar({ left: 1000, right: 1001, top: 40, bottom: 69 }, bar)).toBe(true);
  });
});
