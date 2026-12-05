/**
 * The document font (the rail's "Aa" button): System, New York or, when
 * bundled, Anthropic Sans for the whole document text, headings included,
 * while code keeps its
 * monospace font. The choice belongs to the document: the host passes it in
 * when the file opens and hears every change; new documents use System.
 *
 * The font is a class on the editor root (`cm-md-font-serif`,
 * `cm-md-font-anthropic`); styles.css maps it to the `--marker-font-*`
 * families, which macos/index.html defines next to the bundled Anthropic Sans.
 */
import { Facet, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { getRail, railItems, type RailItem } from './rail-api';
import { isSourceView } from './source-view';

export type DocumentFont = 'system' | 'serif' | 'anthropic';

/** Set by esbuild.js: whether macos/fonts/ held the bundled font at build time. */
declare const MARKER_BUNDLED_FONT: boolean | undefined;

/**
 * The fonts on offer. The bundled one is not redistributable, so a build
 * without its files (a public checkout) offers only System and New York, and
 * a stored 'anthropic' choice opens in System.
 */
export function documentFonts(bundled: boolean): ReadonlyArray<{ id: DocumentFont; name: string }> {
  return [
    { id: 'system', name: 'System' },
    { id: 'serif', name: 'New York' },
    ...(bundled ? [{ id: 'anthropic' as const, name: 'Anthropic Sans' }] : []),
  ];
}

const FONTS = documentFonts(typeof MARKER_BUNDLED_FONT === 'undefined' || MARKER_BUNDLED_FONT);

export interface DocumentFontOptions {
  /** The document's font when it opens (default 'system'). */
  font?: DocumentFont;
  /** Hears the user choosing a font, to store it with the document. */
  onFontChange?(font: DocumentFont): void;
}

const isFont = (value: unknown): value is DocumentFont => FONTS.some(f => f.id === value);

const fontOptions = Facet.define<DocumentFontOptions, DocumentFontOptions>({
  combine: values => values[0] ?? {},
});

const setFontEffect = StateEffect.define<DocumentFont>();

const fontField = StateField.define<DocumentFont>({
  create: state => {
    const font = state.facet(fontOptions).font;
    return isFont(font) ? font : 'system';
  },
  update(font, tr) {
    for (const e of tr.effects) if (e.is(setFontEffect)) font = e.value;
    return font;
  },
  provide: field => EditorView.editorAttributes.from(field, (font): Record<string, string> =>
    font === 'system' ? {} : { class: `cm-md-font-${font}` }),
});

/** The document's font; 'system' when the editor has no font choice. */
function documentFont(view: EditorView): DocumentFont {
  return view.state.field(fontField, false) ?? 'system';
}

/**
 * Sets the document's font. Only the user's own choice (`notify`) is reported
 * through onFontChange; a host restoring a stored font is not echoed back.
 */
export function setDocumentFont(view: EditorView, font: DocumentFont, { notify = false } = {}): void {
  if (!isFont(font) || view.state.field(fontField, false) === undefined || documentFont(view) === font) return;
  view.dispatch({ effects: setFontEffect.of(font) });
  // New line heights; a bundled font may still be loading.
  view.requestMeasure();
  document.fonts?.ready.then(() => { if (view.dom.isConnected) view.requestMeasure(); });
  if (notify) view.state.facet(fontOptions).onFontChange?.(font);
}

const FONT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><text x="12" y="16.8" text-anchor="middle" font-size="12.5" font-weight="600" fill="currentColor" font-family="-apple-system, system-ui, sans-serif">Aa</text></svg>';

function fontPicker(view: EditorView): HTMLElement {
  const root = document.createElement('div');
  root.className = 'cm-md-font';
  root.innerHTML = '<div class="cm-md-font-head"><b>Font</b><span>This document</span></div>';
  const tiles = document.createElement('div');
  tiles.className = 'cm-md-font-tiles';
  tiles.setAttribute('role', 'radiogroup');
  tiles.setAttribute('aria-label', 'Font');
  const mark = () => {
    const current = documentFont(view);
    for (const tile of tiles.querySelectorAll<HTMLElement>('.cm-md-font-tile')) {
      const on = tile.dataset.font === current;
      tile.classList.toggle('cm-md-font-tile-on', on);
      tile.setAttribute('aria-checked', String(on));
    }
  };
  for (const font of FONTS) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = `cm-md-font-tile cm-md-font-tile-${font.id}`;
    tile.dataset.font = font.id;
    tile.setAttribute('role', 'radio');
    tile.innerHTML = `<span class="cm-md-font-aa" aria-hidden="true">Aa</span><span class="cm-md-font-name">${font.name}</span>`;
    // The document keeps focus and its caret.
    tile.addEventListener('mousedown', e => e.preventDefault());
    tile.addEventListener('click', () => {
      setDocumentFont(view, font.id, { notify: true });
      mark();
    });
    tiles.append(tile);
  }
  // A radio group: the arrows (and Home, End) move to a font and apply it at
  // once; Return keeps it and goes back to the text, as ⌘T again does.
  // Escape (the popover's own key) also goes back.
  tiles.addEventListener('keydown', e => {
    const all = [...tiles.querySelectorAll<HTMLElement>('.cm-md-font-tile')];
    const at = all.indexOf(document.activeElement as HTMLElement);
    // Command on a Mac, Control elsewhere (CodeMirror's Mod).
    const mod = e.metaKey || e.ctrlKey;
    if (at < 0 || e.altKey || e.shiftKey) return;
    if ((e.key === 'Enter' && !mod) || (mod && (e.key.toLowerCase() === 't' || e.code === 'KeyT'))) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Enter') setDocumentFont(view, all[at].dataset.font as DocumentFont, { notify: true });
      pickers.get(view)?.close();
      view.focus();
      return;
    }
    if (mod) return;
    const step: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
    let next: number;
    if (e.key in step) next = (at + step[e.key] + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    all[next].focus();
    setDocumentFont(view, all[next].dataset.font as DocumentFont, { notify: true });
    mark();
  });
  root.append(tiles);
  mark();
  return root;
}

