/**
 * Word count: Option+Shift+W shows a quiet pill in the reading pane's
 * bottom-left corner with the document's words and reading time, or the
 * selected words out of the total. It counts the main text a reader sees:
 * Markdown syntax, link and image destinations, front matter, comments,
 * footnotes and code blocks are left out, and each equation counts as one
 * word. The choice to show it is shared by every Marker tab and survives
 * relaunches.
 */
import { EditorState, Facet, Prec, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, ViewUpdate, keymap } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { findFootnoteDefinitionRanges } from './decorations/footnotes';
import { getFrontmatterRange } from './decorations/frontmatter';
import { findMathSpans } from './decorations/math';
import { getRail, type RailItem } from './rail-api';

/** Source the reader does not see as written, and what stands in for it. */
export interface Substitution {
  from: number;
  to: number;
  text: string;
}

export interface TextStats {
  words: number;
  characters: number;
}

const FULL_PARSE_TIMEOUT_MS = 100;
// Brysbaert (2019): adults read English non-fiction silently at ~238 wpm.
const WORDS_PER_MINUTE = 238;
// While typing, recount at most this often; selection changes show at once.
const TYPING_THROTTLE_MS = 150;
// ...and in very long documents (~50ms a count at 100k words) give counting
// at most an eighth of the main thread, so keystrokes never queue behind it.
const MAX_COUNTING_SHARE = 1 / 8;
const STORAGE_KEY = 'marker.wordCount';
const W_KEY_CODE = 87;

// Whole nodes a reader never sees as text.
const HIDDEN_NODES = new Set([
  'FencedCode', 'CodeBlock', 'Image', 'Comment', 'CommentBlock',
  'LinkReference', 'HTMLTag', 'LinkTitle', 'LinkLabel',
]);
// Block syntax: stands between words, so a space replaces it (`|a|b|`).
// A rule renders as a line and a hard break (`\` or two spaces) as a break.
const BLOCK_MARKS = new Set([
  'HeaderMark', 'ListMark', 'QuoteMark', 'TaskMarker', 'TableDelimiter', 'HorizontalRule', 'HardBreak',
]);
// Inline syntax can sit inside a word (`un**believ**able`), so it is dropped.
const INLINE_MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'HighlightMark', 'LinkMark', 'CodeMark']);
// `[^1]` renders as a superscript number; Lezer parses it as a Link.
const FOOTNOTE_REFERENCE = /^\[\^[^\]\s]+\]$/;
const SPACE_ENTITY = /^&(nbsp|ensp|emsp|thinsp|#160|#x0*a0);$/i;
const HTML_IN_BLOCK = /<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>/g;
const WORDLIKE = /[\p{L}\p{N}]/u;

/**
 * Every stretch of source that reads differently from how it is written,
 * sorted and non-overlapping (an outer stretch wins over anything inside it).
 */
export function hiddenText(state: EditorState): Substitution[] {
  const subs: Substitution[] = [];
  const frontmatter = getFrontmatterRange(state);
  if (frontmatter) subs.push({ from: frontmatter.from, to: frontmatter.to, text: ' ' });
  // Footnotes are asides, like comments: the count is the main text.
  for (const note of findFootnoteDefinitionRanges(state)) subs.push({ from: note.from, to: note.to, text: ' ' });

  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);
  tree.iterate({
    enter(node) {
      const { name, from, to } = node;
      if (
        HIDDEN_NODES.has(name) ||
        (name === 'URL' && node.node.parent?.name === 'Link') ||
        (name === 'Link' && FOOTNOTE_REFERENCE.test(state.sliceDoc(from, to)))
      ) {
        subs.push({ from, to, text: ' ' });
        return false;
      }
      if (BLOCK_MARKS.has(name)) {
        subs.push({ from, to, text: ' ' });
      } else if (INLINE_MARKS.has(name)) {
        subs.push({ from, to, text: '' });
      } else if (name === 'Entity') {
        subs.push({ from, to, text: SPACE_ENTITY.test(state.sliceDoc(from, to)) ? ' ' : '' });
      } else if (name === 'HTMLBlock') {
        // Lezer leaves raw HTML unparsed: drop its tags and comments, keep its text.
        for (const match of state.sliceDoc(from, to).matchAll(HTML_IN_BLOCK)) {
          const start = from + (match.index ?? 0);
          subs.push({ from: start, to: start + match[0].length, text: ' ' });
        }
        return false;
      }
    },
  });

  // One stand-in letter per equation, attached as written: `$x$-axis` is one word.
  for (const span of findMathSpans(state)) subs.push({ from: span.from, to: span.to, text: 'x' });

  subs.sort((a, b) => a.from - b.from || b.to - a.to);
  const kept: Substitution[] = [];
  let end = -1;
  for (const sub of subs) {
    if (sub.from >= end) {
      kept.push(sub);
      end = sub.to;
    }
  }
  return kept;
}

