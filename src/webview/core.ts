/**
 * Shared editor core — used by both VS Code webview and Marker Mac app.
 * Creates a CodeMirror 6 editor with all WYSIWYG decorations and returns
 * a handle for updating content and destroying the editor.
 */
import {
  Compartment,
  EditorState,
  EditorSelection,
  Prec,
  StateEffect,
  Transaction,
  type Extension,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, keymap, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { searchKeymap } from '@codemirror/search';
import { markerSearch, markerSearchKeymap } from './search-panel';
import { markdown, markdownKeymap } from '@codemirror/lang-markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { GFM } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import { Highlight } from './highlight-extension';
import { codeLanguages, codeHighlighting } from './code-highlight';
import { wysiwygDecorations } from './decorations/index';
import { typingBoldField } from './decorations/inline';
import { tableDecorationField, tableInteraction, focusedCellField, commitTableCellDraft } from './decorations/tables';
import { mathDisplayField } from './decorations/math';
import { mermaidDecorationField } from './decorations/mermaid';
import { footnoteDecorationField, footnoteNavigation } from './decorations/footnotes';
import { frontmatterBox, getFrontmatterRange } from './decorations/frontmatter';
import { baseUriField, setBaseUri, imageMode, type ImageLoader, type ImageMode } from './decorations/links';
import { checkboxClickHandler } from './decorations/lists';
import { formattingKeymap, cmdClickExtension, inlineSelectionRange } from './commands';
import { selectionLook } from './selection-layer';
import { computeLineChanges } from './diff';
import { contentsInRail, tableOfContents, tocMinHeadings } from './toc';
import { wordCount, toggleWordCount, wordCountRailItem } from './word-count';
import { rail } from './rail';
import { getRail, railItems } from './rail-api';
import { documentFontChoice, setDocumentFont, toggleFontPicker, type DocumentFont } from './font';
import { createLinkPopup, type OpenLinkHandler } from './link-popup';
import {
  addChangeMarks,
  changeMarkRegions,
  changeMarks,
  clearChangeMarks,
  externalChange,
  nextChange,
  scrollToRegion,
  setConflictRegions,
  type MarkKind,
} from './change-marks';
import { revealSyntaxMode, type RevealSyntax } from './reveal';
import { holdScrollDuringUpdates } from './scroll-guard';
import { comments, commentsRail, hiddenRanges, parseComments, type CommentsOptions } from './comments/index';
import { COMMENTS_MIME } from './comments/clipboard';
import { markerCommentSyntax } from './comments/syntax';
import { listPaste, listPasteTransaction } from './list-paste';
import { renderedOnly, sourceView } from './source-view';

export type { DocumentFont };

/** Marker.app's side rail (see rail.ts). */
export interface RailOptions {
  /** This document's font when it opens (default 'system'). */
  font?: DocumentFont;
  /** Hears the user choosing a font for this document, to store it with the file. */
  onFontChange?(font: DocumentFont): void;
  /** Shows the rail for a moment when the document opens (default true). */
  peek?: boolean;
  /** Opens in Source view, the raw file (the host keeping it across a reload). */
  source?: boolean;
  /** Hears every switch between Source view and the rendered document. */
  onSourceViewChange?(on: boolean): void;
}

export type PasteImageInfo =
  | { type: 'data'; data: string; filename: string }
  | { type: 'path'; path: string };

export interface EditorConfig {
  parent: HTMLElement;
  content: string;
  /** The user's own edits only; never external updates. */
  onEdit: (content: string) => void;
  /** Every link activation. The editor never navigates by itself. */
  onOpenLink: OpenLinkHandler;
  onPasteImage?: (image: PasteImageInfo) => void;
  baseUri?: string;
  /**
   * How images render (default 'url'). A loader is asked at most once per
   * source while it keeps succeeding; null or a failure is retried on the
   * next rendering.
   */
  images?: ImageMode;
  /**
   * Marker's contents outline (default true). `{minHeadings}` shows it only
   * for documents with at least that many H1/H2 headings (default 2).
   */
  contents?: boolean | { minHeadings?: number };
  /** The Option+Shift+W word count pill (default true). */
  wordCount?: boolean;
  /** Hears the pill being shown or hidden, including from another tab. */
  onWordCountChange?: (visible: boolean) => void;
  /** Mark the lines external updates change (default false). */
  changeMarks?: boolean;
  /** Hears the change-mark count whenever marks are added or it changes. */
  onChangeMarks?: (count: number) => void;
  readOnly?: boolean;
  /**
   * When Markdown syntax shows at the caret: 'always' (default), or
   * 'focused', where an editor without focus renders fully.
   */
  revealSyntax?: RevealSyntax;
  /**
   * Google Docs style comments kept in the Markdown file (default off). The
   * author is the name written on this editor's comments.
   */
  comments?: CommentsOptions | false;
  /**
   * The side rail in the left margin (default off): Contents, Comments and
   * Word count move into it, with a Font button, and features add their own
   * buttons and panels through `railItems`/`railPanels` (rail-api.ts).
   */
  rail?: RailOptions | false;
  /** Host additions such as a placeholder or content attributes. */
  extensions?: Extension;
}

export interface UpdateOptions {
  /** With change marking on, mark every changed region. */
  mark?: boolean;
}

export interface EditorHandle {
  view: EditorView;
  /**
   * Applies external text as a minimal line-level change, kept out of undo
   * history, with the caret's screen position held. Returns the number of
   * changed regions (0 when nothing changed).
   */
  updateContent(content: string, baseUri?: string, options?: UpdateOptions): number;
  insertImage(relativePath: string): void;
  /** Commits a table cell still being typed in, then returns the document. */
  flushEdits(): string;
  changeMarkCount(): number;
  clearChangeMarks(): void;
  /** Scrolls to and flashes the next marked region; false when there is none. */
  nextChange(): boolean;
  /**
   * Replaces the conflict marks with the lines these document offsets cover
   * (an empty list clears them); returns how many are drawn. Only 'conflict'.
   */
  markRegions(regions: readonly { from: number; to: number }[], kind: 'conflict'): number;
  /** Scrolls to and flashes one mark, by index in document order; false if none. */
  scrollToRegion(index: number, kind: MarkKind): boolean;
  setReadOnly(readOnly: boolean): void;
  /** Shows or hides the word count pill (does nothing with `wordCount: false`). */
  toggleWordCount(): void;
  /** Runs a rail button as if clicked (menu commands: 'stamp', 'changes'); nothing without the rail. */
  runRail(id: string): void;
  /** Sets the document's font without reporting it to onFontChange; nothing without the rail. */
  setFont(font: DocumentFont): void;
  destroy(): void;
}

interface ClipboardImage {
  file: File;
  type: string;
}

// Theme using CSS variables (works in VS Code via --vscode-* and in
// Marker via the same variable names set in macos/index.html)
const editorTheme = EditorView.theme({
  '&': {
    height: '100vh',
    fontSize: 'var(--vscode-editor-font-size, 18px)',
  },
  '.cm-content': {
    maxWidth: '800px',
    margin: '0 auto',
    padding: '2rem 1rem',
    fontFamily: 'var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--vscode-editorCursor-foreground, #d4d4d4)',
  },
  // Unfocused selection dims so the user can tell where focus actually is
  // (e.g. while a table cell or the search panel holds it).
  '.cm-selectionBackground': {
    backgroundColor: 'var(--vscode-editor-inactiveSelectionBackground, rgba(38, 79, 120, 0.25)) !important',
  },
  '&.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--vscode-editor-selectionBackground, rgba(38, 79, 120, 0.5)) !important',
  },
  '.cm-gutters': {
    display: 'none',
  },
});

