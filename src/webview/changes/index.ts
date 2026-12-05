/**
 * Stamp and Changes for Marker's side rail: one-click stamping (a commit of
 * this file alone), and a changes view that shows what changed since any
 * version, who made each change, and lets you revert it.
 *
 * `changes(host)` contributes the Stamp and Changes rail buttons and the
 * Changes panel (the history), and draws everything else itself.
 */
import type { Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { HistoryHost } from '../history-host';
import { railItems, railPanels } from '../rail-api';
import { sourceOverride } from '../source-view';
import { changesConf, controllerPlugin, type ChangesController } from './controller';
import { ICONS } from './faces';
import { paneExtension } from './pane';

export { OUTSIDE_COLOUR, OUTSIDE_ICON } from './faces';
export { changesController, type ChangesController } from './controller';

export function changes(host: HistoryHost): Extension {
  const plugin = controllerPlugin(host);
  const ctrl = (view: EditorView): ChangesController | null => view.plugin(plugin);
  return [
    plugin,
    paneExtension,
    changesConf.of([]),
    railItems.of({
      id: 'stamp',
      label: 'Stamp',
      shortcut: '⌥⇧S',
      icon: ICONS.stamp,
      group: 'versions',
      order: 0,
      dot: view => ctrl(view)?.dot ?? false,
      disabled: view => ctrl(view)?.stampReason() ?? null,
      run: view => void ctrl(view)?.stamp(),
    }),
    railItems.of({
      id: 'changes',
      label: 'Changes',
      shortcut: '⌘⌥C',
      icon: ICONS.changes,
      group: 'versions',
      order: 1,
      active: view => ctrl(view)?.on ?? false,
      run: view => ctrl(view)?.toggle(),
    }),
    railPanels.of({
      id: 'changes',
      title: 'Changes',
      render: (view, body) => ctrl(view)?.mountHistory(body),
      onClose: view => ctrl(view)?.panelClosed(),
    }),
    // While the changes view shows, the rail's Source button is its Source switch.
    sourceOverride.of({
      source: view => {
        const c = ctrl(view);
        return c?.on ? c.source : null;
      },
      toggle: view => ctrl(view)?.toggleSource(),
    }),
  ];
}