/** The text a reader sees between two document offsets. */
export function visibleText(state: EditorState, subs: readonly Substitution[], from: number, to: number): string {
  // Substitutions never overlap, so their ends are sorted too.
  let lo = 0;
  let hi = subs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (subs[mid].to <= from) lo = mid + 1;
    else hi = mid;
  }

  let text = '';
  let pos = from;
  for (let i = lo; i < subs.length && subs[i].from < to; i++) {
    const sub = subs[i];
    if (sub.from > pos) text += state.sliceDoc(pos, sub.from);
    text += sub.text;
    pos = Math.max(pos, sub.to);
  }
  if (pos < to) text += state.sliceDoc(pos, to);
  return text;
}

export function countWords(text: string): number {
  let words = 0;
  for (const token of text.match(/\S+/g) ?? []) {
    if (WORDLIKE.test(token)) words++;
  }
  return words;
}

/** Characters including single spaces between words, as word processors count. */
export function countCharacters(text: string): number {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const surrogatePairs = collapsed.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0;
  return collapsed.length - surrogatePairs;
}

export function textStats(
  state: EditorState,
  subs: readonly Substitution[],
  ranges: readonly { from: number; to: number }[]
): TextStats {
  const stats = { words: 0, characters: 0 };
  for (const range of ranges) {
    const text = visibleText(state, subs, range.from, range.to);
    stats.words += countWords(text);
    stats.characters += countCharacters(text);
  }
  return stats;
}

export function readingMinutes(words: number): number {
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

/** Option+Shift+W. On macOS Option types a character (`„`), so match the key, not `key`. */
export function isWordCountShortcut(event: KeyboardEvent): boolean {
  if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return false;
  // keyCode follows the layout's letter (W on AZERTY too); code is the QWERTY position.
  return event.keyCode ? event.keyCode === W_KEY_CODE : event.code === 'KeyW';
}

function storedVisible(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

function storeVisible(visible: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, visible ? 'on' : 'off');
  } catch {
    // Storage can be unavailable (some webviews); the toggle still works here.
  }
}

const visibilityListeners = Facet.define<(visible: boolean) => void>();

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgCircle(className: string): SVGCircleElement {
  const circle = document.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('class', className);
  circle.setAttribute('cx', '8');
  circle.setAttribute('cy', '8');
  circle.setAttribute('r', '6');
  circle.setAttribute('pathLength', '100');
  return circle;
}

function appendSpan(parent: HTMLElement, className: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  parent.append(el);
  return el;
}

class WordCountView {
  private el: HTMLDivElement;
  private ringFill: SVGCircleElement;
  private count: HTMLSpanElement;
  private total: HTMLSpanElement;
  private unit: HTMLSpanElement;
  private time: HTMLSpanElement;
  private characters: HTMLSpanElement;
  private visible = false;
  /** The current document's count, until it or its parse tree changes. */
  private counted: { subs: Substitution[]; stats: TextStats } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastCountMs = 0;
  private format = new Intl.NumberFormat();

