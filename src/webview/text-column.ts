import type { EditorView } from '@codemirror/view';

/**
 * The text column in layer coordinates (what `RectangleMarker` takes): from
 * the content box's left padding edge to its right padding edge. Marker pads
 * `.cm-content` horizontally (and the rail widens that padding), which
 * CodeMirror's own layer maths does not know about.
 */
export interface TextColumn {
  left: number;
  right: number;
  /** Add to a `lineBlockAt(...).top` to get a layer-relative top. */
  docTop: number;
}

export function textColumn(view: EditorView): TextColumn {
  const scroller = view.scrollDOM.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const style = getComputedStyle(view.contentDOM);
  const baseLeft = scroller.left - view.scrollDOM.scrollLeft * view.scaleX;
  const baseTop = scroller.top - view.scrollDOM.scrollTop * view.scaleY;
  const padLeft = (parseFloat(style.paddingLeft) || 0) * view.scaleX;
  const padRight = (parseFloat(style.paddingRight) || 0) * view.scaleX;
  return {
    left: content.left - baseLeft + padLeft,
    right: content.right - baseLeft - padRight,
    docTop: view.documentTop - baseTop,
  };
}
