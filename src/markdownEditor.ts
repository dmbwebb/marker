import * as vscode from 'vscode';
import { execFileSync } from 'child_process';
import * as os from 'os';
import { sanitizeUrl } from './webview/sanitize-url';

export class MarkdownEditorProvider implements vscode.CustomTextEditorProvider {
  public static readonly viewType = 'markdownWysiwyg.editor';

  constructor(private readonly context: vscode.ExtensionContext) {}

  public static register(context: vscode.ExtensionContext): vscode.Disposable {
    const provider = new MarkdownEditorProvider(context);
    return vscode.window.registerCustomEditorProvider(
      MarkdownEditorProvider.viewType,
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    );
  }

  private isInDiffEditor(documentUri: vscode.Uri): boolean {
    const uriStr = documentUri.toString();
    return vscode.window.tabGroups.all
      .flatMap(g => g.tabs)
      .some(tab => {
        const input = tab.input;
        return input instanceof vscode.TabInputTextDiff &&
          (input.original.toString() === uriStr || input.modified.toString() === uriStr);
      });
  }

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    if (this.isInDiffEditor(document.uri)) {
      webviewPanel.webview.html = this.getPlainTextHtml(document.getText());
      // Keep plain text in sync with document changes
      const sub = vscode.workspace.onDidChangeTextDocument(e => {
        if (e.document.uri.toString() === document.uri.toString()) {
          webviewPanel.webview.html = this.getPlainTextHtml(e.document.getText());
        }
      });
      webviewPanel.onDidDispose(() => sub.dispose());
      return;
    }

