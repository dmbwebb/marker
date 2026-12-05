import { EditorState, RangeSet } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { revealRanges } from '../reveal';

const orderedMark = Decoration.mark({ class: 'cm-md-ordered' });

// Rendered-list geometry: each nesting level indents by one fixed step, the
// marker occupies the last step (right-aligned in its slot), and wrapped
// lines hang at the text's left edge via a per-line padding/text-indent pair.
// Everything is in em so it tracks the editor font size.
const INDENT_STEP_EM = 1.7;

// Bullet glyph per nesting level, clamped at the deepest (matches how
// browsers/GitHub render disc → circle → square).
const BULLET_GLYPHS = ['•', '◦', '▪'];

interface ListMarkerRange {
  from: number;
  to: number;
}

// Hanging indent for list-item lines: padding pushes wrapped lines to the
// text's left edge; the negative text-indent pulls the first line's prefix
// (indent spacer + marker slot, or the raw syntax when revealed) back out
// into the margin so the item text keeps its column. The 6px term matches
// the base .cm-line padding-left so list lines stay aligned with body text.
const listLineDecos = new Map<string, Decoration>();

function listLineDeco(hangEm: number, indentEm: number): Decoration {
  const key = `${hangEm}|${indentEm}`;
  let deco = listLineDecos.get(key);
  if (!deco) {
    deco = Decoration.line({
      class: 'cm-md-list-line',
      attributes: { style: `padding-left: calc(${hangEm}em + 6px); text-indent: -${indentEm}em;` },
    });
    listLineDecos.set(key, deco);
  }
  return deco;
}

// Approximate advance widths (in em) of raw list-prefix characters in a
// typical proportional UI font. Used while syntax is revealed to keep the
// item text near its rendered column (the raw prefix hangs into the margin,
// like Obsidian) instead of the whole line jumping.
function estimatePrefixEm(prefix: string): number {
  let em = 0;
  for (const ch of prefix) {
    if (ch === '\t') em += 1.24;
    else if (ch === ' ') em += 0.31;
    else if (ch >= '0' && ch <= '9') em += 0.56;
    else if (ch === '.') em += 0.28;
    else em += 0.36; // -, *, +
  }
  return Math.round(em * 100) / 100;
}

