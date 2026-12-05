import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { paragraphRange } from '../../src/webview/selection-layer';

function at(doc: string, probe: string): { text: string; state: EditorState; pos: number } {
  const state = EditorState.create({ doc, extensions: [markdown()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const pos = doc.indexOf(probe) + 1;
  const { from, to } = paragraphRange(state, pos);
  return { text: doc.slice(from, to), state, pos };
}

describe('paragraphRange (triple click)', () => {
  it('selects a paragraph without its line break', () => {
    expect(at('Intro.\n\nOne long paragraph here.\n\n## Next', 'long').text).toBe('One long paragraph here.');
  });

  it('selects every line of a paragraph with soft breaks', () => {
    expect(at('First line\nsecond line\n\nAfter', 'second').text).toBe('First line\nsecond line');
  });

  it('selects heading text without the # marks', () => {
    expect(at('Text\n\n## 12. Survey school climate ##\n', 'school').text).toBe('12. Survey school climate');
  });

  it('selects a list item text without its marker', () => {
    expect(at('- first item\n- second item\n', 'second').text).toBe('second item');
  });

  it('works when the click lands at the end of the paragraph', () => {
    const doc = 'Alpha beta.\n\nGamma';
    const state = EditorState.create({ doc, extensions: [markdown()] });
    ensureSyntaxTree(state, state.doc.length, 5000);
    const { from, to } = paragraphRange(state, doc.indexOf('.') + 1);
    expect(doc.slice(from, to)).toBe('Alpha beta.');
  });

  it('falls back to the line text elsewhere', () => {
    expect(at('```\ncode line\n```\n', 'code').text).toBe('code line');
  });
});
