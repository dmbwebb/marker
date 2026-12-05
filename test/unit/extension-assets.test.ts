import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const markdownEditorSource = readFileSync('src/markdownEditor.ts', 'utf8');
const esbuildSource = readFileSync('esbuild.js', 'utf8');

describe('VS Code extension webview assets', () => {
  it('loads shared editor CSS from dist so the installed extension can use the live dist symlink', () => {
    expect(markdownEditorSource).toContain("'dist', 'webview', 'styles.css'");
    expect(markdownEditorSource).not.toContain("'src', 'webview', 'styles.css'");
  });

  it('copies shared editor CSS into dist/webview during builds', () => {
    expect(esbuildSource).toContain('copyWebviewCss');
    expect(esbuildSource).toContain("'src', 'webview', 'styles.css'");
    expect(esbuildSource).toContain("'dist', 'webview', 'styles.css'");
  });

  it('normalizes pasted image file URLs before copying into the images folder', () => {
    expect(markdownEditorSource).toContain('function sourceImageUriFromPath(sourcePath: string): vscode.Uri');
    expect(markdownEditorSource).toContain('if (/^file:\\/\\//i.test(trimmed))');
    expect(markdownEditorSource).toContain('return vscode.Uri.parse(trimmed)');
    expect(markdownEditorSource).toContain('function imageFilenameFromUri(uri: vscode.Uri): string');
    expect(markdownEditorSource).toContain('if (sourceUri.toString() !== destUri.toString())');
  });

  it('sanitizes and resolves openLink messages inside the extension host', () => {
    expect(markdownEditorSource).toContain("import { sanitizeUrl } from './webview/sanitize-url'");
    expect(markdownEditorSource).toContain('function resolveOpenLinkUri(rawUrl: string, documentUri: vscode.Uri): vscode.Uri | null');
    expect(markdownEditorSource).toContain('const safeUrl = sanitizeUrl(rawUrl.trim())');
    expect(markdownEditorSource).toContain('return vscode.Uri.joinPath(docDir, ...path.split(/[\\\\/]+/).filter(Boolean))');
    expect(markdownEditorSource).toContain('return fragment ? target.with({ fragment }) : target');
  });

  it('does not leave the edit bridge stuck when VS Code rejects an edit', () => {
    expect(markdownEditorSource).toContain("if (typeof message.content !== 'string') return");
    expect(markdownEditorSource).toContain('const applied = await vscode.workspace.applyEdit(edit)');
    expect(markdownEditorSource).toContain("vscode.window.showErrorMessage('Failed to apply markdown editor changes.')");
    expect(markdownEditorSource).toContain('} finally {\n            isApplyingEdit = false;\n          }');
  });

  it('validates image paste messages before writing files', () => {
    expect(markdownEditorSource).toContain("typeof message.imageData !== 'string'");
    expect(markdownEditorSource).toContain("typeof message.filename !== 'string'");
    expect(markdownEditorSource).toContain('const filename = imageFilenameFromPathLike(message.filename)');
    expect(markdownEditorSource).toContain("typeof message.sourcePath !== 'string'");
    expect(markdownEditorSource).toContain('function imageFilenameFromPathLike(pathLike: string): string');
  });
});
