/**
 * The side rail's public seam. Features add buttons and flyout panels through
 * these facets; the rail itself (rail.ts) draws them and registers a
 * RailService per editor that features use to open panels, show popovers and
 * toasts. Kept free of DOM code so features and tests can import it alone.
 */
import { Facet } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

/** Buttons are drawn in group order, then by `order` within a group. */
export type RailGroup = 'nav' | 'versions' | 'style';

export interface RailItem {
  id: string;
  /** Tooltip text. */
  label: string;
  /** Shown after the label in the tooltip, e.g. '⌥⇧W'. */
  shortcut?: string;
  /** SVG markup, 24×24 viewBox, drawn with currentColor. */
  icon: string;
  group: RailGroup;
  order: number;
  /** Small count on the button (open comments); null hides it. */
  badge?(view: EditorView): string | null;
  /** Small dot on the button (unstamped changes). */
  dot?(view: EditorView): boolean;
  /** Pressed look (its panel is open, the word count is showing). */
  active?(view: EditorView): boolean;
  /** A reason the action is unavailable, shown in the tooltip; the button stays visible but dimmed. */
  disabled?(view: EditorView): string | null;
  run(view: EditorView, button: HTMLElement): void;
}

export interface RailPanel {
  /** Matches the RailItem that opens it. */
  id: string;
  title: string;
  /**
   * Draw the panel. `header` is the space after the title for extra controls
   * (the rail adds the close button itself). Returns a cleanup run whenever
   * the panel is taken down: closed, or replaced by another panel.
   */
  render(view: EditorView, body: HTMLElement, header: HTMLElement): (() => void) | void;
  /** Runs only when the user closes this panel (× button or Escape), not when another panel replaces it. */
  onClose?(view: EditorView): void;
}

export const railItems = Facet.define<RailItem>();
export const railPanels = Facet.define<RailPanel>();

export interface RailService {
  openPanel(id: string): void;
  /** Closes the open panel as the user would (runs its onClose). */
  closePanel(): void;
  togglePanel(id: string): void;
  panelOpen(): string | null;
  /** Re-read every button's badge, dot, active and disabled state. */
  refresh(): void;
  /** Runs a button's action as if it were clicked (menu commands use this). */
  run(itemId: string): void;
  /** A popover beside a rail button. Returns a function that closes it. */
  showPopover(itemId: string, content: HTMLElement, options?: { width?: number }): () => void;
  /** A short message at the bottom of the editor, with an optional action such as Undo. */
  toast(message: string, action?: { label: string; run(): void }): void;
  /** Plays the button's press animation (the stamp landing). */
  pulse(itemId: string): void;
}

const services = new WeakMap<EditorView, RailService>();

/** Called by the rail when it mounts; returns the unregister function. */
export function registerRail(view: EditorView, service: RailService): () => void {
  services.set(view, service);
  return () => {
    if (services.get(view) === service) services.delete(view);
  };
}

/** The rail of this editor, or null when the host has no rail (VS Code, the embed). */
export function getRail(view: EditorView): RailService | null {
  return services.get(view) ?? null;
}
