/**
 * Marker's embeddable editor: the same core as Marker.app, packaged for other
 * hosts (Portal's draft pane and note). `npm run build:embed` writes
 * dist/embed/marker-embed.{js,css} and manifest.json; Marker.app ships them in
 * Contents/Resources/embed/ so hosts load the installed editor at runtime.
 *
 * Everything a host used to patch into Marker's source at build time is an
 * option here: images, the contents outline, read-only, change and conflict
 * marks. The global is `MarkerEmbed` ({ apiVersion, revision, create }).
 */
import { EditorView, placeholder as placeholderText } from '@codemirror/view';
import { redo as redoCommand, undo as undoCommand } from '@codemirror/commands';
import { createEditor } from '../webview/core';
import type { ImageLoader } from '../webview/decorations/links';
import type { LinkModifiers } from '../webview/link-popup';
import { runFormat, type FormatAction } from './format';

declare const MARKER_EMBED_REVISION: string;

/** Bumped only for incompatible changes to the API below. */
export const apiVersion = 1;
/** The Marker git revision this bundle was built from. */
export const revision: string = typeof MARKER_EMBED_REVISION === 'string' ? MARKER_EMBED_REVISION : 'unknown';

export type { FormatAction, ImageLoader, LinkModifiers };

export interface MarkerEmbedConfig {
  /** The host element; it gets the class `marker-embed`, which scopes the stylesheet. */
  parent: HTMLElement;
  markdown: string;
  /** The user's own edits only; never create() or updateMarkdown(). */
  onChange?(markdown: string): void;
  /** Every link activation, with the destination as written. The editor never navigates. */
  onLink?(href: string, event: LinkModifiers): void;
  /** The number of change marks, whenever marks are added or the number changes. */
  onChangeMarks?(count: number): void;
  placeholder?: string;
  ariaLabel?: string;
  /** Default true. */
  spellcheck?: boolean;
  /**
   * Marker's contents outline, inside `parent`. Default false. `true` shows it
   * from Marker's default of 2 H1/H2 headings; `{minHeadings}` sets the count.
   */
  contents?: boolean | { minHeadings?: number };
  /** 'text' (default) shows `[Image: alt]` and never fetches; a loader returns a URL to show, or null. */
  images?: 'text' | ImageLoader;
  /** Mark the lines updateMarkdown(…, {mark: true}) changes. Default false. */
  changeMarks?: boolean;
  readOnly?: boolean;
  /**
   * 'focused' (default): without focus the document renders fully, with no
   * Markdown syntax revealed at the caret; focus brings it back. 'always':
   * reveal at the caret regardless, as Marker.app does.
   */
  revealSyntax?: 'always' | 'focused';
  /**
   * Google Docs style comments, kept in the Markdown as hidden HTML comments.
   * Default off; `{author}` turns them on and signs this editor's comments.
   */
  comments?: { author: string };
}

export interface MarkerEmbedHandle {
  getMarkdown(): string;
  flushEdits(): string;
  updateMarkdown(markdown: string, options?: { mark?: boolean }): number;
  changeMarkCount(): number;
  clearChangeMarks(): void;
  nextChange(): boolean;
  /**
   * Persistent conflict marks over the lines these document offsets cover
   * (`to` at the start of a line excludes that line). Mapped through every
   * change, never cleared by a click or edit, replaced by the next call; an
   * empty list clears them. Returns how many are drawn.
   */
  markRegions(regions: Array<{ from: number; to: number }>, kind: 'conflict'): number;
  /** Scrolls to and flashes one mark of a kind, by index in document order. */
  scrollToRegion(index: number, kind: 'change' | 'conflict'): boolean;
  setReadOnly(readOnly: boolean): void;
  setSelection(from: number, to?: number): void;
  focus(): void;
  hasFocus(): boolean;
  undo(): boolean;
  redo(): boolean;
  format(action: FormatAction | string): boolean;
  destroy(): void;
}

/**
 * The line break to hand back: CodeMirror keeps `\n` internally, so a text
 * written consistently with `\r\n` is converted back on the way out. Null when
 * the text has no line break to judge by.
 */