    // Allow webview to load images from the document's directory and workspace
    const docDir = vscode.Uri.joinPath(document.uri, '..');
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        this.context.extensionUri,
        docDir,
        ...(vscode.workspace.workspaceFolders?.map(f => f.uri) || []),
      ],
    };

    const baseResourceUri = webviewPanel.webview.asWebviewUri(docDir).toString();
    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);

    // Track content state to prevent edit loops
    let isApplyingEdit = false;
    // Track content last received from the webview so we don't echo it back
    let lastReceivedContent: string | null = null;
    // Debounce timer for external document changes
    let externalChangeTimer: ReturnType<typeof setTimeout> | undefined;
    // The newest webview text that arrived while an earlier edit was being applied
    let queuedContent: string | null = null;

    const applyWebviewContent = async (content: string): Promise<void> => {
      // Skip if content is already identical (no-op edit)
      if (document.getText() === content) return;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        document.uri,
        new vscode.Range(0, 0, document.lineCount, 0),
        content
      );
      try {
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) {
          vscode.window.showErrorMessage('Failed to apply markdown editor changes.');
        }
      } catch (e) {
        vscode.window.showErrorMessage(`Failed to apply markdown editor changes: ${e}`);
      }
    };

    // Listen for messages from the webview
    webviewPanel.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case 'ready': {
          // Send the initial document content with base URI for image resolution
          webviewPanel.webview.postMessage({
            type: 'update',
            content: document.getText(),
            baseUri: baseResourceUri,
          });
          break;
        }
        case 'openLink': {
          const uri = typeof message.url === 'string'
            ? resolveOpenLinkUri(message.url, document.uri)
            : null;
          if (uri) {
            const opened = await vscode.env.openExternal(uri);
            if (!opened) {
              vscode.window.showErrorMessage(`Failed to open link: ${message.url}`);
            }
          }
          break;
        }
        case 'edit': {
          if (typeof message.content !== 'string') return;
          lastReceivedContent = message.content;
          if (isApplyingEdit) {
            // Applied once the current edit lands; dropping it would lose
            // the last keystrokes whenever typing stops mid-apply.
            queuedContent = message.content;
            return;
          }

          isApplyingEdit = true;
          try {
            let content: string | null = message.content;
            while (content !== null) {
              queuedContent = null;
              await applyWebviewContent(content);
              content = queuedContent;
            }
          } finally {
            isApplyingEdit = false;
          }
          break;
        }
        case 'pasteImage': {
          try {
            if (typeof message.imageData !== 'string' || typeof message.filename !== 'string') {
              throw new Error('Paste image message was missing image data or filename');
            }
            const filename = imageFilenameFromPathLike(message.filename);
            if (!filename) {
              throw new Error('Pasted image filename was not valid');
            }
            const imagesDir = vscode.Uri.joinPath(docDir, 'images');
            await ensureDirectory(imagesDir);
            const imageUri = await unusedImageUri(imagesDir, filename);
            const buffer = Buffer.from(message.imageData, 'base64');
            await vscode.workspace.fs.writeFile(imageUri, new Uint8Array(buffer));
            webviewPanel.webview.postMessage({
              type: 'imageSaved',
              relativePath: `images/${imageFilenameFromUri(imageUri)}`,
            });
          } catch (e) {
            vscode.window.showErrorMessage(`Failed to save image: ${e}`);
          }
          break;
        }
        case 'pasteImagePath': {
          try {
            if (typeof message.sourcePath !== 'string') {
              throw new Error('Paste image path message was missing a source path');
            }
            const sourceUri = sourceImageUriFromPath(message.sourcePath);
            const filename = imageFilenameFromUri(sourceUri);
            if (!filename) {
              throw new Error('Pasted image path did not include a filename');
            }
            const imagesDir = vscode.Uri.joinPath(docDir, 'images');
            await ensureDirectory(imagesDir);
            let destUri = vscode.Uri.joinPath(imagesDir, filename);
            // An image already in the folder is reused; another file with the
            // same name is kept and the copy takes a free name.
            if (sourceUri.toString() !== destUri.toString()) {
              destUri = await unusedImageUri(imagesDir, filename);
              await vscode.workspace.fs.copy(sourceUri, destUri, { overwrite: false });
            }
            webviewPanel.webview.postMessage({
              type: 'imageSaved',
              relativePath: `images/${imageFilenameFromUri(destUri)}`,
            });
          } catch (e) {
            vscode.window.showErrorMessage(`Failed to copy image: ${e}`);
          }
          break;
        }
      }
    });

    // Listen for document changes from VS Code (e.g., external edits)
    // Debounced to batch rapid changes (e.g., Google Drive sync, formatter)
    const changeSubscription = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString() && !isApplyingEdit) {
        if (externalChangeTimer) clearTimeout(externalChangeTimer);
        externalChangeTimer = setTimeout(() => {
          const content = document.getText();
          // Don't echo back content that came from the webview.
          // Normalize line endings for comparison since CM uses \n
          // but VS Code may store \r\n.
          const normalized = content.replace(/\r\n/g, '\n');
          if (normalized === lastReceivedContent) return;
          webviewPanel.webview.postMessage({
            type: 'update',
            content,
            baseUri: baseResourceUri,
          });
        }, 100);
      }
    });

    webviewPanel.onDidDispose(() => {
      if (externalChangeTimer) clearTimeout(externalChangeTimer);
      changeSubscription.dispose();
    });
  }

  private getPlainTextHtml(content: string): string {
    const escaped = content
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <style>
    body {
      margin: 0;
      padding: 8px;
      background: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: var(--vscode-editor-font-size, 13px);
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }
  </style>
</head>
<body>${escaped}</body>
</html>`;
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'editor.js')
    );

    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'styles.css')
    );

    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link href="${styleUri}" rel="stylesheet">
  <style>
    body {
      margin: 0;
      padding: 0;
      background: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      overflow: hidden;
    }
    #editor {
      width: 100%;
      height: 100vh;
    }
  </style>
</head>
<body>
  <div id="editor" data-comment-author="${escapeAttribute(commentAuthor())}"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * The name the user's comments are signed with: the first word of the
 * account's full name on a Mac (as Marker.app does), else the login name.
 */
function commentAuthor(): string {
  let fullName = '';
  if (process.platform === 'darwin') {
    try {
      fullName = execFileSync('id', ['-F'], { encoding: 'utf8', timeout: 2000 }).trim();
    } catch {
      // Fall back to the login name.
    }
  }
  return fullName.split(/\s+/)[0] || os.userInfo().username;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** `filename` in `dir`, or `name-2.ext`, `name-3.ext`… if taken (as Marker.app names them). */
async function unusedImageUri(dir: vscode.Uri, filename: string): Promise<vscode.Uri> {
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : '';
  let candidate = vscode.Uri.joinPath(dir, filename);
  for (let suffix = 2; await exists(candidate); suffix++) {
    candidate = vscode.Uri.joinPath(dir, `${stem}-${suffix}${extension}`);
  }
  return candidate;
}

async function ensureDirectory(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    await vscode.workspace.fs.createDirectory(uri);
  }
}

function resolveOpenLinkUri(rawUrl: string, documentUri: vscode.Uri): vscode.Uri | null {
  const safeUrl = sanitizeUrl(rawUrl.trim());
  if (!safeUrl || safeUrl === '#') {
    return null;
  }

  // Only a link that names its scheme is a URL as written: vscode.Uri.parse
  // turns "other.md" or "#part" into file:///other.md, the root of the disk.
  if (/^[a-z][a-z0-9+.-]*:/i.test(safeUrl)) {
    try {
      return vscode.Uri.parse(safeUrl);
    } catch {
      // Fall through to relative-file resolution.
    }
  }

  const { path, fragment } = splitFragment(safeUrl);
  const target = path
    ? resolveRelativeDocumentUri(decodeLinkPath(path), documentUri)
    : documentUri;
  return fragment ? target.with({ fragment }) : target;
}

function resolveRelativeDocumentUri(path: string, documentUri: vscode.Uri): vscode.Uri {
  if (path.startsWith('/') && documentUri.scheme === 'file') {
    return vscode.Uri.file(path);
  }

  const docDir = vscode.Uri.joinPath(documentUri, '..');
  return vscode.Uri.joinPath(docDir, ...path.split(/[\\/]+/).filter(Boolean));
}

/** `my%20note.md` names "my note.md" (as Marker.app reads it); a stray `%` stays as written. */
function decodeLinkPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function splitFragment(target: string): { path: string; fragment: string } {
  const hash = target.indexOf('#');
  if (hash === -1) {
    return { path: target, fragment: '' };
  }
  return { path: target.slice(0, hash), fragment: target.slice(hash + 1) };
}

function sourceImageUriFromPath(sourcePath: string): vscode.Uri {
  const trimmed = sourcePath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return vscode.Uri.parse(trimmed);
  }
  const expanded = trimmed.startsWith('~')
    ? trimmed.replace(/^~/, process.env.HOME || '')
    : trimmed;
  return vscode.Uri.file(expanded);
}

function imageFilenameFromUri(uri: vscode.Uri): string {
  const pathParts = uri.path.split('/').filter(Boolean);
  return pathParts[pathParts.length - 1] || '';
}

function imageFilenameFromPathLike(pathLike: string): string {
  return imageFilenameFromUri(vscode.Uri.file(pathLike));
}
