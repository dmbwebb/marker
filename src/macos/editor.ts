/**
 * Marker Mac app entry point — thin shell over the shared editor core.
 * Swift calls window.marker.loadFile() after reading the file from disk,
 * and receives save/openLink messages via WKScriptMessageHandler.
 */
import { ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { createEditor, type DocumentFont, type EditorHandle } from '../webview/core';
import { changes } from '../webview/changes/index';
import { indentListItem } from '../webview/commands';
import { caretOnEmptyListItem } from '../webview/list-indent';
import { createMacHistoryHost, type HistoryBridge, type MacHistoryHost } from './history-host';

/**
 * Swift stores each file's font and passes it back on open, keeps Source view
 * across a reload, and names the user (the Mac account's first name).
 */
interface LoadOptions {
  font?: DocumentFont;
  source?: boolean;
  author?: string;
}

declare global {
  interface Window {
    webkit?: {
      messageHandlers: {
        editor: {
          postMessage(message: unknown): void;
        };
        /** Answers {op: 'status' | 'list' | 'text' | 'stamp'} (DocumentWindow in MarkerApp.swift). */
        history?: HistoryBridge;
      };
    };
    marker: {
      loadFile(content: string, baseUri: string, options?: LoadOptions): void;
      updateFromDisk(content: string, baseUri?: string): void;
      insertImage(path: string): void;
      flushEdits(): string | null;
      toggleWordCount(): void;
      /** File > Stamp and View > Changes: run a rail button as if clicked. */
      runRail(id: string): void;
      /** Swift: list() or status() may have changed (a new checkpoint or stamp). */
      historyChanged(): void;
      /** Swift: Tab's list indent, for the Tab Cotypist took on an empty list item. */
      indentListItem(): boolean;
    };
  }
}

let editor: EditorHandle | null = null;
let history: MacHistoryHost | null = null;
/** Signs the user's comments when Swift names no one. */
const DEFAULT_COMMENT_AUTHOR = 'Me';

function postToSwift(message: unknown): void {
  window.webkit?.messageHandlers.editor.postMessage(message);
}

/**
 * Tells Swift whether the caret is on an empty list item ("- ", "2. ") in the
 * focused document, where MarkerWebView turns an accepted Cotypist suggestion
 * back into Tab's indent. Off while focus is elsewhere (a comment reply, the
 * find bar), whose typing Cotypist completes too. Sent at load and on every
 * change of the answer.
 */
const emptyListItemReporter = ViewPlugin.define(view => {
  let reported = view.hasFocus && caretOnEmptyListItem(view.state);
  postToSwift({ type: 'emptyListItem', on: reported });
  return {
    update(update: ViewUpdate): void {
      if (!update.docChanged && !update.selectionSet && !update.focusChanged) return;
      const on = update.view.hasFocus && caretOnEmptyListItem(update.state);
      if (on === reported) return;
      reported = on;
      postToSwift({ type: 'emptyListItem', on });
    },
  };
});

window.marker = {
  loadFile(content: string, baseUri: string, options?: LoadOptions): void {
    const container = document.getElementById('editor');
    if (!container) return;

    // Destroy previous editor if one exists
    if (editor) {
      editor.destroy();
      container.innerHTML = '';
    }

    // A fresh host per document, so listeners of a destroyed editor are never called.
    history = createMacHistoryHost(() => window.webkit?.messageHandlers.history);

    editor = createEditor({
      parent: container,
      content,
      baseUri,
      // An agent or another editor rewriting the file shows its changed lines
      // until the user clicks into the document or edits it.
      changeMarks: true,
      // Keeps View > Show/Hide Word Count in step with every tab.
      onWordCountChange: (visible) => {
        postToSwift({ type: 'wordCount', visible });
      },
      // The user's own comments; agents sign theirs themselves.
      comments: { author: options?.author?.trim() || DEFAULT_COMMENT_AUTHOR },
      onEdit: (content) => {
        postToSwift({ type: 'save', content });
      },
      onOpenLink: (url) => {
        postToSwift({ type: 'openLink', url });
      },
      onPasteImage: (image) => {
        if (image.type === 'data') {
          postToSwift({ type: 'pasteImage', imageData: image.data, filename: image.filename });
        } else {
          postToSwift({ type: 'pasteImagePath', sourcePath: image.path });
        }
      },
      rail: {
        font: options?.font ?? 'system',
        onFontChange: (font: DocumentFont) => postToSwift({ type: 'font', font }),
        peek: true,
        // Swift keeps Source view across a reload and checks View > Source while it is on.
        source: options?.source === true,
        onSourceViewChange: (on) => postToSwift({ type: 'sourceView', on }),
      },
      // Stamp, the changes view and the history panel, fed by Swift's git and checkpoints.
      extensions: [changes(history), emptyListItemReporter],
    });
    requestAnimationFrame(() => editor?.view.focus());
  },

  updateFromDisk(content: string, baseUri?: string): void {
    if (editor) {
      editor.updateContent(content, baseUri, { mark: true });
    }
  },

  insertImage(path: string): void {
    editor?.insertImage(path);
  },

  flushEdits(): string | null {
    // A table cell keeps its draft in contenteditable until it is committed.
    // Native Save/Close/Quit can arrive without a browser blur event.
    return editor ? editor.flushEdits() : null;
  },

  toggleWordCount(): void {
    editor?.toggleWordCount();
  },

  runRail(id: string): void {
    editor?.runRail(id);
  },

  historyChanged(): void {
    history?.notify();
  },

  indentListItem(): boolean {
    return editor ? indentListItem(editor.view) : false;
  },
};