function getBaseFontSize(): number {
  const cssVal = getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-font-size');
  return parseInt(cssVal, 10) || 18;
}

function findClipboardImage(clipboard: DataTransfer): ClipboardImage | null {
  for (let i = 0; i < clipboard.items.length; i++) {
    const item = clipboard.items[i];
    if (!item.type.startsWith('image/')) {
      continue;
    }

    const file = item.getAsFile();
    if (file) {
      return { file, type: item.type };
    }
  }

  for (let i = 0; i < clipboard.files.length; i++) {
    const file = clipboard.files[i];
    if (file.type.startsWith('image/')) {
      return { file, type: file.type };
    }
  }

  return null;
}

function formatPasteTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const pad3 = (value: number): string => String(value).padStart(3, '0');
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  // Include milliseconds so two pastes within the same second get distinct
  // filenames (otherwise the second overwrites the first on disk).
  return `${day}-${time}-${pad3(date.getMilliseconds())}`;
}

export function createPasteFilename(imageType: string): string {
  const subtype = (imageType.split('/')[1] || 'png').toLowerCase();
  // Strip any structured-syntax suffix (e.g. "svg+xml" → "svg") so the
  // extension is a real file extension, and normalize jpeg → jpg.
  const base = subtype.split('+')[0];
  const extension = base === 'jpeg' ? 'jpg' : base;
  return `paste-${formatPasteTimestamp(new Date())}.${extension}`;
}

