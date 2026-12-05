/**
 * Custom find/replace bar (Cmd+F), shared by the VS Code webview and Marker.app.
 *
 * Replaces @codemirror/search's stock panel — raw inputs, text buttons and
 * checkbox labels docked across the bottom — with a floating widget in the top
 * right: one compact row holding the find field, a live match counter, chevron
 * navigation and option chips, plus a replace row behind a disclosure.
 *
 * Every action still routes through @codemirror/search's own commands, so the
 * standard bindings (Cmd+G, F3, Escape) keep working: the panel forwards
 * keydowns through `runScopeHandlers(view, event, 'search-panel')` exactly like
 * the stock panel does, and keeps the `main-field` attribute that
 * `openSearchPanel` looks for when it focuses and seeds the query.
 */
import { EditorView, runScopeHandlers, type Command, type Panel, type ViewUpdate } from '@codemirror/view';
import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type SelectionRange,
} from '@codemirror/state';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  selectMatches,
  setSearchQuery,
} from '@codemirror/search';

/**
 * Counting stops here. A one-letter query in a long document would otherwise
 * walk the whole doc on every keystroke, and the cap doubles as the loop guard
 * for patterns that can match empty strings (`.*`).
 */
export const MATCH_COUNT_LIMIT = 999;

export interface MatchCount {
  /** 1-based index of the match Enter lands on; 0 when there is none. */
  index: number;
  total: number;
  /** Counting stopped at MATCH_COUNT_LIMIT — `total` is a lower bound. */
  capped: boolean;
  /** Regular expression that does not compile. */
  invalid: boolean;
}

const EMPTY_COUNT: MatchCount = { index: 0, total: 0, capped: false, invalid: false };

/**
 * Count matches for `query` and work out which one navigation would land on.
 *
 * The current match is the one the selection covers exactly. Otherwise it is
 * the first match at or after the caret — what Enter would select — wrapping to
 * the first match when the caret sits past the last one, mirroring findNext.
 */
export function countMatches(state: EditorState, query: SearchQuery): MatchCount {
  if (!query.search) {
    return EMPTY_COUNT;
  }
  if (!query.valid) {
    return { ...EMPTY_COUNT, invalid: true };
  }

  const selection = state.selection.main;
  let total = 0;
  let selected = 0;
  let upcoming = 0;
  let capped = false;

  try {
    const cursor = query.getCursor(state);
    for (;;) {
      const step = cursor.next();
      if (step.done) {
        break;
      }
      const { from, to } = step.value;
      total += 1;
      if (from === selection.from && to === selection.to) {
        selected = total;
      } else if (!upcoming && from >= selection.from) {
        upcoming = total;
      }
      if (total >= MATCH_COUNT_LIMIT) {
        capped = true;
        break;
      }
    }
  } catch {
    // A pattern @codemirror/search accepted but the RegExp engine rejects.
    return { ...EMPTY_COUNT, invalid: true };
  }

  const index = selected || upcoming || (total ? 1 : 0);
  return { index, total, capped, invalid: false };
}

/**
 * Whether the selection covers a match exactly — @codemirror/search's own test
 * for "there is a current match to replace".
 */
function selectionIsMatch(state: EditorState, query: SearchQuery): boolean {
  const selection = state.selection.main;
  if (selection.empty || !query.valid) {
    return false;
  }
  try {
    const step = query.getCursor(state, selection.from, selection.to).next();
    return !step.done && step.value.from === selection.from && step.value.to === selection.to;
  } catch {
    return false;
  }
}

