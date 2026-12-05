import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorHandle } from '../../src/webview/core';

if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

describe('frontmatter box layer', () => {
  let editor: EditorHandle | null = null;
  let parent: HTMLElement | null = null;

  afterEach(() => {
    editor?.destroy();
    parent?.remove();
    editor = null;
    parent = null;
  });

  it('stacks under the selection and change-mark layers, so both show inside the box', () => {
    parent = document.createElement('div');
    document.body.appendChild(parent);
    editor = createEditor({ parent, content: '---\ntitle: A\n---\n\nBody', onEdit: vi.fn(), onOpenLink: vi.fn() });
    const zIndex = (cls: string): number => {
      const layer = parent!.querySelector<HTMLElement>(`.cm-layer.${cls}`);
      expect(layer, cls).toBeTruthy();
      return Number(layer!.style.zIndex);
    };
    const box = zIndex('cm-md-frontmatter-layer');
    expect(box).toBeLessThan(zIndex('cm-md-selectionLayer'));
    expect(box).toBeLessThan(zIndex('cm-md-change-layer'));
  });
});