function isImagePath(text: string): boolean {
  // One path, not several lines that happen to start and end like one.
  if (/[\r\n]/.test(text)) return false;
  const hasImageExtension = /\.(png|jpe?g|gif|svg|webp|bmp|tiff?)$/i.test(text);
  const isLocalPath = /^[\/~]/.test(text) || /^file:\/\//i.test(text);
  return hasImageExtension && isLocalPath;
}

/** Whether the main selection starts inside code, where a pasted path is text. */
function selectionInCode(state: EditorState): boolean {
  const { from } = state.selection.main;
  const tree = ensureSyntaxTree(state, from, 50) ?? syntaxTree(state);
  let inCode = false;
  tree.iterate({
    from, to: from,
    enter(node) {
      if (inCode) return false;
      if (/^(InlineCode|FencedCode|CodeBlock)$/.test(node.name) && node.from < from && from < node.to) inCode = true;
    },
  });
  return inCode;
}

/** True when the pasted text is a single bare http(s) URL (after trimming). */
export function isBareUrl(text: string): boolean {
  return /^https?:\/\/\S+$/.test(text.trim());
}

// Node types where wrapping the selection in [text](url) would corrupt or
// double-wrap existing syntax: code (inline, fenced, indented) and existing
// links/images/autolinks (GFM autolinks parse as bare `URL` nodes).
const linkWrapBlockedNode = /^(InlineCode|CodeText|CodeBlock|FencedCode|CodeMark|Link|Image|Autolink|URL)$/;

/**
 * True when pasting `pasted` should wrap the main selection as a markdown
 * link: the pasted text is a bare URL, the selection is non-empty, and the
 * selection does not overlap code or an existing link/image.
 */
export function shouldWrapSelectionAsLink(state: EditorState, pasted: string): boolean {
  const { from, to } = inlineSelectionRange(state);
  if (from === to || !isBareUrl(pasted)) {
    return false;
  }

  // CommonMark link labels may not contain blank lines — wrapping a
  // selection that spans one renders as broken literal text.
  if (/\n[ \t]*\n/.test(state.sliceDoc(from, to))) {
    return false;
  }

  // Wrapping a YAML value inside frontmatter would corrupt the block
  // ([value](url) is not YAML). Strict overlap, matching the node check
  // below — a selection merely touching the block boundary is fine.
  const fm = getFrontmatterRange(state);
  if (fm && from < fm.to && to > fm.from) {
    return false;
  }

  // The background parser may not have reached the selection in a long
  // document yet — give it a moment before falling back to the partial tree.
  const tree = ensureSyntaxTree(state, to, 50) ?? syntaxTree(state);
  let blocked = false;
  tree.iterate({
    from,
    to,
    enter(node) {
      // iterate() also visits nodes merely touching the range boundary, so
      // require a real overlap before blocking (a selection ending exactly
      // where a link starts is fine to wrap).
      if (linkWrapBlockedNode.test(node.name) && node.from < to && node.to > from) {
        blocked = true;
        return false;
      }
    },
  });
  return !blocked;
}

/** Percent-encode parens when they would break a CommonMark link destination. */
export function encodeLinkDestination(url: string): string {
  let depth = 0;
  for (const ch of url) {
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) break;
  }
  if (depth === 0) return url; // balanced (e.g. Wikipedia _(disambiguation)) — keep readable
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/** Builds the transaction that replaces the main selection with `[selection](url)`. */
export function wrapSelectionWithLink(state: EditorState, url: string): TransactionSpec {
  // A triple-clicked line's line break stays outside the link.
  const { from, to } = inlineSelectionRange(state);
  const insert = `[${state.sliceDoc(from, to)}](${encodeLinkDestination(url)})`;
  return {
    changes: { from, to, insert },
    // Caret lands after the closing paren so typing continues past the link.
    selection: EditorSelection.cursor(from + insert.length),
    userEvent: 'input.paste',
  };
}