  constructor(private view: EditorView) {
    this.el = document.createElement('div');
    this.el.className = 'cm-md-wordcount';
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-live', 'off');
    this.el.setAttribute('aria-hidden', 'true');

    const ring = document.createElementNS(SVG_NS, 'svg');
    ring.setAttribute('class', 'cm-md-wordcount-ring');
    ring.setAttribute('viewBox', '0 0 16 16');
    ring.setAttribute('aria-hidden', 'true');
    this.ringFill = svgCircle('cm-md-wordcount-ring-fill');
    ring.append(svgCircle('cm-md-wordcount-ring-track'), this.ringFill);
    this.el.append(ring);

    this.count = appendSpan(this.el, 'cm-md-wordcount-count');
    this.total = appendSpan(this.el, 'cm-md-wordcount-total');
    this.unit = appendSpan(this.el, 'cm-md-wordcount-unit');
    this.time = appendSpan(this.el, 'cm-md-wordcount-detail cm-md-wordcount-time');
    this.characters = appendSpan(this.el, 'cm-md-wordcount-detail cm-md-wordcount-characters');
    view.dom.append(this.el);

    view.dom.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keydown', this.onWindowKeyDown);
    window.addEventListener('storage', this.onStorage);
    window.addEventListener('focus', this.syncWithStorage);
    document.addEventListener('visibilitychange', this.syncWithStorage);
    this.setVisible(storedVisible(), { persist: false, measure: false });
  }

  update(update: ViewUpdate): void {
    const countStale = update.docChanged || syntaxTree(update.state) !== syntaxTree(update.startState);
    if (countStale) this.counted = null;
    if (!this.visible) return;
    if (countStale) {
      this.schedule(Math.max(TYPING_THROTTLE_MS, this.lastCountMs / MAX_COUNTING_SHARE));
    } else if (update.selectionSet) {
      this.schedule(0);
    }
  }

  destroy(): void {
    this.cancel();
    this.view.dom.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keydown', this.onWindowKeyDown);
    window.removeEventListener('storage', this.onStorage);
    window.removeEventListener('focus', this.syncWithStorage);
    document.removeEventListener('visibilitychange', this.syncWithStorage);
    this.el.remove();
  }

  /** Keeps the caret above the pill where the pill overlaps the text column. */
  scrollMargin(): { bottom: number } | null {
    if (!this.visible) return null;
    const pill = this.el.getBoundingClientRect();
    if (pill.right <= this.view.contentDOM.getBoundingClientRect().left) return null;
    return { bottom: this.view.scrollDOM.getBoundingClientRect().bottom - pill.top + 8 };
  }

  toggle(): void {
    this.setVisible(!this.visible);
  }

  get shown(): boolean {
    return this.visible;
  }

  /** Hides the pill; false when it was not showing (so Escape falls through). */
  hide(): boolean {
    if (!this.visible) return false;
    this.setVisible(false);
    return true;
  }

  private setVisible(visible: boolean, { persist = true, measure = true } = {}): void {
    if (persist) storeVisible(visible);
    if (visible === this.visible) return;
    this.visible = visible;
    this.el.classList.toggle('cm-md-wordcount-shown', visible);
    this.el.setAttribute('aria-hidden', String(!visible));
    if (visible) this.render();
    else this.cancel();
    for (const listener of this.view.state.facet(visibilityListeners)) listener(visible);
    if (measure) {
      // The rail's Word count button shows whether the pill is up. (Not while
      // this plugin is being created: the rail would ask for it re-entrantly.)
      getRail(this.view)?.refresh();
      // Showing it adds bottom padding to the content; CodeMirror must remeasure.
      this.view.requestMeasure();
    }
  }

