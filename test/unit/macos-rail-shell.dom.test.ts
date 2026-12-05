import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Mac page shell's side of the rail (src/macos/editor.ts), with the editor
// core and the HistoryHost replaced by spies: what it passes to createEditor,
// what it tells Swift, and where Swift's calls go.

const created: any[] = [];
const hosts: any[] = [];

vi.mock('../../src/webview/core', () => ({
  createEditor: vi.fn((config: any) => {
    const handle = {
      config,
      view: { focus: vi.fn() },
      destroy: vi.fn(),
      runRail: vi.fn(),
    };
    created.push(handle);
    return handle;
  }),
}));

vi.mock('../../src/macos/history-host', () => ({
  createMacHistoryHost: vi.fn((bridge: () => unknown) => {
    const host = { bridge, notify: vi.fn() };
    hosts.push(host);
    return host;
  }),
}));

describe('Marker Mac shell: rail, font and history', () => {
  let postMessage: ReturnType<typeof vi.fn>;
  const history = { postMessage: vi.fn() };

  beforeEach(async () => {
    created.length = 0;
    hosts.length = 0;
    postMessage = vi.fn();
    (window as any).webkit = { messageHandlers: { editor: { postMessage }, history } };
    const container = document.createElement('div');
    container.id = 'editor';
    document.body.appendChild(container);
    delete (window as any).marker;
    await import('../../src/macos/editor');
  });

  afterEach(() => {
    document.getElementById('editor')?.remove();
    delete (window as any).webkit;
    delete (window as any).marker;
    vi.resetModules();
  });

  it('turns the rail on with the font Swift stored for the file, peeking on open', () => {
    window.marker.loadFile('# Plan', 'file:///notes/', { font: 'serif' });
    expect(created[0].config.rail).toMatchObject({ font: 'serif', peek: true });
  });

  it('uses System when Swift passes no font (untitled documents, older hosts)', () => {
    window.marker.loadFile('# Plan', 'file:///notes/');
    expect(created[0].config.rail.font).toBe('system');
  });

  it('signs comments with the name Swift passes, or "Me" without one', () => {
    window.marker.loadFile('# Plan', 'file:///notes/', { author: 'Ada' });
    expect(created[0].config.comments).toEqual({ author: 'Ada' });
    window.marker.loadFile('# Plan', 'file:///notes/', { author: '  ' });
    expect(created[1].config.comments).toEqual({ author: 'Me' });
  });

  it('tells Swift when the page changes the font', () => {
    window.marker.loadFile('# Plan', 'file:///notes/');
    created[0].config.rail.onFontChange('anthropic');
    expect(postMessage).toHaveBeenCalledWith({ type: 'font', font: 'anthropic' });
  });

  it('runs rail buttons for File > Stamp and View > Changes', () => {
    expect(() => window.marker.runRail('stamp')).not.toThrow();
    window.marker.loadFile('# Plan', 'file:///notes/');
    window.marker.runRail('stamp');
    window.marker.runRail('changes');
    expect(created[0].runRail.mock.calls).toEqual([['stamp'], ['changes']]);
  });

  it('builds a HistoryHost over messageHandlers.history, a fresh one per document', () => {
    window.marker.loadFile('one', 'file:///notes/');
    window.marker.loadFile('two', 'file:///notes/');
    expect(hosts).toHaveLength(2);
    expect(hosts[1].bridge()).toBe(history);
  });

  it('sends historyChanged to the current document\'s host only', () => {
    expect(() => window.marker.historyChanged()).not.toThrow();
    window.marker.loadFile('one', 'file:///notes/');
    window.marker.loadFile('two', 'file:///notes/');
    window.marker.historyChanged();
    expect(hosts[0].notify).not.toHaveBeenCalled();
    expect(hosts[1].notify).toHaveBeenCalledTimes(1);
  });
});