/**
 * Paste handling, in precedence order: clipboard image > image file path
 * (both only when the host provides onPasteImage) > bare URL over a
 * non-empty selection (wraps it as a markdown link) > list lines (merged
 * into the list they land in) > default paste.
 */
function createPasteHandler(onPasteImage?: (image: PasteImageInfo) => void): Extension {
  return EditorView.domEventHandlers({
    paste(event, view): boolean {
      const clipboard = event.clipboardData;
      if (!clipboard) {
        return false;
      }

      if (onPasteImage) {
        const image = findClipboardImage(clipboard);
        if (image) {
          event.preventDefault();
          const reader = new FileReader();
          reader.onload = (): void => {
            const base64 = (reader.result as string).split(',')[1];
            onPasteImage({ type: 'data', data: base64, filename: createPasteFilename(image.type) });
          };
          reader.readAsDataURL(image.file);
          return true;
        }
      }

      const raw = clipboard.getData('text/plain');
      const text = raw?.trim();
      if (!text) {
        return false;
      }

      if (onPasteImage && isImagePath(text) && !selectionInCode(view.state)) {
        event.preventDefault();
        onPasteImage({ type: 'path', path: text });
        return true;
      }

      if (shouldWrapSelectionAsLink(view.state, text)) {
        event.preventDefault();
        view.dispatch(wrapSelectionWithLink(view.state, text));
        return true;
      }

      // List lines merge into the list they land in (list-paste.ts). A
      // Marker comment clip goes to commentClipboard, which does the same.
      const list = clipboard.getData(COMMENTS_MIME) ? null : listPasteTransaction(view.state, raw);
      if (list) {
        event.preventDefault();
        view.dispatch(list);
        return true;
      }

      return false;
    },
  });
}

interface CursorLinePosition {
  line: number;
  top: number;
}

function getCursorTop(view: EditorView): number | null {
  try {
    return view.coordsAtPos(view.state.selection.main.head)?.top ?? null;
  } catch {
    return null;
  }
}

function getCursorLinePosition(view: EditorView): CursorLinePosition | null {
  try {
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    // Anchor the paragraph, not the caret: typing or deleting across a soft
    // wrap legitimately moves the caret by a visual row without moving text above.
    const coords = view.coordsAtPos(line.from);
    if (!coords) {
      return null;
    }

    return {
      line: line.number,
      top: coords.top,
    };
  } catch {
    return null;
  }
}

function compensateScrollDrift(view: EditorView, beforeTop: number, afterTop: number): void {
  const drift = afterTop - beforeTop;
  if (Math.abs(drift) > 1) {
    view.scrollDOM.scrollTop += drift;
  }
}

/** One request per image source and editor; failures may be retried. */
function cachingImageLoader(load: ImageLoader): ImageLoader {
  const cache = new Map<string, Promise<string | null>>();
  return (src) => {
    let pending = cache.get(src);
    if (!pending) {
      pending = Promise.resolve().then(() => load(src)).then(url => url || null);
      cache.set(src, pending);
      pending.then(url => { if (!url) cache.delete(src); }, () => cache.delete(src));
    }
    return pending;
  };
}

function readOnlyState(readOnly: boolean): Extension {
  return readOnly
    ? [EditorState.readOnly.of(true), EditorView.editorAttributes.of({ class: 'cm-md-readonly' })]
    : [];
}

/**
 * Read-only blocks every document change except external updates, including
 * widget gestures (checkboxes, table cells) that dispatch directly.
 */
const readOnlyGuard = EditorState.changeFilter.of(tr =>
  !tr.startState.readOnly || tr.annotation(externalChange) === true);

/**
 * CodeMirror's default keymap without Alt+Up/Down (move line up/down), which
 * Duncan never uses (2026-10-31); Option+Up/Down fall through to the native
 * move by paragraph.
 */
const markerDefaultKeymap = defaultKeymap.filter(
  binding => binding.key !== 'Alt-ArrowUp' && binding.key !== 'Alt-ArrowDown');

/**
 * Where typing should start in a freshly opened document: after its YAML front
 * matter, if any. A caret at 0 sits before the opening `---`, so the first
 * Enter, keystroke or pasted image broke the front matter.
 */
function bodyStart(state: EditorState): number {
  const frontmatter = getFrontmatterRange(state);
  if (!frontmatter) return 0;
  return Math.min(state.doc.length, frontmatter.to + 1);
}

