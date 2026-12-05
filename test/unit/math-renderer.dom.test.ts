import { describe, expect, it } from 'vitest';
import { renderMath } from '../../src/webview/math-renderer';

function render(source: string): HTMLElement {
  const node = document.createElement('div');
  node.innerHTML = renderMath(source, false);
  return node;
}

describe('math link safety', () => {
  it.each(['javascript:alert(1)', 'data:text/html,unsafe', 'vbscript:msgbox(1)', 'java\tscript:alert(1)'])(
    'removes unsafe formula links: %s', url => {
      const node = render(`\\href{${url}}{x}`);
      expect(node.querySelector('[href], [xlink\\:href]')?.getAttribute('href') ?? null).toBeNull();
      expect(node.querySelector('svg')).toBeTruthy();
    }
  );
  it('keeps normal HTTPS formula links', () => {
    expect(render(String.raw`\href{https://example.com/paper}{x}`).querySelector('a')?.getAttribute('href'))
      .toBe('https://example.com/paper');
  });
  it('still renders ordinary math as SVG', () => {
    expect(render(String.raw`\frac{1}{2}`).querySelector('svg')).toBeTruthy();
  });
});
