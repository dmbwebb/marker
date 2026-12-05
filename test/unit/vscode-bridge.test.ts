import { beforeEach, describe, expect, it, vi } from 'vitest';

// The VS Code host (src/markdownEditor.ts) driven through a fake `vscode`
// module: webview messages in, workspace edits and file writes out.

class FakeUri {
  constructor(readonly path: string, readonly scheme = 'file', readonly fragment = '') {}
  toString(): string {
    const path = this.path.startsWith('//') ? this.path : `//${this.path}`;
    return `${this.scheme}:${path}${this.fragment ? `#${this.fragment}` : ''}`;
  }
  with(change: { fragment?: string }): FakeUri { return new FakeUri(this.path, this.scheme, change.fragment ?? this.fragment); }
}

/** As vscode.Uri.parse (not strict): a value without a scheme becomes a file: URI. */
function parseUri(value: string): FakeUri {
  const match = /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(value)!;
  const scheme = match[1] || 'file';
  const path = scheme === 'file' && !match[3].startsWith('/') ? `/${match[3]}` : match[3];
  return new FakeUri((match[2] ? `//${match[2]}` : '') + path, scheme, match[4] ?? '');
}

const openExternal = vi.fn(async (_uri: FakeUri) => true);

function joinPath(base: FakeUri, ...parts: string[]): FakeUri {
  const segments = base.path.split('/');
  for (const part of parts.flatMap(p => p.split('/'))) {
    if (part === '..') segments.pop();
    else if (part && part !== '.') segments.push(part);
  }
  return new FakeUri(segments.join('/') || '/', base.scheme);
}

const files = new Map<string, string>();
const changeListeners: Array<(e: { document: unknown }) => void> = [];
let applyEdit: (edit: { text: string }) => Promise<boolean>;

vi.mock('vscode', () => ({
  Uri: {
    joinPath,
    file: (path: string) => new FakeUri(path),
    parse: parseUri,
  },
  Range: class { constructor(..._args: unknown[]) {} },
  WorkspaceEdit: class {
    text = '';
    replace(_uri: unknown, _range: unknown, text: string): void { this.text = text; }
  },
  TabInputTextDiff: class {},
  window: {
    tabGroups: { all: [] },
    showErrorMessage: vi.fn(),
  },
  env: { openExternal: (uri: FakeUri) => openExternal(uri) },
  workspace: {
    workspaceFolders: undefined,
    applyEdit: (edit: { text: string }) => applyEdit(edit),
    onDidChangeTextDocument: (listener: (e: { document: unknown }) => void) => {
      changeListeners.push(listener);
      return { dispose() {} };
    },
    fs: {
      stat: async (uri: FakeUri) => {
        if (!files.has(uri.path) && ![...files.keys()].some(k => k.startsWith(uri.path + '/'))) throw new Error('ENOENT');
        return {};
      },
      createDirectory: async () => {},
      writeFile: async (uri: FakeUri, data: Uint8Array) => { files.set(uri.path, Buffer.from(data).toString()); },
      copy: async (from: FakeUri, to: FakeUri, options?: { overwrite?: boolean }) => {
        if (!files.has(from.path)) throw new Error('ENOENT');
        if (files.has(to.path) && !options?.overwrite) throw new Error('EEXIST');
        files.set(to.path, files.get(from.path)!);
      },
    },
  },
}));

const { MarkdownEditorProvider } = await import('../../src/markdownEditor');

interface Harness {
  send(message: unknown): Promise<void>;
  posted: Array<Record<string, unknown>>;
  text(): string;
}

async function open(initial: string): Promise<Harness> {
  let text = initial;
  const document = {
    uri: new FakeUri('/notes/doc.md'),
    getText: () => text,
    get lineCount() { return text.split('\n').length; },
  };
  let onMessage: (message: unknown) => Promise<void> = async () => {};
  const posted: Array<Record<string, unknown>> = [];
  const panel = {
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: FakeUri) => uri,
      postMessage: (message: Record<string, unknown>) => { posted.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (listener: (message: unknown) => Promise<void>) => { onMessage = listener; return { dispose() {} }; },
    },
    onDidDispose: () => ({ dispose() {} }),
  };
  // VS Code applies an edit some time later, then reports the document change.
  applyEdit = (edit) => new Promise(resolve => setTimeout(() => {
    text = edit.text;
    for (const listener of changeListeners) listener({ document });
    resolve(true);
  }, 20));
  const provider = new MarkdownEditorProvider({ extensionUri: new FakeUri('/ext') } as never);
  await provider.resolveCustomTextEditor(document as never, panel as never, {} as never);
  return { send: (message) => onMessage(message), posted, text: () => text };
}