// The quote markers (and any list indent between them) leading a line.
const QUOTE_PREFIX = /^(?:[ \t]*>)+[ \t]*/;

function inQuotedCode(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  let code = false;
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') code = true;
    else if (node.name === 'Blockquote' && code) return true;
  }
  return false;
}

/**
 * Enter in a code block inside a blockquote. The Markdown continuation leaves
 * code alone and a plain newline drops the `>`, which ends the quote and its
 * code block there (the closing fence then opens a new one), so the new line
 * carries the quote markers of the line it was split from.
 */
function insertNewlineInQuotedCode(view: EditorView): boolean {
  const { state } = view;
  if (!inQuotedCode(state, state.selection.main.head)) return false;
  view.dispatch(state.changeByRange(range => {
    const line = state.doc.lineAt(range.from);
    const before = line.text.slice(0, range.from - line.from);
    const prefix = inQuotedCode(state, range.from) ? QUOTE_PREFIX.exec(before)?.[0] ?? '' : '';
    const insert = `\n${prefix}`;
    return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + insert.length) };
  }), { scrollIntoView: true, userEvent: 'input' });
  return true;
}

function contentsOutline(contents: EditorConfig['contents']): Extension {
  if (contents === false) return [];
  const min = typeof contents === 'object' && contents !== null ? Number(contents.minHeadings) : NaN;
  return Number.isInteger(min) && min >= 1 ? [tableOfContents, tocMinHeadings.of(min)] : tableOfContents;
}

/** The side rail and the built-in features it hosts; nothing when it is off. */
function sideRail(config: EditorConfig): Extension {
  const options = config.rail;
  if (!options) return [];
  return [
    rail({ peek: options.peek }),
    config.contents === false ? [] : contentsInRail,
    config.comments ? commentsRail : [],
    config.wordCount === false ? [] : railItems.of(wordCountRailItem),
    sourceView({ source: options.source, onChange: options.onSourceViewChange }),
    documentFontChoice({ font: options.font, onFontChange: options.onFontChange }),
  ];
}