/** The keyboard into the open picker, on the current font's tile. */
function focusPicker(view: EditorView): void {
  const el = pickers.get(view)?.el;
  if (!el?.isConnected) return;
  el.querySelector<HTMLElement>('.cm-md-font-tile[aria-checked="true"]')?.focus();
}

const pickers = new WeakMap<EditorView, { el: HTMLElement; close: () => void }>();

const fontRailItem: RailItem = {
  id: 'font',
  label: 'Font',
  shortcut: '⌘T',
  icon: FONT_ICON,
  group: 'style',
  order: 1,
  disabled: view => (isSourceView(view.state) ? 'Source view uses the code font' : null),
  run(view) {
    const rail = getRail(view);
    const open = pickers.get(view);
    if (open?.el.isConnected) {
      open.close();
      return;
    }
    if (!rail) return;
    const el = fontPicker(view);
    // No fixed width: the popover is as wide as its tiles, which fit their names.
    pickers.set(view, { el, close: rail.showPopover('font', el) });
  },
};

/**
 * Command+T, the Mac's Show Fonts key, opens the picker with the keyboard in
 * it (pressed again inside the picker, it closes it). Without a rail (VS
 * Code) the key is left to the host.
 */
const fontShortcut = Prec.high(keymap.of([{ key: 'Mod-t', run: toggleFontPicker }]));

/**
 * Opens the picker with the keyboard on the current font, or closes an open
 * one (⌘T, View > Font…). False when there is no rail.
 */
export function toggleFontPicker(view: EditorView): boolean {
  const rail = getRail(view);
  if (!rail) return false;
  rail.run('font');
  focusPicker(view);
  return true;
}

/** The per-document font, its rail button and its shortcut. */
export function documentFontChoice(options: DocumentFontOptions): Extension {
  return [fontOptions.of(options), fontField, railItems.of(fontRailItem), fontShortcut];
}
