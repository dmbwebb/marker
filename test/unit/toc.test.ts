import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { extractHeadings } from '../../src/webview/toc';

function headings(doc: string) {
  const state = EditorState.create({ doc, extensions: [markdown()] });
  return extractHeadings(state).map((h) => ({ level: h.level, text: h.text }));
}

describe('toc extractHeadings', () => {
  it('extracts plain H1/H2 text', () => {
    expect(headings('# Title\n\n## Section')).toEqual([
      { level: 1, text: 'Title' },
      { level: 2, text: 'Section' },
    ]);
  });

  it('strips the marker for indented headings (not just column 0)', () => {
    // Up to 3 leading spaces is still an ATX heading in CommonMark.
    expect(headings('   # Indented heading')).toEqual([
      { level: 1, text: 'Indented heading' },
    ]);
  });

  it('strips a trailing closing-hash sequence', () => {
    expect(headings('# Title #')).toEqual([{ level: 1, text: 'Title' }]);
    expect(headings('## Section ##')).toEqual([{ level: 2, text: 'Section' }]);
  });

  it('ignores deeper heading levels (only H1/H2 in the rail)', () => {
    expect(headings('# A\n\n### Deep')).toEqual([{ level: 1, text: 'A' }]);
  });

  it('shows formatted headings as rendered, without Markdown syntax', () => {
    const state = EditorState.create({
      doc: '# **Bold** and *em* title\n\n## `code`, [a link](http://x "t") and ~~gone~~\n\n## Price \\# 5 at https://x.com',
      extensions: [markdown({ extensions: [GFM] })],
    });
    expect(extractHeadings(state).map(h => h.text)).toEqual([
      'Bold and em title',
      'code, a link and gone',
      'Price # 5 at https://x.com',
    ]);
  });

  it('leaves out blockquote and list markers before a nested heading', () => {
    expect(headings('> ## Quoted\n\n- # Listed')).toEqual([
      { level: 2, text: 'Quoted' },
      { level: 1, text: 'Listed' },
    ]);
  });
});