export function createEditor(config: EditorConfig): EditorHandle {
  let lastSentContent: string | null = null;
  const readOnly = new Compartment();
  const textSize = new Compartment();
  const images = config.images ?? 'url';

  // Font size adjustment (used by the keymap below)
  function adjustFontSize(editorView: EditorView, delta: number): void {
    fontSizePx = Math.max(8, Math.min(40, fontSizePx + delta));
    const baseSize = getBaseFontSize();
    const maxWidth = Math.max(400, Math.min(1600, 800 + (fontSizePx - baseSize) * 40));
    editorView.contentDOM.style.maxWidth = `${maxWidth}px`;
    // A theme change tells CodeMirror to remeasure glyphs and line heights.
    editorView.dispatch({ effects: textSize.reconfigure(EditorView.theme({
      '&': { '--vscode-editor-font-size': `${fontSizePx}px` },
    })) });
  }

  const fontSizeKeymap = keymap.of([
    { key: 'Alt-Mod-=', run: (v) => { adjustFontSize(v, 1); return true; } },
    { key: 'Alt-Mod-+', run: (v) => { adjustFontSize(v, 1); return true; } },
    { key: 'Alt-Mod--', run: (v) => { adjustFontSize(v, -1); return true; } },
  ]);

  // Paste handler: images/paths (when the host supports them) and
  // URL-over-selection link wrapping.
  const pasteHandler = createPasteHandler(config.onPasteImage);
  const links = createLinkPopup(config.onOpenLink);
  // With the rail, Source view can take the rendering away (source-view.ts).
  const startInSource = !!config.rail && config.rail.source === true;
  const rendered = config.rail ? (ext: Extension) => renderedOnly(ext, startInSource) : (ext: Extension) => ext;

  const state = EditorState.create({
    doc: config.content,
    selection: EditorSelection.cursor(bodyStart(EditorState.create({ doc: config.content }))),
    extensions: [
      editorTheme,
      EditorView.lineWrapping,
      history(),
      drawSelection(),
      // Draws the selection clipped to the text column (in place of
      // drawSelection's own rectangles); triple click selects a paragraph.
      selectionLook,
      // Without this facet the state collapses any multi-range selection to its
      // main range, which silently disabled every multi-cursor command already
      // bound below: Cmd+D (selectNextOccurrence), Cmd+Shift+L
      // (selectSelectionMatches) and the find bar's Alt+Enter select-all.
      // Marker reveal still follows the main cursor (most decorations read
      // selection.main); lists and footnotes already reveal per range.
      EditorState.allowMultipleSelections.of(true),
      // No highlightActiveLine(): its line tint paints over drawSelection's
      // behind-content layer, visibly dimming the selection on the caret line.
      // No highlightSelectionMatches() either (Duncan, 15 Nov 2026): it
      // redrew every line holding a match on each drag step.
      // Cmd+F: the custom find bar (floating, match counter, disclosed replace)
      // in place of @codemirror/search's stock bottom-docked panel.
      markerSearch(),
      fontSizeKeymap,
      textSize.of([]),
      formattingKeymap,
      // Markdown continuation: Enter continues lists/quotes/tasks, Backspace
      // just after a list/quote marker deletes a level of markup. Prec.high
      // so these run before defaultKeymap's insertNewline/deleteCharBackward.
      Prec.high(keymap.of([{ key: 'Enter', run: insertNewlineInQuotedCode }, ...markdownKeymap])),
      keymap.of([...markerSearchKeymap, ...searchKeymap, ...markerDefaultKeymap, ...historyKeymap]),
      // addKeymap/pasteURLAsLink off: both are wired explicitly here instead
      // (the keymap above; URL paste in createPasteHandler with stricter URL
      // matching, whitespace trimming, and caret-after-link placement).
      markdown({ extensions: [GFM, Highlight, markerCommentSyntax], codeLanguages, addKeymap: false, pasteURLAsLink: false }),
      codeHighlighting,
      baseUriField,
      revealSyntaxMode(config.revealSyntax === 'focused' ? 'focused' : 'always'),
      // WebKit can scroll the editor while a redraw rewrites lines near the
      // selection (drag selections, click releases); put it back before paint.
      holdScrollDuringUpdates,
      imageMode.of(typeof images === 'function' ? cachingImageLoader(images) : images),
      rendered([
        typingBoldField,
        wysiwygDecorations,
        frontmatterBox,
        focusedCellField,
        tableDecorationField,
        tableInteraction({ onOpenLink: config.onOpenLink, onLinkClick: links.openAt }),
        mathDisplayField,
        mermaidDecorationField,
        footnoteDecorationField,
        footnoteNavigation,
      ]),
      contentsOutline(config.contents),
      config.wordCount === false ? [] : wordCount(config.onWordCountChange),
      rendered(links.extension),
      cmdClickExtension(config.onOpenLink),
      rendered(checkboxClickHandler),
      pasteHandler,
      listPaste(),
      readOnly.of(readOnlyState(config.readOnly === true)),
      readOnlyGuard,
      // Always installed so hosts can draw conflict marks; change marks are
      // only added by updateContent when config.changeMarks is on.
      changeMarks(config.onChangeMarks),
      config.comments ? comments(config.comments, rendered) : [],
      sideRail(config),
      config.extensions ?? [],
      EditorView.updateListener.of((update) => {
        if (update.transactions.some(tr => tr.docChanged && !tr.annotation(externalChange))) {
          const content = update.state.doc.toString();
          lastSentContent = content;
          config.onEdit(content);
        }
      }),
    ],
  });

  const view = new EditorView({ state, parent: config.parent });
  let fontSizePx = getBaseFontSize();

  // WebKit (Marker's WKWebView) auto-scrolls contenteditable containers to
  // "reveal" the caret on every input, even when the caret is already visible.
  // Stabilize document-changing edits only. Selection-only pointer drags must
  // be left alone, otherwise selecting upward through a soft-wrapped paragraph
  // gets mistaken for cursor drift and scrolls the editor away from the pointer.
  const origDispatch = view.dispatch.bind(view);
  (view as EditorView & { dispatch: (...args: unknown[]) => void }).dispatch = (...args: unknown[]) => {
    const beforeDoc = view.state.doc;
    const beforeCursor = getCursorLinePosition(view);

    (origDispatch as (...a: unknown[]) => void)(...args);

    if (beforeDoc.eq(view.state.doc) || !beforeCursor) {
      return;
    }

    const afterCursor = getCursorLinePosition(view);
    if (afterCursor && afterCursor.line === beforeCursor.line) {
      compensateScrollDrift(view, beforeCursor.top, afterCursor.top);
    }
  };

  // Set initial baseUri if provided
  if (config.baseUri) {
    view.dispatch({ effects: setBaseUri.of(config.baseUri) });
  }

  function updateContent(content: string, baseUri?: string, options: UpdateOptions = {}): number {
    // Normalize line endings the way CodeMirror splits lines.
    const incomingContent = content.replace(/\r\n?/g, '\n');
    const currentContent = view.state.doc.toString();
    const effects: StateEffect<unknown>[] = [];

    if (baseUri && baseUri !== view.state.field(baseUriField, false)) {
      effects.push(setBaseUri.of(baseUri));
    }

    if (incomingContent !== currentContent) {
      // Skip echoed updates (host bouncing our own edit back)
      if (incomingContent === lastSentContent) {
        lastSentContent = null;
        if (effects.length) {
          view.dispatch({ effects });
        }
        return 0;
      }

      // One change per run of differing lines, so the caret, widgets and
      // marks between runs stay where they are.
      const { changes, regions: allRegions } = computeLineChanges(currentContent, incomingContent);
      // A reply or a resolve changes only the hidden comment block; its
      // thread shows the news, not a change mark on the line above it.
      const hidden = config.comments ? hiddenRanges(parseComments(incomingContent)).filter(r => r.to > r.from) : [];
      const regions = hidden.length
        ? allRegions.filter(region => !hidden.some(h => region.from >= h.from && region.to <= h.to))
        : allRegions;
      if (options.mark && config.changeMarks) effects.push(addChangeMarks.of(regions));

      // Anchor on cursor so it stays at the same screen Y after the edit.
      const cursorScreenY = getCursorTop(view);

      view.dispatch({
        changes,
        effects,
        annotations: [Transaction.addToHistory.of(false), externalChange.of(true)],
      });

      // The document now reflects this external content, so our previously-sent
      // content is stale. Clear the echo token; otherwise a later legitimate
      // external change that happens to equal the old sent value would be
      // wrongly swallowed as an "echo".
      lastSentContent = null;

      if (cursorScreenY !== null) {
        const newCursorScreenY = getCursorTop(view);
        if (newCursorScreenY !== null) {
          compensateScrollDrift(view, cursorScreenY, newCursorScreenY);
        }
      }
      return regions.length;
    } else if (effects.length) {
      view.dispatch({ effects });
    }
    return 0;
  }

  function insertImage(relativePath: string): void {
    // Never inside or before YAML front matter: that would break it.
    const frontmatter = getFrontmatterRange(view.state);
    const caret = view.state.selection.main.head;
    const pos = frontmatter && caret <= frontmatter.to ? frontmatter.to : caret;
    // Host paths are raw filenames. Spaces, #, % and parentheses otherwise
    // break the Markdown destination or resolve to a different file URL.
    const destination = relativePath.split('/').map(part =>
      encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')
    ).join('/');
    const insert = `\n![](${destination})\n`;
    view.dispatch({
      changes: { from: pos, insert },
      // Place the caret after the inserted image so typing continues below it,
      // rather than leaving it before the image (a pure insert maps the caret
      // to `pos`, i.e. in front of the new text).
      selection: { anchor: pos + insert.length },
    });
  }

  function flushEdits(): string {
    commitTableCellDraft(view);
    return view.state.doc.toString();
  }

  function setReadOnly(value: boolean): void {
    view.dispatch({ effects: readOnly.reconfigure(readOnlyState(value)) });
  }

  function destroy(): void {
    view.destroy();
  }

  return {
    view,
    updateContent,
    insertImage,
    flushEdits,
    changeMarkCount: () => changeMarkRegions(view.state).length,
    clearChangeMarks: () => clearChangeMarks(view),
    nextChange: () => nextChange(view),
    markRegions: (regions, kind) =>
      kind === 'conflict' && Array.isArray(regions) ? setConflictRegions(view, regions) : 0,
    scrollToRegion: (index, kind) =>
      (kind === 'change' || kind === 'conflict') && scrollToRegion(view, index, kind),
    setReadOnly,
    toggleWordCount: () => toggleWordCount(view),
    // A menu command is the keyboard's: the font picker takes it, as ⌘T does.
    runRail: (id) => { if (id === 'font') toggleFontPicker(view); else getRail(view)?.run(id); },
    setFont: (font) => setDocumentFont(view, font),
    destroy,
  };
}
