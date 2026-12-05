/**
 * The Mac page shell with the side rail on, for rail_e2e.py. It mirrors
 * src/macos/editor.ts (loadFile, flushEdits, toggleWordCount) and adds
 * stand-in Stamp and Changes buttons, as the changes feature contributes them
 * through the facets, so the screenshots show the whole rail.
 */
import { createEditor, type DocumentFont, type EditorHandle } from '../../../src/webview/core';
import { getRail, railItems, railPanels, type RailItem, type RailPanel } from '../../../src/webview/rail-api';

const svg = (inner: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

let unstamped = true;
// ?nogit=1: the file is not in a repository, so Stamp is unavailable.
const notInGit = new URLSearchParams(location.search).get('nogit') === '1';
const stamp: RailItem = {
  id: 'stamp',
  label: 'Stamp',
  icon: svg('<path d="M9.7 10.3 9.1 6.4a2.95 2.95 0 1 1 5.8 0l-.6 3.9"/><path d="M5 12.6c0-1.15.93-2.1 2.08-2.1h9.84c1.15 0 2.08.95 2.08 2.1v2.5H5z"/><path d="M5.6 19h12.8"/>'),
  group: 'versions',
  order: 1,
  dot: () => unstamped && !notInGit,
  disabled: () => (notInGit ? 'not in a git repository' : null),
  run(view) {
    unstamped = false;
    const rail = getRail(view)!;
    rail.pulse('stamp');
    rail.toast('Stamped a1b2c3d');
    rail.refresh();
  },
};

const changes: RailItem = {
  id: 'changes',
  label: 'Changes',
  icon: svg('<rect x="3.5" y="4.5" width="7.5" height="15" rx="1.8"/><rect x="13" y="4.5" width="7.5" height="15" rx="1.8"/><path d="M5.6 12h3.3M15.1 12h3.3M16.75 10.35v3.3"/>'),
  group: 'versions',
  order: 2,
  active: view => getRail(view)?.panelOpen() === 'changes',
  run: view => getRail(view)?.togglePanel('changes'),
};

const changesPanel: RailPanel = {
  id: 'changes',
  title: 'Changes',
  render(_view, body) {
    body.innerHTML = '<p class="cm-md-rail-empty">History goes here</p>';
  },
};

declare global {
  interface Window {
    marker: {
      loadFile(content: string, baseUri: string, options?: { font?: DocumentFont }): void;
      flushEdits(): string | null;
      toggleWordCount(): void;
      runRail(id: string): void;
    };
    railTest: { editor: EditorHandle | null; fontChanges: DocumentFont[] };
  }
}

window.railTest = { editor: null, fontChanges: [] };

window.marker = {
  loadFile(content, baseUri, options = {}) {
    const container = document.getElementById('editor')!;
    window.railTest.editor?.destroy();
    container.innerHTML = '';
    const params = new URLSearchParams(location.search);
    window.railTest.editor = createEditor({
      parent: container,
      content,
      baseUri,
      changeMarks: true,
      comments: { author: 'Duncan' },
      rail: {
        font: options.font,
        onFontChange: font => window.railTest.fontChanges.push(font),
        peek: params.get('peek') !== '0',
      },
      onEdit: () => {},
      onOpenLink: () => {},
      extensions: [railItems.of(stamp), railItems.of(changes), railPanels.of(changesPanel)],
    });
    requestAnimationFrame(() => window.railTest.editor?.view.focus());
  },
  flushEdits: () => window.railTest.editor?.flushEdits() ?? null,
  toggleWordCount: () => window.railTest.editor?.toggleWordCount(),
  runRail: id => window.railTest.editor?.runRail(id),
};