beforeEach(() => {
  files.clear();
  changeListeners.length = 0;
  openExternal.mockClear();
});

describe('VS Code links', () => {
  async function opened(url: string): Promise<string | null> {
    const editor = await open('');
    await editor.send({ type: 'openLink', url });
    const uri = openExternal.mock.calls.at(-1)?.[0];
    return uri ? uri.toString() : null;
  }

  it('opens a relative link next to the document, not at the root of the disk', async () => {
    expect(await opened('other.md')).toBe('file:///notes/other.md');
    expect(await opened('sub/other.md#part')).toBe('file:///notes/sub/other.md#part');
    expect(await opened('../up.md')).toBe('file:///up.md');
  });

  it('decodes a relative link\'s escapes, as a browser would', async () => {
    expect(await opened('my%20note.md')).toBe('file:///notes/my note.md');
    expect(await opened('100%.md')).toBe('file:///notes/100%.md');
  });

  it('opens a fragment-only link in the document itself', async () => {
    expect(await opened('#part')).toBe('file:///notes/doc.md#part');
  });

  it('opens absolute paths and web links as written, and never unsafe schemes', async () => {
    expect(await opened('/abs/file.md')).toBe('file:///abs/file.md');
    expect(await opened('https://example.com/x')).toBe('https://example.com/x');
    openExternal.mockClear();
    expect(await opened('javascript:alert(1)')).toBeNull();
  });
});

describe('VS Code edit bridge', () => {
  it('applies the last edit that arrives while an earlier one is still being applied', async () => {
    const editor = await open('start\n');
    const first = editor.send({ type: 'edit', content: 'start a\n' });
    const last = editor.send({ type: 'edit', content: 'start ab\n' });
    await Promise.all([first, last]);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(editor.text()).toBe('start ab\n');
  });

  it('does not echo its own edits back to the webview', async () => {
    const editor = await open('start\n');
    await editor.send({ type: 'edit', content: 'start a\n' });
    await editor.send({ type: 'edit', content: 'start ab\n' });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(editor.posted.filter(m => m.type === 'update')).toEqual([]);
  });
});

describe('VS Code image import', () => {
  it('keeps an existing image with the same name and inserts the copy under a free name', async () => {
    files.set('/notes/images/figure.png', 'original');
    files.set('/elsewhere/figure.png', 'replacement');
    const editor = await open('');
    await editor.send({ type: 'pasteImagePath', sourcePath: '/elsewhere/figure.png' });
    expect(files.get('/notes/images/figure.png')).toBe('original');
    expect(files.get('/notes/images/figure-2.png')).toBe('replacement');
    expect(editor.posted.at(-1)).toEqual({ type: 'imageSaved', relativePath: 'images/figure-2.png' });
  });

  it('reuses an image that is already in the document\'s images folder', async () => {
    files.set('/notes/images/figure.png', 'original');
    const editor = await open('');
    await editor.send({ type: 'pasteImagePath', sourcePath: '/notes/images/figure.png' });
    expect(editor.posted.at(-1)).toEqual({ type: 'imageSaved', relativePath: 'images/figure.png' });
    expect([...files.keys()]).toEqual(['/notes/images/figure.png']);
  });

  it('never overwrites an existing image with pasted image data', async () => {
    files.set('/notes/images/paste.png', 'original');
    const editor = await open('');
    await editor.send({ type: 'pasteImage', imageData: Buffer.from('clipboard').toString('base64'), filename: 'paste.png' });
    expect(files.get('/notes/images/paste.png')).toBe('original');
    expect(files.get('/notes/images/paste-2.png')).toBe('clipboard');
    expect(editor.posted.at(-1)).toEqual({ type: 'imageSaved', relativePath: 'images/paste-2.png' });
  });
});
