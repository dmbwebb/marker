import { EditorState, RangeSet } from '@codemirror/state';
import { Decoration, DecorationSet, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { revealLines } from '../reveal';

// Obsidian-style callouts: a blockquote whose first line is "> [!type]" or
// "> [!type] Title" renders as a colored callout. Every line of the
// blockquote gets cm-md-callout + cm-md-callout-<group> line classes; the
// first line's "[!type]" marker (plus its following whitespace) is replaced
// by a widget unless the selection touches that line. With an explicit
// title the widget is icon-only — the title text stays in the document flow
// (so inline.ts/links.ts render markdown in it); without one the widget
// shows the icon plus the capitalized type.

export type CalloutGroup =
  | 'blue'
  | 'green'
  | 'purple'
  | 'orange'
  | 'red'
  | 'gray'
  | 'violet';

// Callout type → color group (Obsidian's taxonomy). Unknown types fall back
// to blue, matching Obsidian's default-to-note behavior.
const CALLOUT_GROUPS: Record<string, CalloutGroup> = {
  note: 'blue',
  info: 'blue',
  abstract: 'blue',
  summary: 'blue',
  todo: 'blue',
  tip: 'green',
  hint: 'green',
  success: 'green',
  check: 'green',
  done: 'green',
  question: 'purple',
  help: 'purple',
  faq: 'purple',
  warning: 'orange',
  caution: 'orange',
  attention: 'orange',
  danger: 'red',
  error: 'red',
  failure: 'red',
  fail: 'red',
  missing: 'red',
  bug: 'red',
  quote: 'gray',
  cite: 'gray',
  example: 'violet',
};

const DEFAULT_GROUP: CalloutGroup = 'blue';

// Plain unicode glyphs (no color-emoji fonts) — styled via CSS in the
// callout's group color.
const CALLOUT_ICONS: Record<CalloutGroup, string> = {
  blue: 'ℹ',
  green: '✓',
  purple: '?',
  orange: '⚠',
  red: '✕',
  gray: '❞',
  violet: '✦',
};

// First line of a callout blockquote, matched from the blockquote's own `>`.
// Requires "[!type]" immediately at the start of the quote content, followed
// by end-of-line or whitespace — "[!note]extra" and "[! note]" are plain
// blockquotes. Obsidian's fold sign ("[!faq]-", "[!faq]+") is part of the
// marker; the callout renders unfolded. Keep this pattern linear: a lazy
// title group (.*?) overlapping a trailing-`[ \t]*` trim backtracks
// quadratically on long whitespace runs (editor-freezing ReDoS — this runs on
// every recompute), so the title is captured greedily and right-trimmed in JS.
const calloutMarkerPattern =
  /^(>[ \t]*)(\[!([A-Za-z][A-Za-z0-9_-]*)\][+-]?)(?:([ \t]+)(.*))?$/;

export interface CalloutInfo {
  /** Lowercased callout type, e.g. "note". */
  type: string;
  /** Color group driving CSS classes and the widget icon. */
  group: CalloutGroup;
  /** Display title: the explicit title text, or the type capitalized. */
  title: string;
  hasExplicitTitle: boolean;
  /** Start of the "[!type]" marker (the `[`). */
  markerFrom: number;
  /**
   * End of the range the title widget replaces: "[!type]" plus the following
   * whitespace run (just one following space when there is no explicit
   * title). The explicit title text is never included — it stays in the
   * document flow so inline markdown in titles renders normally.
   */
  markerTo: number;
}

/**
 * Returns callout info when the given Blockquote node is a callout, else
 * null. `node` must be a Lezer `Blockquote` node ref (only `from` is used —
 * Blockquote nodes start at their first `>`, so this works for nested
 * blockquotes too). blocks.ts imports this to skip its blockquote styling
 * for callouts; never import blocks.ts from here (import cycle).
 */
export function calloutInfoForBlockquote(
  state: EditorState,
  node: { from: number }
): CalloutInfo | null {
  const firstLine = state.doc.lineAt(node.from);
  const text = state.doc.sliceString(node.from, firstLine.to);
  const match = calloutMarkerPattern.exec(text);
  if (!match) return null;

  const type = match[3].toLowerCase();
  const group = CALLOUT_GROUPS[type] ?? DEFAULT_GROUP;
  const markerFrom = node.from + match[1].length;
  const markerSyntaxTo = markerFrom + match[2].length;
  // Right-trim [ \t] with a loop, not a regex: /[ \t]+$/ re-scans a long
  // interior whitespace run from every offset (the same quadratic shape the
  // marker pattern above avoids).
  const rawTitle = match[5] ?? '';
  let titleEnd = rawTitle.length;
  while (
    titleEnd > 0 &&
    (rawTitle[titleEnd - 1] === ' ' || rawTitle[titleEnd - 1] === '\t')
  ) {
    titleEnd--;
  }
  const explicitTitle = rawTitle.slice(0, titleEnd);
  const hasExplicitTitle = explicitTitle.length > 0;
  const markerTo = hasExplicitTitle
    ? markerSyntaxTo + match[4].length
    : markerSyntaxTo + (match[4] ? 1 : 0);

  return {
    type,
    group,
    title: hasExplicitTitle
      ? explicitTitle
      : type.charAt(0).toUpperCase() + type.slice(1),
    hasExplicitTitle,
    markerFrom,
    markerTo,
  };
}

export function isCalloutBlockquote(
  state: EditorState,
  node: { from: number }
): boolean {
  return calloutInfoForBlockquote(state, node) !== null;
}

export class CalloutTitleWidget extends WidgetType {
  // `title` is null for explicit-title callouts: the widget renders only the
  // icon, and the title text stays in the document flow (styled by the
  // cm-md-callout-title-line line class) so inline markdown in it renders.
  constructor(
    readonly group: CalloutGroup,
    readonly title: string | null
  ) {
    super();
  }

  // Without eq(), WidgetType defaults to false and the title DOM is rebuilt
  // on every decoration recompute (every cursor move), causing flicker.
  eq(other: CalloutTitleWidget): boolean {
    return (
      other instanceof CalloutTitleWidget &&
      other.group === this.group &&
      other.title === this.title
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `cm-md-callout-marker cm-md-callout-marker-${this.group}`;
    const icon = document.createElement('span');
    icon.className = 'cm-md-callout-icon';
    icon.textContent = CALLOUT_ICONS[this.group];
    icon.setAttribute('aria-hidden', 'true');
    span.append(icon);
    if (this.title !== null) {
      const title = document.createElement('span');
      title.className = 'cm-md-callout-title-text';
      title.textContent = this.title;
      span.append(title);
    }
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// Line decorations are cached per class string so decoration identity is
// stable across recomputes (cheap eq for CodeMirror's diffing).
const calloutLineDecos = new Map<string, Decoration>();

function calloutLineDeco(
  group: CalloutGroup,
  isTitleLine: boolean,
  isLastLine: boolean
): Decoration {
  let cls = `cm-md-callout cm-md-callout-${group}`;
  if (isTitleLine) cls += ' cm-md-callout-title-line';
  if (isLastLine) cls += ' cm-md-callout-last-line';
  let deco = calloutLineDecos.get(cls);
  if (!deco) {
    deco = Decoration.line({ class: cls });
    calloutLineDecos.set(cls, deco);
  }
  return deco;
}

export function getCalloutDecorations(state: EditorState): DecorationSet {
  const tree = syntaxTree(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];
  // Line-range reveal semantics, matching blocks.ts: reversed and non-empty
  // selections behave like forward ones.
  const { from: selFromLine, to: selToLine } = revealLines(state);

  tree.iterate({
    enter(node) {
      if (node.name !== 'Blockquote') return;
      const info = calloutInfoForBlockquote(state, node);
      // Keep descending either way — a nested blockquote inside a callout
      // (or inside a plain blockquote) may itself be a callout.
      if (!info) return;

      const firstLine = state.doc.lineAt(node.from);
      const lastLine = state.doc.lineAt(node.to);
      for (let n = firstLine.number; n <= lastLine.number; n++) {
        const line = state.doc.line(n);
        decorations.push({
          from: line.from,
          to: line.from,
          decoration: calloutLineDeco(
            info.group,
            n === firstLine.number,
            n === lastLine.number
          ),
        });
      }

      // A selection touching the title line reveals the raw "[!type] "
      // marker text; the line classes above stay applied either way so the
      // callout chrome never flashes. QuoteMark `>` hiding stays blocks.ts's
      // job. An explicit title is never swallowed by the widget — it stays
      // in the document flow (icon-only widget) so inline markdown renders.
      const reveal =
        selToLine >= firstLine.number && selFromLine <= firstLine.number;
      if (!reveal) {
        decorations.push({
          from: info.markerFrom,
          to: info.markerTo,
          decoration: Decoration.replace({
            widget: new CalloutTitleWidget(
              info.group,
              info.hasExplicitTitle ? null : info.title
            ),
          }),
        });
      }
    },
  });

  // Sorted=true: line and replace decorations can share a `from` position,
  // and manual sorting misses startSide (see CLAUDE.md lesson).
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
