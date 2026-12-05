/**
 * VS Code webview entry point — thin shell over the shared editor core.
 */
import { createEditor } from './core';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

const editorContainer = document.getElementById('editor');
if (editorContainer) {
  const savedState = vscode.getState() as { content?: string } | null;
  const initialContent = savedState?.content || '';

  const editor = createEditor({
    parent: editorContainer,
    content: initialContent,
    // Signed with the user's first name, as in Marker.app (markdownEditor.ts).
    comments: { author: editorContainer.dataset.commentAuthor || 'Me' },
    onEdit: (content) => {
      vscode.postMessage({ type: 'edit', content });
      vscode.setState({ content });
    },
    onOpenLink: (url) => {
      vscode.postMessage({ type: 'openLink', url });
    },
    onPasteImage: (image) => {
      if (image.type === 'data') {
        vscode.postMessage({ type: 'pasteImage', imageData: image.data, filename: image.filename });
      } else {
        vscode.postMessage({ type: 'pasteImagePath', sourcePath: image.path });
      }
    },
  });

  // Listen for messages from the extension host
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message.type === 'update') {
      editor.updateContent(message.content, message.baseUri);
      vscode.setState({ content: message.content });
    } else if (message.type === 'imageSaved') {
      editor.insertImage(message.relativePath);
    }
  });

  // Request initial content from the extension
  vscode.postMessage({ type: 'ready' });
}