class BulletWidget extends WidgetType {
  constructor(private level: number) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `cm-md-bullet-widget cm-md-bullet-l${this.level}`;
    const glyph = document.createElement('span');
    glyph.className = 'cm-md-bullet-glyph';
    glyph.textContent = BULLET_GLYPHS[this.level];
    span.appendChild(glyph);
    return span;
  }

  // Widgets at the same level are interchangeable. Without this,
  // WidgetType.eq() defaults to false and the bullet DOM is rebuilt on every
  // decoration recompute (i.e. every cursor move), causing flicker.
  eq(other: BulletWidget): boolean {
    return other instanceof BulletWidget && other.level === this.level;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// Replaces the raw leading whitespace of a nested list line with a
// fixed-width spacer so every nesting level indents by exactly one step,
// regardless of how many spaces/tabs the source uses.
class IndentSpacerWidget extends WidgetType {
  constructor(private depth: number) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-md-list-indent';
    span.style.width = `${this.depth * INDENT_STEP_EM}em`;
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  eq(other: IndentSpacerWidget): boolean {
    return other instanceof IndentSpacerWidget && other.depth === this.depth;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class HiddenListMarkerWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-md-hidden-list-marker';
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  eq(other: HiddenListMarkerWidget): boolean {
    return other instanceof HiddenListMarkerWidget;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(private checked: boolean, private markerFrom: number, private markerTo: number) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = this.checked
      ? 'cm-md-checkbox-widget cm-md-checked'
      : 'cm-md-checkbox-widget cm-md-unchecked';
    span.setAttribute('role', 'checkbox');
    span.setAttribute('aria-checked', this.checked ? 'true' : 'false');
    span.dataset.markerFrom = String(this.markerFrom);
    span.dataset.markerTo = String(this.markerTo);
    return span;
  }

  eq(other: CheckboxWidget): boolean {
    return (
      this.checked === other.checked &&
      this.markerFrom === other.markerFrom &&
      this.markerTo === other.markerTo
    );
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// A list line's marker zone runs from the line start (covering the source
// indentation) through the marker syntax plus one trailing space. Raw syntax
// is revealed only while the selection touches this zone — a caret in the
// item text keeps the list fully rendered, like other WYSIWYG editors.
function getMarkerZone(state: EditorState, lineFrom: number, syntaxTo: number): ListMarkerRange {
  const to =
    syntaxTo < state.doc.length && /\s/.test(state.doc.sliceString(syntaxTo, syntaxTo + 1))
      ? syntaxTo + 1
      : syntaxTo;
  return { from: lineFrom, to };
}

function selectionTouchesZone(state: EditorState, zone: ListMarkerRange): boolean {
  return revealRanges(state).some((range) => {
    if (range.empty) {
      return range.from >= zone.from && range.from <= zone.to;
    }
    // Inclusive bounds so a selection ending exactly at the zone boundary
    // reveals, matching the empty-cursor behavior above.
    return range.from <= zone.to && range.to >= zone.from;
  });
}

// The item's checkbox as the parser sees it: text that only looks like one
// ("[x](url)", or "[ ]" with nothing after it) is not a task, and hiding its
// bullet left the item with no marker at all.
function getTaskMarkerAfterListMark(listMark: SyntaxNode): ListMarkerRange | null {
  const marker = listMark.parent?.getChild('Task')?.getChild('TaskMarker');
  return marker ? { from: marker.from, to: marker.to } : null;
}

// ViewPlugin that attaches a capture-phase mousedown listener to intercept
// checkbox clicks before CodeMirror's internal mouse handling.
export const checkboxClickHandler = ViewPlugin.fromClass(
  class {
    private handler: (event: MouseEvent) => void;

    constructor(private view: EditorView) {
      this.handler = (event: MouseEvent) => {
        const target = event.target as HTMLElement;
        if (!target.classList.contains('cm-md-checkbox-widget')) return;
        if (this.view.state.readOnly) {
          // Read-only: the checkbox does nothing, and the click must not
          // place the caret on the task and reveal its Markdown either.
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const markerFrom = Number(target.dataset.markerFrom);
        const markerTo = Number(target.dataset.markerTo);
        if (isNaN(markerFrom) || isNaN(markerTo)) return;
        const text = this.view.state.doc.sliceString(markerFrom, markerTo);
        const isChecked = text.includes('x') || text.includes('X');
        const replacement = isChecked ? '[ ]' : '[x]';
        this.view.dispatch({
          changes: { from: markerFrom, to: markerTo, insert: replacement },
        });
        event.preventDefault();
        event.stopPropagation();
      };
      // Capture phase so it fires before CodeMirror's mousedown handler
      this.view.dom.addEventListener('mousedown', this.handler, true);
    }

    destroy(): void {
      this.view.dom.removeEventListener('mousedown', this.handler, true);
    }

    update(): void {}
  }
);

export function getListDecorations(state: EditorState): DecorationSet {
  const tree = syntaxTree(state);
  const decorations: { from: number; to: number; decoration: Decoration }[] = [];
  // Nesting depth of the list item currently being visited (0 = top level),
  // maintained by the enter/leave callbacks below.
  let listDepth = 0;

  tree.iterate({
    enter(node) {
      if (node.name === 'BulletList' || node.name === 'OrderedList') {
        listDepth++;
        return;
      }

      // List markers (-, *, +, or "1.")
      if (node.name === 'ListMark') {
        const line = state.doc.lineAt(node.from);
        const markerText = state.doc.sliceString(node.from, node.to);
        const isBullet = /^[-*+]$/.test(markerText);
        const isOrdered = /^\d+\.$/.test(markerText);
        if (!isBullet && !isOrdered) {
          return;
        }

        const depth = Math.max(0, listDepth - 1);
        const taskMarker = isBullet ? getTaskMarkerAfterListMark(node.node) : null;
        const zone = getMarkerZone(state, line.from, taskMarker ? taskMarker.to : node.to);
        const reveal = selectionTouchesZone(state, zone);

        if (isOrdered) {
          decorations.push({
            from: node.from,
            to: node.to,
            decoration: orderedMark,
          });
        }

        // Hanging indent for the whole line. Always applied so toggling
        // reveal never reflows wrapped lines; while raw syntax is revealed,
        // the first line's text-indent shrinks to roughly the raw prefix
        // width so the item text holds its column.
        const hangEm = (depth + 1) * INDENT_STEP_EM;
        let indentEm = hangEm;
        if (reveal) {
          const prefixEm = isOrdered
            ? estimatePrefixEm(state.doc.sliceString(line.from, node.from)) + INDENT_STEP_EM
            : estimatePrefixEm(state.doc.sliceString(line.from, zone.to));
          indentEm = Math.min(prefixEm, hangEm);
        }
        decorations.push({
          from: line.from,
          to: line.from,
          decoration: listLineDeco(hangEm, indentEm),
        });

        if (reveal) {
          return;
        }

        if (taskMarker) {
          decorations.push({
            from: node.from,
            to: node.to,
            decoration: Decoration.replace({
              widget: new HiddenListMarkerWidget(),
            }),
          });
        } else if (isBullet) {
          // Replace marker (and the space after it, so item text starts
          // exactly at the marker slot's edge) with a bullet widget.
          const hasSpaceAfter = state.doc.sliceString(node.to, node.to + 1) === ' ';
          decorations.push({
            from: node.from,
            to: hasSpaceAfter ? node.to + 1 : node.to,
            decoration: Decoration.replace({
              widget: new BulletWidget(Math.min(depth, BULLET_GLYPHS.length - 1)),
            }),
          });
        }

        // Normalize the leading whitespace to one fixed step per level.
        if (node.from > line.from && /^\s+$/.test(state.doc.sliceString(line.from, node.from))) {
          decorations.push({
            from: line.from,
            to: node.from,
            decoration: Decoration.replace({
              widget: new IndentSpacerWidget(depth),
            }),
          });
        }
      }

      // Task list items: - [ ] or - [x]
      if (node.name === 'TaskMarker') {
        const text = state.doc.sliceString(node.from, node.to);
        const isChecked = text.includes('x') || text.includes('X');
        const line = state.doc.lineAt(node.from);
        const zone = getMarkerZone(state, line.from, node.to);

        if (!selectionTouchesZone(state, zone)) {
          decorations.push({
            from: node.from,
            to: node.to,
            decoration: Decoration.replace({
              widget: new CheckboxWidget(isChecked, node.from, node.to),
            }),
          });
        }
      }
    },
    leave(node) {
      if (node.name === 'BulletList' || node.name === 'OrderedList') {
        listDepth--;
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
