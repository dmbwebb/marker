import { describe, expect, it, vi } from 'vitest';
import { createMacHistoryHost, type HistoryBridge } from '../../src/macos/history-host';

// The Mac HistoryHost against a fake `messageHandlers.history`: what it asks
// Swift for, how it reads the replies, and how it degrades when Swift fails.

function fakeBridge(reply: (message: any) => unknown): HistoryBridge & { postMessage: ReturnType<typeof vi.fn> } {
  return { postMessage: vi.fn(async (message: unknown) => reply(message)) };
}

const COMMIT = {
  id: 'git:0123456789abcdef0123456789abcdef01234567',
  kind: 'stamp',
  title: 'Marker stamp: plan.md',
  author: 'you',
  time: 1_793_455_617_000,
  sha: '0123456',
};
const CHECKPOINT = {
  id: 'cp:1793455600000-ab12cd34',
  kind: 'checkpoint',
  title: 'Outside edit',
  author: 'outside',
  time: 1_793_455_600_000,
  preId: 'cp:1793455600000-ab12cd34:pre',
};

describe('Mac HistoryHost over the history reply handler', () => {
  it('asks Swift for each op and returns its replies', async () => {
    const bridge = fakeBridge((message) => {
      switch (message.op) {
        case 'status': return { git: 'tracked', branch: 'main' };
        case 'list': return [COMMIT, CHECKPOINT];
        case 'text': return message.id === COMMIT.id ? '# Plan\n' : null;
        case 'stamp': return { ok: true, sha: 'f'.repeat(40) };
      }
    });
    const host = createMacHistoryHost(() => bridge);

    expect(await host.status()).toEqual({ git: 'tracked', branch: 'main' });
    expect(await host.list()).toEqual([COMMIT, CHECKPOINT]);
    expect(await host.text(COMMIT.id)).toBe('# Plan\n');
    expect(await host.text('cp:missing')).toBeNull();
    expect(await host.stamp()).toEqual({ ok: true, sha: 'f'.repeat(40) });
    expect(bridge.postMessage.mock.calls.map(([m]) => m)).toEqual([
      { op: 'status' }, { op: 'list' }, { op: 'text', id: COMMIT.id }, { op: 'text', id: 'cp:missing' }, { op: 'stamp' },
    ]);
  });

  it('passes Swift\'s plain-words reasons and errors through', async () => {
    const host = createMacHistoryHost(() => fakeBridge((message) =>
      message.op === 'status'
        ? { git: 'ignored', reason: 'Git ignores this file (it matches .gitignore), so it can\'t be stamped.' }
        : { ok: false, error: 'Nothing to stamp: the file is the same as in its last commit.' }));
    expect(await host.status()).toEqual({
      git: 'ignored', reason: 'Git ignores this file (it matches .gitignore), so it can\'t be stamped.',
    });
    expect(await host.stamp()).toEqual({ ok: false, error: 'Nothing to stamp: the file is the same as in its last commit.' });
  });

  it('never rejects: a missing handler or a failed request gives the unavailable values', async () => {
    const missing = createMacHistoryHost(() => undefined);
    const restart = 'Marker needs a restart (quit and reopen) to read this file’s history.';
    expect(await missing.status()).toEqual({ git: 'none', reason: restart });
    expect(await missing.list()).toEqual([]);
    expect(await missing.text('git:abc')).toBeNull();
    expect(await missing.stamp()).toEqual({ ok: false, error: restart });

    const failing = createMacHistoryHost(() => ({
      postMessage: () => Promise.reject(new Error('Marker did not understand the history request.')),
    }));
    expect(await failing.status()).toEqual({ git: 'none', reason: 'Marker did not understand the history request.' });
    expect(await failing.list()).toEqual([]);
    expect(await failing.text('cp:x')).toBeNull();
    expect(await failing.stamp()).toEqual({ ok: false, error: 'Marker did not understand the history request.' });
  });

  it('drops malformed versions and fields, and reads a malformed reply as unavailable', async () => {
    const host = createMacHistoryHost(() => fakeBridge((message) => {
      switch (message.op) {
        case 'status': return { git: 'maybe' };
        case 'list': return [
          COMMIT,
          { ...COMMIT, author: 'robot' },
          { ...COMMIT, kind: 'tag' },
          { ...COMMIT, time: '1793455617000' },
          null,
          { ...CHECKPOINT, extra: 'ignored', sha: 7 },
        ];
        case 'text': return 42;
        case 'stamp': return { ok: true };
      }
    }));
    expect((await host.status()).git).toBe('none');
    expect(await host.list()).toEqual([COMMIT, CHECKPOINT]);
    expect(await host.text('git:x')).toBeNull();
    expect(await host.stamp()).toEqual({ ok: false, error: 'The stamp did not go through.' });
  });

  it('keeps an "other" author\'s name', async () => {
    const other = { ...COMMIT, kind: 'commit', author: 'other', authorName: 'Ada Lovelace' };
    const host = createMacHistoryHost(() => fakeBridge(() => [other]));
    expect(await host.list()).toEqual([other]);
  });

  it('reads the handler on every call, so one installed later is found', async () => {
    let bridge: HistoryBridge | undefined;
    const host = createMacHistoryHost(() => bridge);
    expect(await host.list()).toEqual([]);
    bridge = fakeBridge(() => [COMMIT]);
    expect(await host.list()).toEqual([COMMIT]);
  });

  it('calls subscribers on notify until they unsubscribe; one failing listener does not stop the rest', () => {
    const host = createMacHistoryHost(() => undefined);
    const first = vi.fn();
    const failing = vi.fn(() => { throw new Error('boom'); });
    const last = vi.fn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unsubscribeFirst = host.subscribe(first);
    host.subscribe(failing);
    host.subscribe(last);

    host.notify();
    expect(first).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(last).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(1);

    unsubscribeFirst();
    host.notify();
    expect(first).toHaveBeenCalledTimes(1);
    expect(last).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });
});
