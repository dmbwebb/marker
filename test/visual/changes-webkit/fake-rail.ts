/**
 * A minimal stand-in for Marker's side rail (src/webview/rail.ts, built in
 * parallel), so the changes view can be shown in real WebKit on its own:
 * draws the railItems buttons, hosts one railPanels panel at a time
 * (reserving room like the real one), toasts and the press pulse. It
 * registers itself with the real registerRail().
 */
import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { registerRail, railItems, railPanels, type RailPanel, type RailService } from '../../../src/webview/rail-api';

class FakeRail {
  rail = document.createElement('nav');
  panel = document.createElement('aside');
  title = document.createElement('b');
  extra = document.createElement('span');
  body = document.createElement('div');
  toastEl = document.createElement('div');
  open: { panel: RailPanel; cleanup?: () => void } | null = null;
  unregister: () => void;
  toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly view: EditorView) {
    this.rail.className = 'fr-rail';
    this.panel.className = 'fr-panel';
    this.panel.hidden = true;
    const head = document.createElement('div');
    head.className = 'fr-head';
    const close = document.createElement('button');
    close.className = 'fr-close';
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
    close.addEventListener('click', () => this.closePanel(true));
    head.append(this.title, this.extra, close);
    this.body.className = 'fr-body';
    this.panel.append(head, this.body);
    this.toastEl.className = 'fr-toast';
    view.dom.append(this.panel, this.rail, this.toastEl);
    this.rail.addEventListener('mousedown', e => e.preventDefault());
    const service: RailService = {
      openPanel: id => this.openPanel(id),
      closePanel: () => this.closePanel(true),
      togglePanel: id => (this.open?.panel.id === id ? this.closePanel(true) : this.openPanel(id)),
      panelOpen: () => this.open?.panel.id ?? null,
      refresh: () => this.draw(),
      run: id => this.run(id),
      showPopover: () => () => {},
      toast: (m, a) => this.toast(m, a),
      pulse: id => {
        const b = this.rail.querySelector(`[data-id="${id}"]`);
        b?.classList.remove('fr-press');
        void (b as HTMLElement | null)?.offsetWidth;
        b?.classList.add('fr-press');
      },
    };
    (window as unknown as { rail: RailService }).rail = service;
    this.unregister = registerRail(view, service);
    this.draw();
  }

  update(u: ViewUpdate): void {
    if (u.transactions.length) this.draw();
  }

  draw(): void {
    const items = [...this.view.state.facet(railItems)].sort((a, b) => a.order - b.order);
    this.rail.replaceChildren(...items.map(item => {
      const b = document.createElement('button');
      b.className = 'fr-btn';
      b.dataset.id = item.id;
      const reason = item.disabled?.(this.view) ?? null;
      b.title = reason ? `${item.label}  ${reason}` : item.label;
      if (reason) b.classList.add('fr-off');
      if (item.active?.(this.view)) b.classList.add('fr-on');
      b.innerHTML = `<span class="fr-ico">${item.icon}</span>${item.dot?.(this.view) ? '<span class="fr-dot"></span>' : ''}`;
      b.addEventListener('click', () => { if (!reason) item.run(this.view, b); this.draw(); });
      return b;
    }));
  }

  run(id: string): void {
    const item = this.view.state.facet(railItems).find(i => i.id === id);
    if (!item) return;
    const reason = item.disabled?.(this.view);
    if (reason) this.toast(`${item.label}: ${reason}`);
    else item.run(this.view, this.rail);
  }

  openPanel(id: string): void {
    if (this.open?.panel.id === id) return;
    const panel = this.view.state.facet(railPanels).find(p => p.id === id);
    if (!panel) return;
    this.takeDown();
    this.open = { panel };
    this.title.textContent = panel.title;
    this.panel.hidden = false;
    const cleanup = panel.render(this.view, this.body, this.extra);
    if (typeof cleanup === 'function') this.open.cleanup = cleanup;
    this.view.requestMeasure();
  }

  takeDown(): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    this.panel.hidden = true;
    open.cleanup?.();
    this.body.replaceChildren();
    this.extra.replaceChildren();
    this.view.requestMeasure();
  }

  closePanel(byUser: boolean): void {
    const open = this.open;
    if (!open) return;
    this.takeDown();
    if (byUser) open.panel.onClose?.(this.view);
  }

  toast(message: string, action?: { label: string; run(): void }): void {
    this.toastEl.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = message;
    this.toastEl.append(span);
    if (action) {
      const b = document.createElement('button');
      b.textContent = action.label;
      b.addEventListener('click', () => { this.toastEl.classList.remove('fr-shown'); action.run(); });
      this.toastEl.append(b);
    }
    this.toastEl.classList.add('fr-shown');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove('fr-shown'), 6000);
  }

  destroy(): void {
    this.unregister();
    this.takeDown();
    this.rail.remove();
    this.panel.remove();
    this.toastEl.remove();
  }
}

export const fakeRail: Extension = ViewPlugin.fromClass(FakeRail);
