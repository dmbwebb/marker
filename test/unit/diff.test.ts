import { describe, it, expect } from 'vitest';
import { computeMinimalChange } from '../../src/webview/diff';

describe('computeMinimalChange', () => {
  it('returns null for identical content', () => {
    expect(computeMinimalChange('hello', 'hello')).toBeNull();
  });

  it('detects a change in the middle', () => {
    const result = computeMinimalChange(
      'line1\nold text\nline3',
      'line1\nnew text\nline3'
    );
    // Common suffix includes " text\nline3", so only "old" → "new"
    expect(result).toEqual({
      from: 6,
      to: 9,
      insert: 'new',
    });
  });

  it('detects a change at the start', () => {
    const result = computeMinimalChange(
      'AAA\nrest',
      'BBB\nrest'
    );
    expect(result).toEqual({ from: 0, to: 3, insert: 'BBB' });
  });

  it('detects a change at the end', () => {
    const result = computeMinimalChange(
      'start\nAAA',
      'start\nBBB'
    );
    expect(result).toEqual({ from: 6, to: 9, insert: 'BBB' });
  });

  it('handles insertion (new content longer)', () => {
    const result = computeMinimalChange(
      'line1\nline2',
      'line1\ninserted\nline2'
    );
    expect(result).toEqual({ from: 6, to: 6, insert: 'inserted\n' });
  });

  it('handles deletion (new content shorter)', () => {
    const result = computeMinimalChange(
      'line1\ndeleted\nline2',
      'line1\nline2'
    );
    expect(result).toEqual({ from: 6, to: 14, insert: '' });
  });

  it('handles completely different content', () => {
    const result = computeMinimalChange('abc', 'xyz');
    expect(result).toEqual({ from: 0, to: 3, insert: 'xyz' });
  });

  it('handles empty old content', () => {
    const result = computeMinimalChange('', 'new');
    expect(result).toEqual({ from: 0, to: 0, insert: 'new' });
  });

  it('handles empty new content', () => {
    const result = computeMinimalChange('old', '');
    expect(result).toEqual({ from: 0, to: 3, insert: '' });
  });

  it('produces correct result when applied to old content', () => {
    const old = '# Heading\n\nSome **bold** text\n\n- item 1\n- item 2\n';
    const updated = '# Heading\n\nSome **bold** and *italic* text\n\n- item 1\n- item 2\n';
    const change = computeMinimalChange(old, updated);
    expect(change).not.toBeNull();
    // Apply the change manually
    const result = old.slice(0, change!.from) + change!.insert + old.slice(change!.to);
    expect(result).toBe(updated);
  });
});