function lineBreakOf(text: string): string | null {
  if (!/[\r\n]/.test(text)) return null;
  const onlyCrlf = !/[\r\n]/.test(text.replace(/\r\n/g, ''));
  return onlyCrlf ? '\r\n' : '\n';
}

export function create(config: MarkerEmbedConfig): MarkerEmbedHandle {
  if (!config || !(config.parent instanceof HTMLElement)) {
    throw new TypeError('MarkerEmbed.create needs a parent element');
  }
  const parent = config.parent;
  const markdown = typeof config.markdown === 'string' ? config.markdown : '';
  let lineBreak = lineBreakOf(markdown) ?? '\n';
  const outward = (text: string): string => (lineBreak === '\n' ? text : text.replace(/\n/g, lineBreak));

  const contentAttributes: Record<string, string> = {
    spellcheck: config.spellcheck === false ? 'false' : 'true',
  };
  if (config.ariaLabel) contentAttributes['aria-label'] = config.ariaLabel;

  parent.classList.add('marker-embed');
  const editor = createEditor({
    parent,
    content: markdown,
    onEdit: text => config.onChange?.(outward(text)),
    onOpenLink: (href, modifiers) => config.onLink?.(href, modifiers),
    images: typeof config.images === 'function' ? config.images : 'text',
    contents: typeof config.contents === 'object' && config.contents !== null
      ? config.contents
      : config.contents === true,
    changeMarks: config.changeMarks === true,
    onChangeMarks: config.onChangeMarks,
    readOnly: config.readOnly === true,
    revealSyntax: config.revealSyntax === 'always' ? 'always' : 'focused',
    comments: config.comments && typeof config.comments.author === 'string' && config.comments.author.trim()
      ? { author: config.comments.author.trim() }
      : false,
    // Hosts own Option+Shift+W (Portal: wrap up the conversation).
    wordCount: false,
    extensions: [
      config.placeholder ? placeholderText(config.placeholder) : [],
      EditorView.contentAttributes.of(contentAttributes),
    ],
  });
  const view = editor.view;
  let destroyed = false;

  const flushEdits = (): string => outward(destroyed ? view.state.doc.toString() : editor.flushEdits());

  return {
    getMarkdown: flushEdits,
    flushEdits,
    updateMarkdown(next, options) {
      if (destroyed || typeof next !== 'string') return 0;
      lineBreak = lineBreakOf(next) ?? lineBreak;
      return editor.updateContent(next, undefined, { mark: options?.mark === true });
    },
    changeMarkCount: () => editor.changeMarkCount(),
    clearChangeMarks() {
      if (!destroyed) editor.clearChangeMarks();
    },
    nextChange: () => !destroyed && editor.nextChange(),
    markRegions: (regions, kind) => (destroyed ? 0 : editor.markRegions(regions, kind)),
    scrollToRegion: (index, kind) => !destroyed && editor.scrollToRegion(index, kind),
    setReadOnly(readOnly) {
      if (destroyed) return;
      // A table cell's typed text is refused once read-only: commit it first.
      if (readOnly === true) editor.flushEdits();
      editor.setReadOnly(readOnly === true);
    },
    setSelection(from, to = from) {
      if (destroyed) return;
      const clamp = (offset: number): number =>
        Math.max(0, Math.min(view.state.doc.length, Math.trunc(offset) || 0));
      view.dispatch({ selection: { anchor: clamp(from), head: clamp(to) }, scrollIntoView: true });
    },
    focus() {
      if (destroyed) return;
      view.requestMeasure();
      view.focus();
    },
    hasFocus: () => !destroyed && parent.contains(document.activeElement),
    undo: () => !destroyed && undoCommand(view),
    redo: () => !destroyed && redoCommand(view),
    format(action) {
      if (destroyed || view.state.readOnly) return false;
      const handled = runFormat(view, action);
      if (handled) view.focus();
      return handled;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      editor.destroy();
      parent.classList.remove('marker-embed');
    },
  };
}
