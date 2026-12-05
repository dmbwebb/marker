/**
 * What a host (Marker.app) tells the editor about the file's history: its git
 * commits, Marker's stamps (commits Marker made), and the checkpoints Marker
 * keeps around outside edits. The changes view reads it; the host implements it.
 */

/** Who made a version's changes. 'outside' = written to disk by another program while Marker had the file open. */
export type Author = 'you' | 'outside' | 'claude' | 'codex' | 'other';

export interface Version {
  /** 'git:<full sha>' for commits and stamps; 'cp:<id>' for checkpoints. */
  id: string;
  /** stamp = a commit Marker made; checkpoint = a state Marker kept itself, never in git. */
  kind: 'commit' | 'stamp' | 'checkpoint';
  /** Commit subject; for checkpoints 'Outside edit' or 'Opened'. */
  title: string;
  author: Author;
  /** Display name when author is 'other'. */
  authorName?: string;
  /** Milliseconds since the epoch. */
  time: number;
  /** Short sha (7) for commits and stamps. */
  sha?: string;
  /**
   * For an 'Outside edit' checkpoint: the id of the state just before the
   * outside write ('cp:<id>:pre'). Not listed itself; readable with text().
   */
  preId?: string;
}

export interface HistoryStatus {
  /** untracked = inside a repo but never committed (the first stamp adds it). */
  git: 'tracked' | 'untracked' | 'ignored' | 'none';
  branch?: string;
  /** Why stamping is unavailable, in plain words, when it is. */
  reason?: string;
}

export interface HistoryHost {
  status(): Promise<HistoryStatus>;
  /** Newest first: the commits that touched the file (up to 100) and Marker's checkpoints (last 30 days). */
  list(): Promise<Version[]>;
  /** The file's text at a version (including 'cp:<id>:pre' states); null if unavailable. */
  text(id: string): Promise<string | null>;
  /** Saves pending edits, then commits this file alone. Never pushes. */
  stamp(): Promise<{ ok: true; sha: string } | { ok: false; error: string }>;
  /** The host calls the listener when list() or status() may have changed. Returns unsubscribe. */
  subscribe(listener: () => void): () => void;
}
