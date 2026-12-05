import { describe, expect, it } from 'vitest';
import { sanitizeUrl } from '../../src/webview/sanitize-url';

describe('sanitizeUrl', () => {
  it('passes through safe schemes and relative URLs unchanged', () => {
    for (const url of [
      'https://example.com/a b',
      'http://example.com',
      'mailto:x@y.com',
      'tel:+15551234',
      './images/cat.png',
      'images/cat.png',
      '#anchor',
      'file:///Users/x/notes/a.md',
    ]) {
      expect(sanitizeUrl(url)).toBe(url);
    }
  });

  it('blocks javascript: URLs', () => {
    expect(sanitizeUrl('javascript:alert(document.cookie)')).toBe('#');
    expect(sanitizeUrl('JaVaScRiPt:alert(1)')).toBe('#');
  });

  it('blocks data: and vbscript: URLs', () => {
    expect(sanitizeUrl('data:text/html,<script>alert(1)</script>')).toBe('#');
    expect(sanitizeUrl('vbscript:msgbox(1)')).toBe('#');
  });

  it('blocks schemes hidden behind leading/embedded control characters', () => {
    expect(sanitizeUrl('  javascript:alert(1)')).toBe('#');
    expect(sanitizeUrl('java\tscript:alert(1)')).toBe('#');
    expect(sanitizeUrl('\njavascript:alert(1)')).toBe('#');
  });
});
