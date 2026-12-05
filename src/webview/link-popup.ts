import { EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { isolateHistory } from '@codemirror/commands';
import { resolveAutolinkUrl } from './decorations/links';
import { getFrontmatterRange } from './decorations/frontmatter';
import { sanitizeUrl } from './sanitize-url';

/** The modifier keys held when a link was activated, for hosts that act on them. */
export interface LinkModifiers {
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Opens a link destination; the editor itself never navigates. */
export type OpenLinkHandler = (url: string, modifiers: LinkModifiers) => void;

export function linkModifiers(event: MouseEvent | KeyboardEvent): LinkModifiers {
  return { metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey };
}

export interface EditableLink {
  kind: 'inline' | 'autolink' | 'reference';
  from: number;
  to: number;
  urlFrom: number;
  urlTo: number;
  url: string;
  labelFrom?: number;
  labelTo?: number;
}

/** Exact source ranges let URL edits preserve emphasis, titles and surrounding text. */
export function editableLinkAt(state: EditorState, pos: number): EditableLink | null {
  const frontmatter = getFrontmatterRange(state);
  if (frontmatter && pos < frontmatter.to) return null;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  let found: EditableLink | null = null;
  tree.iterate({
    from: pos, to: pos,
    enter(node) {
      if (found || node.name === 'Image') return false;
      if (node.name === 'Link') {
        const marks = node.node.getChildren('LinkMark');
        const opening = marks.find(mark => state.sliceDoc(mark.from, mark.to) === '(');
        const labelEnd = marks.find(mark => state.sliceDoc(mark.from, mark.to) === ']');
        if (!opening || !labelEnd) return false; // Reference links have no inline destination.
        const url = node.node.getChild('URL');
        const raw = url ? state.sliceDoc(url.from, url.to) : '';
        found = {
          kind: 'inline',
          from: node.from, to: node.to,
          labelFrom: node.from + 1, labelTo: labelEnd.from,
          urlFrom: url?.from ?? opening.to, urlTo: url?.to ?? opening.to,
          url: raw.replace(/^<([\s\S]*)>$/, '$1').replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1'),
        };
        return false;
      }
      if (node.name === 'Autolink' || node.name === 'URL') {
        const url = node.name === 'Autolink' ? node.node.getChild('URL') : node.node;
        if (!url) return false;
        const isReference = node.node.parent?.name === 'LinkReference';
        const raw = state.sliceDoc(url.from, url.to).replace(/^<([\s\S]*)>$/, '$1');
        found = {
          kind: isReference ? 'reference' : 'autolink',
          from: node.from, to: node.to, urlFrom: url.from, urlTo: url.to,
          url: isReference ? raw : resolveAutolinkUrl(raw) ?? '',
        };
        return false;
      }
    },
  });
  return found;
}

function encodeLinkDestination(url: string): string {
  // Encode characters that can terminate a destination, including unmatched parens.
  return url.replace(/[\s<>\\()|]/g, char => encodeURIComponent(char)
    .replace(/\(/g, '%28').replace(/\)/g, '%29'));
}

export function createLinkPopup(onOpenLink: OpenLinkHandler): {
  extension: Extension;
  openAt: (view: EditorView, pos: number, anchor: DOMRect) => boolean;
} {
  const plugin = ViewPlugin.fromClass(class {
    private popup: HTMLElement | null = null;
    private link: EditableLink | null = null;
    private anchor: DOMRect | null = null;
    private drag: { x: number; y: number; pos: number; moved: boolean; element: HTMLElement } | null = null;

    constructor(private view: EditorView) {
      view.dom.addEventListener('mousedown', this.onMouseDown, true);
      view.dom.addEventListener('click', this.onClick, true);
      view.dom.ownerDocument.addEventListener('mousedown', this.onOutside, true);
      view.dom.ownerDocument.addEventListener('mousemove', this.onMouseMove);
      view.dom.ownerDocument.addEventListener('mouseup', this.onMouseUp);
      view.scrollDOM.addEventListener('scroll', this.onScroll);
      window.addEventListener('resize', this.onScroll);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) this.close();
      if (update.docChanged) this.drag = null;
    }

    destroy() {
      this.close();
      this.view.dom.removeEventListener('mousedown', this.onMouseDown, true);
      this.view.dom.removeEventListener('click', this.onClick, true);
      this.view.dom.ownerDocument.removeEventListener('mousedown', this.onOutside, true);
      this.view.dom.ownerDocument.removeEventListener('mousemove', this.onMouseMove);
      this.view.dom.ownerDocument.removeEventListener('mouseup', this.onMouseUp);
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
      window.removeEventListener('resize', this.onScroll);
    }

    private onScroll = () => this.close();
    private onOutside = (event: MouseEvent) => {
      if (!this.popup?.contains(event.target as Node)) this.close();
    };

    private onMouseDown = (event: MouseEvent) => {
      const element = (event.target as HTMLElement).closest<HTMLElement>('.cm-md-link-text');
      if (!element || event.button !== 0 || event.shiftKey || event.altKey || event.detail > 1) return;
      const pos = this.view.posAtDOM(element);
      if (!editableLinkAt(this.view.state, pos)) return;
      // Capture before CodeMirror moves the caret and reveals the Markdown.
      event.preventDefault();
      event.stopPropagation();
      this.drag = { x: event.clientX, y: event.clientY, pos, moved: false, element };
    };

    private onMouseMove = (event: MouseEvent) => {
      const drag = this.drag;
      if (!drag || !(event.buttons & 1)) return;
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5 && !drag.moved) return;
      drag.moved = true;
      const head = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (head !== null) {
        this.view.dispatch({ selection: { anchor: drag.pos, head } });
        this.view.focus();
      }
    };

    private onMouseUp = (event: MouseEvent) => {
      const drag = this.drag;
      this.drag = null;
      if (!drag || drag.moved || event.button !== 0) return;
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 5) return;
      const link = editableLinkAt(this.view.state, drag.pos);
      if (!link) return;
      if (event.metaKey || event.ctrlKey) {
        if (link.url && sanitizeUrl(link.url) === link.url) onOpenLink(link.url, linkModifiers(event));
      } else {
        this.open(link, drag.element.getBoundingClientRect());
      }
    };

    private onClick = (event: MouseEvent) => {
      // The captured mouse gesture owns navigation; don't also invoke cmdClickExtension.
      if ((event.target as HTMLElement).closest('.cm-md-link-text') && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    open(link: EditableLink, anchor: DOMRect, editing = false) {
      this.close();
      this.link = link;
      this.anchor = anchor;
      const popup = document.createElement('div');
      popup.className = 'cm-link-popup';
      popup.setAttribute('role', 'dialog');
      popup.setAttribute('aria-label', 'Link');
      popup.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          this.close(true);
        }
        event.stopPropagation();
      });
      popup.addEventListener('focusout', event => {
        if (event.relatedTarget && !popup.contains(event.relatedTarget as Node)) this.close();
      });
      this.popup = popup;
      this.view.dom.append(popup);
      if (editing) this.edit();
      else this.preview();
    }

    private button(text: string, action: (event: MouseEvent) => void): HTMLButtonElement {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.addEventListener('click', action);
      return button;
    }

    private preview() {
      const { popup, link } = this;
      if (!popup || !link) return;
      popup.replaceChildren();
      const address = document.createElement('div');
      address.className = 'cm-link-address';
      address.textContent = link.url || 'No address';
      address.title = link.url;
      const actions = document.createElement('div');
      actions.className = 'cm-link-actions';
      const open = this.button('Open ↗', (event) => {
        this.close(true);
        onOpenLink(link.url, linkModifiers(event));
      });
      open.disabled = !link.url || sanitizeUrl(link.url) !== link.url;
      const edit = this.button('Edit link', () => this.edit());
      actions.append(open, edit);
      if (link.labelFrom !== undefined && !this.view.state.readOnly) {
        actions.append(this.button('Remove link', () => {
          const label = this.view.state.sliceDoc(link.labelFrom!, link.labelTo!);
          this.replace(link.from, link.to, label);
        }));
      }
      edit.disabled = this.view.state.readOnly;
      popup.append(address, actions);
      this.position();
      (open.disabled ? edit : open).focus({ preventScroll: true });
    }

    private edit() {
      const { popup, link } = this;
      if (!popup || !link || this.view.state.readOnly) return;
      popup.replaceChildren();
      const form = document.createElement('form');
      const label = document.createElement('label');
      label.textContent = 'Link address';
      const input = document.createElement('input');
      input.type = 'text';
      input.value = link.url;
      input.placeholder = 'https://example.com';
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('aria-label', 'Link address');
      label.append(input);
      const error = document.createElement('div');
      error.className = 'cm-link-error';
      error.setAttribute('role', 'alert');
      const actions = document.createElement('div');
      actions.className = 'cm-link-actions';
      const save = document.createElement('button');
      save.type = 'submit';
      save.className = 'cm-link-save';
      save.textContent = 'Save';
      actions.append(this.button('Cancel', () => this.close(true)), save);
      form.append(label, error, actions);
      form.addEventListener('submit', event => {
        event.preventDefault();
        const url = input.value.trim();
        if (!url || sanitizeUrl(url) !== url || /[\x00-\x1f\x7f]/.test(url)) {
          error.textContent = url ? 'This address cannot be opened safely.' : 'Enter a link address.';
          input.setAttribute('aria-invalid', 'true');
          this.position();
          return;
        }
        if (url === link.url) {
          this.close(true);
          return;
        }
        const encoded = encodeLinkDestination(url);
        if (link.kind !== 'autolink') {
          this.replace(link.urlFrom, link.urlTo, encoded);
        } else {
          const label = this.view.state.sliceDoc(link.urlFrom, link.urlTo);
          this.replace(link.from, link.to, `[${label}](${encoded})`);
        }
      });
      popup.append(form);
      this.position();
      input.focus({ preventScroll: true });
      input.select();
    }

    private replace(from: number, to: number, insert: string) {
      this.close();
      this.view.dispatch({
        changes: { from, to, insert },
        userEvent: 'input.link',
        annotations: isolateHistory.of('full'),
      });
      this.view.focus();
    }

    private position() {
      if (!this.popup || !this.anchor) return;
      const box = this.popup.getBoundingClientRect();
      const left = Math.max(8, Math.min(this.anchor.left, window.innerWidth - box.width - 8));
      const below = this.anchor.bottom + 6;
      const top = below + box.height <= window.innerHeight - 8 ? below : Math.max(8, this.anchor.top - box.height - 6);
      this.popup.style.left = `${left}px`;
      this.popup.style.top = `${top}px`;
    }

    close(focus = false) {
      this.popup?.remove();
      this.popup = null;
      this.link = null;
      this.anchor = null;
      if (focus) this.view.focus();
    }
  });

  function editLinkAtCursor(view: EditorView): boolean {
    const link = editableLinkAt(view.state, view.state.selection.main.head);
    if (!link || view.state.readOnly) return false;
    const coords = view.coordsAtPos(link.from);
    if (!coords) return false;
    const anchor = DOMRect.fromRect({
      x: coords.left,
      y: coords.top,
      width: 1,
      height: coords.bottom - coords.top,
    });
    view.plugin(plugin)?.open(link, anchor, true);
    return true;
  }

  function openAt(view: EditorView, pos: number, anchor: DOMRect): boolean {
    const link = editableLinkAt(view.state, pos);
    if (!link) return false;
    view.plugin(plugin)?.open(link, anchor);
    return true;
  }

  const extension = [
    plugin,
    Prec.high(keymap.of([{ key: 'Mod-k', run: editLinkAtCursor }])),
  ];
  return { extension, openAt };
}