  private schedule(delay: number): void {
    // Throttle, not debounce: steady typing still updates every interval.
    if (this.timer === null) this.timer = setTimeout(() => this.render(), delay);
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private render(): void {
    this.cancel();
    if (!this.visible) return;
    const state = this.view.state;
    const length = state.doc.length;
    if (!this.counted) {
      const start = performance.now();
      const subs = hiddenText(state);
      this.counted = { subs, stats: textStats(state, subs, [{ from: 0, to: length }]) };
      this.lastCountMs = performance.now() - start;
    }
    const { subs, stats: doc } = this.counted;

    const selected = state.selection.ranges.filter(range => !range.empty);
    let selection: TextStats | null = null;
    if (selected.length > 0) {
      const wholeDoc = selected.length === 1 && selected[0].from === 0 && selected[0].to === length;
      selection = wholeDoc ? doc : textStats(state, subs, selected);
    }

    const n = (value: number): string => this.format.format(value);
    const unit = doc.words === 1 ? 'word' : 'words';
    this.el.classList.toggle('cm-md-wordcount-selection', selection !== null);
    this.unit.textContent = unit;

    if (selection) {
      const share = doc.words > 0 ? Math.min(100, (selection.words / doc.words) * 100) : 0;
      this.ringFill.setAttribute('stroke-dasharray', `${share} 100`);
      this.ringFill.classList.toggle('cm-md-wordcount-ring-empty', selection.words === 0);
      this.count.textContent = n(selection.words);
      this.total.textContent = `of ${n(doc.words)}`;
      this.time.textContent = '';
      this.characters.textContent = `${n(selection.characters)} characters`;
      this.el.setAttribute('aria-label', `${n(selection.words)} of ${n(doc.words)} ${unit} selected`);
    } else {
      this.count.textContent = n(doc.words);
      this.total.textContent = '';
      this.time.textContent = doc.words > 0 ? `${readingMinutes(doc.words)} min read` : '';
      this.characters.textContent = `${n(doc.characters)} characters`;
      this.el.setAttribute('aria-label', `${n(doc.words)} ${unit}`);
    }
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!isWordCountShortcut(event)) return;
    // Capture phase, so table cells and the find bar can't swallow it first,
    // and preventDefault so Option+Shift+W doesn't also type `„`.
    event.preventDefault();
    event.stopPropagation();
    this.toggle();
  };

  // Nothing focused (the page body): the shortcut still works.
  private onWindowKeyDown = (event: KeyboardEvent): void => {
    const target = event.target;
    if (target !== document.body && target !== document.documentElement && target !== document) return;
    this.onKeyDown(event);
  };

  // Another tab (its own page) changed the setting.
  private onStorage = (event: StorageEvent): void => {
    if (event.key === STORAGE_KEY) this.setVisible(event.newValue === 'on', { persist: false });
  };

  private syncWithStorage = (): void => {
    this.setVisible(storedVisible(), { persist: false });
  };
}

const wordCountPlugin = ViewPlugin.fromClass(WordCountView, {
  provide: plugin => EditorView.scrollMargins.of(view => view.plugin(plugin)?.scrollMargin() ?? null),
});

/** Shows or hides the pill (a host's menu command); does nothing without the extension. */
export function toggleWordCount(view: EditorView): void {
  view.plugin(wordCountPlugin)?.toggle();
}

/** Whether the pill is showing. */
export function wordCountVisible(view: EditorView): boolean {
  return view.plugin(wordCountPlugin)?.shown ?? false;
}

/** The side rail's Word count button: toggles the pill exactly as Option+Shift+W does. */
export const wordCountRailItem: RailItem = {
  id: 'wordcount',
  label: 'Word count',
  shortcut: '⌥⇧W',
  icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h11M4 11.5h11M4 16h6.5"/><path d="M17.7 12.4a3.1 3.1 0 1 1-3.1 3.1"/></svg>',
  group: 'nav',
  order: 3,
  active: wordCountVisible,
  run: toggleWordCount,
};

/**
 * The word count pill. `onVisibleChange` hears it being shown or hidden,
 * including when another tab changed the shared setting (Marker's menu title).
 */
export function wordCount(onVisibleChange?: (visible: boolean) => void): Extension {
  return [
    wordCountPlugin,
    onVisibleChange ? visibilityListeners.of(onVisibleChange) : [],
    // Lowest precedence: Escape still closes popups, clears multiple cursors and
    // commits table cells first, and only hides the pill when nothing else used it.
    Prec.lowest(keymap.of([{ key: 'Escape', run: view => view.plugin(wordCountPlugin)?.hide() ?? false }])),
  ];
}
