import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ render: vi.fn(), initialize: vi.fn() }));
vi.mock('mermaid', () => ({ default: mock }));
import { clearMermaidCache, renderMermaid } from '../../src/webview/mermaid-renderer';

beforeEach(() => {
  clearMermaidCache();
  vi.clearAllMocks();
  document.body.dataset.theme = 'light';
});

describe('concurrent diagram rendering', () => {
  it('returns the completed SVG to every caller waiting on the same diagram', async () => {
    let finish!: (result: { svg: string }) => void;
    mock.render.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = renderMermaid('graph TD; A-->B');
    const second = renderMermaid('graph TD; A-->B');
    finish({ svg: '<svg>diagram</svg>' });
    expect(await Promise.all([first, second])).toEqual(['<svg>diagram</svg>', '<svg>diagram</svg>']);
    expect(mock.render).toHaveBeenCalledTimes(1);
  });

  it('caches a completed diagram', async () => {
    mock.render.mockResolvedValue({ svg: '<svg>cached</svg>' });
    await renderMermaid('cached');
    expect(await renderMermaid('cached')).toBe('<svg>cached</svg>');
    expect(mock.render).toHaveBeenCalledTimes(1);
  });

  it('shows parse errors as literal text, including HTML entities', async () => {
    const message = 'bad <tag> &lt;not markup&gt;';
    mock.render.mockRejectedValue(new Error(message));
    const node = document.createElement('div');
    node.innerHTML = await renderMermaid('broken');
    expect(node.textContent).toBe(`Mermaid error: ${message}`);
  });
});