/** Counter text: '' when idle, otherwise a short status or `index/total`. */
export function formatMatchCount(count: MatchCount, hasQuery: boolean): string {
  if (!hasQuery) {
    return '';
  }
  if (count.invalid) {
    return 'Bad pattern';
  }
  if (!count.total) {
    return 'No results';
  }
  return `${count.index}/${count.total}${count.capped ? '+' : ''}`;
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Whether a floating bar would sit on top of the caret. Both rectangles are in
 * viewport coordinates. Split out from the DOM plumbing because the scroll it
 * drives happens in CodeMirror's rAF measure phase, which neither jsdom nor an
 * off-screen WKWebView runs — so this is where the decision gets tested.
 */
export function caretIsBehindBar(caret: Box, bar: Box): boolean {
  const above = caret.bottom <= bar.top;
  const below = caret.top >= bar.bottom;
  const beside = caret.left >= bar.right || caret.right <= bar.left;
  return !above && !below && !beside;
}

/** Whether the replace row is disclosed. Persists while the panel is closed. */
const setReplaceVisible = StateEffect.define<boolean>();

const replaceVisibleField = StateField.define<boolean>({
  create: () => false,
  update(visible, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setReplaceVisible)) {
        visible = effect.value;
      }
    }
    return visible;
  },
});

export function isReplaceVisible(state: EditorState): boolean {
  return state.field(replaceVisibleField, false) ?? false;
}

/** Open the find bar with the replace row already disclosed (Cmd+Alt+F). */
export const openSearchPanelWithReplace: Command = (view) => {
  if (!view.state.readOnly) {
    view.dispatch({ effects: setReplaceVisible.of(true) });
  }
  return openSearchPanel(view);
};

// 14×14 stroked glyphs, one geometric family, sized in em so they track the
// bar's font size. Hand-rolled because the project has no icon dependency.
const ICON_PATHS = {
  search: ['M6.4 2.1a4.3 4.3 0 1 0 0 8.6 4.3 4.3 0 0 0 0-8.6Z', 'M9.6 9.6 12.2 12.2'],
  up: ['M3.4 8.6 7 5l3.6 3.6'],
  down: ['M3.4 5.4 7 9l3.6-3.6'],
  close: ['M4.1 4.1l5.8 5.8', 'M9.9 4.1l-5.8 5.8'],
  disclosure: ['M5.4 3.4 9 7l-3.6 3.6'],
} as const;

type IconName = keyof typeof ICON_PATHS;

function icon(name: IconName): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('cm-md-find-icon');
  for (const d of ICON_PATHS[name]) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, value);
  }
  return node;
}

function iconButton(name: IconName, className: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = element('button', className, {
    type: 'button',
    'aria-label': label,
    title: label,
  });
  button.append(icon(name));
  button.addEventListener('click', onClick);
  return button;
}

/** The three SearchQuery flags the option chips toggle. */
type SearchOption = 'caseSensitive' | 'wholeWord' | 'regexp';

/** `Aa` / `ab` / `.*` chips. Buttons with aria-pressed, not checkbox labels. */
function optionChip(glyph: string, label: string, onToggle: () => void): HTMLButtonElement {
  const button = element('button', 'cm-md-find-chip', {
    type: 'button',
    'aria-pressed': 'false',
    'aria-label': label,
    title: label,
  });
  button.textContent = glyph;
  button.addEventListener('click', onToggle);
  return button;
}

