/** Formatting actions for host toolbars (Portal's note and draft pane). */
import type { EditorView } from '@codemirror/view';
import {
  dispatchPrefixChanges,
  insertLink,
  setHeading,
  toggleBold,
  toggleHighlight,
  toggleItalic,
  toggleLinePrefix,
} from '../webview/commands';

export type FormatAction = 'bold' | 'italic' | 'highlight' | 'link' | 'bullet' | 'ordered' | 'heading' | 'task';

const TASK = /^[-*+] \[[ xX]\] /;
const LIST = /^(?:[-*+]|\d+\.) /;

/** Makes the selected lines tasks, or plain lines again when all already are. */
export function toggleTask(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const { from, to } = selection.main;
  const first = doc.lineAt(from);
  // A selection ending at the start of a line does not include that line.
  const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to);
  const all = [];
  for (let n = first.number; n <= last.number; n++) all.push(doc.line(n));
  // Blank lines are not items, unless they are all there is (as in toggleLinePrefix).
  const filled = all.filter(line => line.text.trim());
  const lines = filled.length ? filled : all;
  const allTasks = lines.every(line => TASK.test(line.text.trimStart()));
  dispatchPrefixChanges(view, lines.map((line) => {
    const indent = line.text.length - line.text.trimStart().length;
    const rest = line.text.slice(indent);
    const marker = rest.match(TASK)?.[0] ?? rest.match(LIST)?.[0] ?? '';
    return { from: line.from + indent, to: line.from + indent + marker.length, insert: allTasks ? '' : '- [ ] ' };
  }), 'input.format');
  return true;
}

export function runFormat(view: EditorView, action: string): boolean {
  switch (action as FormatAction) {
    case 'bold': return toggleBold(view);
    case 'italic': return toggleItalic(view);
    case 'highlight': return toggleHighlight(view);
    case 'link': return insertLink(view);
    case 'bullet': return toggleLinePrefix(view, '-', false);
    case 'ordered': return toggleLinePrefix(view, '', true);
    case 'heading': return setHeading(view, 2);
    case 'task': return toggleTask(view);
    default: return false;
  }
}
