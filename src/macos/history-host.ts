/**
 * Marker.app's HistoryHost: each call is a request to Swift over the
 * `history` reply handler (`await webkit.messageHandlers.history.postMessage
 * ({op})`, answered by DocumentWindow in macos/MarkerApp.swift). A missing
 * handler or a failed request becomes the interface's "unavailable" value, so
 * callers never see a rejected promise. Swift calls window.marker
 * .historyChanged() after a checkpoint or a stamp, which reaches notify().
 */
import type { Author, HistoryHost, HistoryStatus, Version } from '../webview/history-host';

export interface HistoryBridge {
  postMessage(message: unknown): Promise<unknown>;
}

export interface MacHistoryHost extends HistoryHost {
  /** Runs every subscribed listener. */
  notify(): void;
}

type StampResult = Awaited<ReturnType<HistoryHost['stamp']>>;

const GIT_STATES: ReadonlySet<string> = new Set<HistoryStatus['git']>(['tracked', 'untracked', 'ignored', 'none']);
const KINDS: ReadonlySet<string> = new Set<Version['kind']>(['commit', 'stamp', 'checkpoint']);
const AUTHORS: ReadonlySet<string> = new Set<Author>(['you', 'outside', 'claude', 'codex', 'other']);

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toStatus(value: unknown): HistoryStatus {
  if (!isFields(value) || typeof value.git !== 'string' || !GIT_STATES.has(value.git)) {
    return { git: 'none', reason: 'Marker could not read this file’s git status.' };
  }
  const status: HistoryStatus = { git: value.git as HistoryStatus['git'] };
  if (typeof value.branch === 'string') status.branch = value.branch;
  if (typeof value.reason === 'string') status.reason = value.reason;
  return status;
}

function toVersion(value: unknown): Version | null {
  if (
    !isFields(value) ||
    typeof value.id !== 'string' ||
    typeof value.kind !== 'string' || !KINDS.has(value.kind) ||
    typeof value.title !== 'string' ||
    typeof value.author !== 'string' || !AUTHORS.has(value.author) ||
    typeof value.time !== 'number'
  ) {
    return null;
  }
  const version: Version = {
    id: value.id,
    kind: value.kind as Version['kind'],
    title: value.title,
    author: value.author as Author,
    time: value.time,
  };
  if (typeof value.authorName === 'string') version.authorName = value.authorName;
  if (typeof value.sha === 'string') version.sha = value.sha;
  if (typeof value.preId === 'string') version.preId = value.preId;
  return version;
}

function toStampResult(value: unknown): StampResult {
  if (isFields(value) && value.ok === true && typeof value.sha === 'string') {
    return { ok: true, sha: value.sha };
  }
  const error = isFields(value) && typeof value.error === 'string' ? value.error : 'The stamp did not go through.';
  return { ok: false, error };
}

/** `bridge` is read on every call, so a handler Swift installs later is still found. */
export function createMacHistoryHost(bridge: () => HistoryBridge | undefined): MacHistoryHost {
  const listeners = new Set<() => void>();

  function ask(message: Fields): Promise<unknown> {
    const handler = bridge();
    // In practice: a new editor page inside a Marker app started before the update.
    if (!handler) return Promise.reject(new Error('Marker needs a restart (quit and reopen) to read this file’s history.'));
    return handler.postMessage(message);
  }

  return {
    async status() {
      try {
        return toStatus(await ask({ op: 'status' }));
      } catch (error) {
        return { git: 'none', reason: errorText(error) };
      }
    },

    async list() {
      try {
        const value = await ask({ op: 'list' });
        return Array.isArray(value) ? value.map(toVersion).filter((v): v is Version => v !== null) : [];
      } catch {
        return [];
      }
    },

    async text(id: string) {
      try {
        const value = await ask({ op: 'text', id });
        return typeof value === 'string' ? value : null;
      } catch {
        return null;
      }
    },

    async stamp() {
      try {
        return toStampResult(await ask({ op: 'stamp' }));
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    },

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    notify() {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          console.error('Marker history listener failed', error);
        }
      }
    },
  };
}