function textButton(text: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = element('button', 'cm-md-find-text-button', {
    type: 'button',
    title: label,
    'aria-label': label,
  });
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

/**
 * A rounded field wrapping a borderless input, so the icon slot and counter sit
 * inside the same focus ring. Clicking anywhere in the field focuses the input.
 */
function searchField(input: HTMLInputElement, leading?: Node): HTMLDivElement {
  const field = element('div', 'cm-md-find-field');
  const slot = element('span', 'cm-md-find-slot');
  if (leading) {
    slot.append(leading);
  }
  field.append(slot, input);
  field.addEventListener('mousedown', (event) => {
    if (event.target !== input) {
      event.preventDefault();
      input.focus();
    }
  });
  return field;
}

function groupOf(className: string, children: HTMLElement[]): HTMLDivElement {
  const group = element('div', className);
  group.append(...children);
  return group;
}

class MarkerSearchPanel implements Panel {
  readonly dom: HTMLDivElement;
  readonly top = true;

  private query: SearchQuery;
  private readonly findInput: HTMLInputElement;
  private readonly replaceInput: HTMLInputElement;
  private readonly counter: HTMLElement;
  private readonly findField: HTMLElement;
  private readonly prevButton: HTMLButtonElement;
  private readonly nextButton: HTMLButtonElement;
  private readonly chips: { case: HTMLButtonElement; word: HTMLButtonElement; re: HTMLButtonElement };
  private readonly disclosure: HTMLButtonElement | null = null;
  private readonly replaceRow: HTMLElement | null = null;
  private readonly replaceButtons: HTMLButtonElement[] = [];
  private replaceOpen = false;

  constructor(private readonly view: EditorView) {
    // Reads the query openSearchPanel seeded from the selection in the same
    // transaction that installed this panel.
    this.query = getSearchQuery(view.state);
    const commit = () => this.commit();
    // A read-only document gets find only: no disclosure and no replace row.
    const canReplace = !view.state.readOnly;

    this.findInput = element('input', 'cm-md-find-input', {
      type: 'text',
      value: this.query.search,
      placeholder: 'Find',
      'aria-label': 'Find',
      'main-field': 'true',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      // `form=""` keeps the input out of any enclosing form (stock panel does
      // the same) so Enter can never submit a host page.
      form: '',
      title: 'Find (⌘F) · Enter next · ⇧Enter previous · ⌥Enter select all',
    });
    this.findInput.addEventListener('input', commit);
    this.findInput.addEventListener('change', commit);

    this.replaceInput = element('input', 'cm-md-find-input', {
      type: 'text',
      value: this.query.replace,
      placeholder: 'Replace with',
      'aria-label': 'Replace with',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      form: '',
      title: 'Replace (Enter) · ⌥⌘Enter replace all',
    });
    this.replaceInput.addEventListener('input', commit);
    this.replaceInput.addEventListener('change', commit);

    this.counter = element('span', 'cm-md-find-count', {
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    this.findField = searchField(this.findInput, icon('search'));
    this.findField.append(this.counter);

    this.prevButton = iconButton('up', 'cm-md-find-button', 'Previous match (⇧⌘G)', () =>
      findPrevious(this.view),
    );
    this.nextButton = iconButton('down', 'cm-md-find-button', 'Next match (⌘G)', () => findNext(this.view));

    this.chips = {
      case: optionChip('Aa', 'Match case', () => this.toggleOption('caseSensitive')),
      word: optionChip('ab', 'Whole word', () => this.toggleOption('wholeWord')),
      re: optionChip('.*', 'Regular expression', () => this.toggleOption('regexp')),
    };
    this.chips.word.classList.add('cm-md-find-chip-word');

    const findRow = element('div', 'cm-md-find-row');
    if (canReplace) {
      this.disclosure = iconButton('disclosure', 'cm-md-find-disclosure', 'Toggle replace (⌥⌘F)', () =>
        this.setReplaceOpen(!this.replaceOpen, true),
      );
      this.disclosure.setAttribute('aria-expanded', 'false');
      findRow.append(this.disclosure);
    }
    findRow.append(
      this.findField,
      groupOf('cm-md-find-group', [this.prevButton, this.nextButton]),
      groupOf('cm-md-find-group cm-md-find-group-chips', [
        this.chips.case,
        this.chips.word,
        this.chips.re,
      ]),
      iconButton('close', 'cm-md-find-button cm-md-find-close', 'Close (Esc)', () =>
        closeSearchPanel(this.view),
      ),
    );

    this.dom = element('div', 'cm-md-find', {
      role: 'search',
      'aria-label': 'Find in document',
    });
    this.dom.addEventListener('keydown', (event) => this.keydown(event));
    this.dom.append(findRow);

    if (canReplace) {
      const replaceRow = element('div', 'cm-md-find-row cm-md-find-row-replace');
      replaceRow.hidden = true;
      const replaceNextButton = textButton('Replace', 'Replace this match (Enter)', () =>
        this.replaceCurrent(),
      );
      const replaceAllButton = textButton('All', 'Replace all matches (⌥⌘Enter)', () =>
        replaceAll(this.view),
      );
      this.replaceButtons.push(replaceNextButton, replaceAllButton);
      replaceRow.append(
        element('span', 'cm-md-find-disclosure-spacer', { 'aria-hidden': 'true' }),
        searchField(this.replaceInput),
        groupOf('cm-md-find-group cm-md-find-group-replace', [replaceNextButton, replaceAllButton]),
      );
      this.replaceRow = replaceRow;
      this.dom.append(replaceRow);
    }

    this.syncChips();
    this.refreshCount();
  }

  mount(): void {
    this.setReplaceOpen(isReplaceVisible(this.view.state), false);
    this.findInput.select();
    // Deferred, not called inline: CodeMirror invokes mount() from inside its
    // own update, and dispatching a transaction there throws "Calls to
    // EditorView.update are not allowed while an update is in progress". The
    // delay also means the panel has been laid out before it is measured.
    setTimeout(() => this.revealCaretBelowBar(), 0);
  }

  /**
   * A floating bar can open directly on top of the line the caret was on. Nudge
   * that line clear instead of leaving the user's position hidden. No-op when
   * the bar is docked (the document has already shifted), when the caret sits
   * outside the bar's footprint, or without a layout engine.
   */
  private revealCaretBelowBar(): void {
    // The panel may have been closed during the deferral.
    if (!this.dom.isConnected) {
      return;
    }
    const wrapper = this.dom.parentElement;
    if (!wrapper || getComputedStyle(wrapper).position !== 'absolute') {
      return;
    }
    const head = this.view.state.selection.main.head;
    let caret: Box | null = null;
    try {
      caret = this.view.coordsAtPos(head);
    } catch {
      // coordsAtPos throws without a layout engine (jsdom).
      return;
    }
    const bar = this.dom.getBoundingClientRect();
    if (!caret || !caretIsBehindBar(caret, bar)) {
      return;
    }
    this.view.dispatch({
      effects: EditorView.scrollIntoView(head, { y: 'start', yMargin: bar.height + 16 }),
    });
  }

  update(update: ViewUpdate): void {
    let queryChanged = false;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(setSearchQuery)) {
          queryChanged = true;
          if (!effect.value.eq(this.query)) {
            this.setQuery(effect.value);
          }
        }
      }
    }
    const replaceVisible = isReplaceVisible(update.state);
    if (replaceVisible !== this.replaceOpen) {
      this.setReplaceOpen(replaceVisible, false);
    }
    if (queryChanged || update.docChanged || update.selectionSet) {
      this.refreshCount();
    }
  }

  /** What the fields currently say, carrying the option flags over unchanged. */
  private queryFromInputs(overrides: Partial<Record<SearchOption, boolean>> = {}): SearchQuery {
    return new SearchQuery({
      search: this.findInput.value,
      replace: this.replaceInput.value,
      caseSensitive: this.query.caseSensitive,
      regexp: this.query.regexp,
      wholeWord: this.query.wholeWord,
      ...overrides,
    });
  }

  private commit(): void {
    const query = this.queryFromInputs();
    if (query.eq(this.query)) {
      return;
    }
    // Set first: `update()` skips effects that match the panel's own query, so
    // the input value is never rewritten mid-keystroke (which moves the caret).
    this.query = query;
    this.view.dispatch({ effects: setSearchQuery.of(query) });
  }

  private toggleOption(option: SearchOption): void {
    this.query = this.queryFromInputs({ [option]: !this.query[option] });
    this.syncChips();
    this.view.dispatch({ effects: setSearchQuery.of(this.query) });
    this.findInput.focus();
  }

  private setQuery(query: SearchQuery): void {
    this.query = query;
    this.findInput.value = query.search;
    this.replaceInput.value = query.replace;
    this.syncChips();
  }

  private syncChips(): void {
    this.chips.case.setAttribute('aria-pressed', String(this.query.caseSensitive));
    this.chips.word.setAttribute('aria-pressed', String(this.query.wholeWord));
    this.chips.re.setAttribute('aria-pressed', String(this.query.regexp));
  }

  private setReplaceOpen(open: boolean, dispatch: boolean): void {
    this.replaceOpen = open;
    if (this.replaceRow) {
      this.replaceRow.hidden = !open;
    }
    this.disclosure?.setAttribute('aria-expanded', String(open));
    if (dispatch) {
      this.view.dispatch({ effects: setReplaceVisible.of(open) });
      (open ? this.replaceInput : this.findInput).focus();
    }
  }

  /**
   * Replace the match the counter is pointing at. `replaceNext` on its own only
   * navigates when the selection isn't already sitting on a match, so a first
   * click would otherwise appear to do nothing.
   */
  private replaceCurrent(): void {
    if (!selectionIsMatch(this.view.state, this.query) && !findNext(this.view)) {
      return;
    }
    replaceNext(this.view);
  }

  private refreshCount(): void {
    const count = countMatches(this.view.state, this.query);
    const hasQuery = this.query.search.length > 0;
    const text = formatMatchCount(count, hasQuery);
    // Only touch the node when the text really changed: the counter is an
    // aria-live region, and rewriting it re-announces the same value.
    if (this.counter.textContent !== text) {
      this.counter.textContent = text;
    }
    this.counter.hidden = !text;

    const problem = hasQuery && (count.invalid || count.total === 0);
    this.findField.classList.toggle('cm-md-find-field-problem', problem);
    this.findInput.setAttribute('aria-invalid', String(count.invalid));

    const navigable = count.total > 0;
    this.prevButton.disabled = !navigable;
    this.nextButton.disabled = !navigable;
    for (const button of this.replaceButtons) {
      button.disabled = !navigable;
    }
  }

  private keydown(event: KeyboardEvent): void {
    if (runScopeHandlers(this.view, event, 'search-panel')) {
      event.preventDefault();
      return;
    }
    const inFind = event.target === this.findInput;
    const inReplace = event.target === this.replaceInput;
    if (event.key === 'Enter' && inFind) {
      event.preventDefault();
      if (event.altKey) {
        // Puts a cursor on every match; needs EditorState.allowMultipleSelections,
        // which core.ts enables.
        selectMatches(this.view);
      } else {
        (event.shiftKey ? findPrevious : findNext)(this.view);
      }
      return;
    }
    if (event.key === 'Enter' && inReplace) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        replaceAll(this.view);
      } else {
        this.replaceCurrent();
      }
      return;
    }
    if (event.key === 'f' && event.altKey && (event.metaKey || event.ctrlKey) && this.replaceRow) {
      event.preventDefault();
      this.setReplaceOpen(!this.replaceOpen, true);
    }
  }
}

/**
 * Find/replace with the Marker bar. Matches scroll to the middle of the
 * viewport rather than just into view, so the floating bar never covers the
 * match it just navigated to.
 */
export function markerSearch(): Extension {
  return [
    replaceVisibleField,
    search({
      top: true,
      createPanel: (view) => new MarkerSearchPanel(view),
      scrollToMatch: (range: SelectionRange) => EditorView.scrollIntoView(range, { y: 'center' }),
    }),
  ];
}

/** Cmd+Alt+F from the editor: open the bar with replace disclosed. */
export const markerSearchKeymap = [{ key: 'Mod-Alt-f', run: openSearchPanelWithReplace }];
