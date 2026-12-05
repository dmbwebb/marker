import { EditorState, Facet, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { sanitizeUrl } from '../sanitize-url';
import { revealSelection } from '../reveal';

/** Resolves an image source as written in the document to a URL to show, or null. */
export type ImageLoader = (src: string) => Promise<string | null>;

/**
 * How images render: 'url' points the <img> at the source resolved against
 * the base URI (Marker.app, VS Code); 'text' shows `[Image: alt]` and never
 * fetches; a loader lets the host fetch the image and hand back a URL.
 */
export type ImageMode = 'url' | 'text' | ImageLoader;

export const imageMode = Facet.define<ImageMode, ImageMode>({
  combine: values => values[0] ?? 'url',
});

// State for base URI (for resolving relative image paths to webview URIs)
export const setBaseUri = StateEffect.define<string>();
export const baseUriField = StateField.define<string>({
  create: () => '',
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setBaseUri)) return e.value;
    }
    return value;
  },
});

const absoluteUriPattern = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

export function resolveImageUrl(src: string, baseUri: string): string {
  if (absoluteUriPattern.test(src)) {
    return src;
  }

  if (!baseUri) {
    return src;
  }

  const base = baseUri.endsWith('/') ? baseUri : `${baseUri}/`;
  try {
    return new URL(src, base).href;
  } catch {
    return base + src;
  }
}

/**
 * Resolves the clickable href for an autolink's URL text, or null if the URL
 * is unsafe (javascript:, data:, vbscript:). The Lezer URL node text is
 * exactly what appears in the document, so GFM bare autolinks omit the scheme
 * for `www.` and email forms ("www.foo.com", "a@b.com") and need https:// /
 * mailto: prepended; angle autolinks (<url>) and bare http(s) autolinks keep
 * the scheme they were written with.
 */
export function resolveAutolinkUrl(urlText: string): string | null {
  let href: string;
  if (absoluteUriPattern.test(urlText)) {
    href = urlText;
  } else if (/^www\./i.test(urlText)) {
    href = `https://${urlText}`;
  } else if (urlText.includes('@')) {
    href = `mailto:${urlText}`;
  } else {
    href = urlText;
  }
  return sanitizeUrl(href) === '#' ? null : href;
}

class ImageWidget extends WidgetType {
  /**
   * @param src the source resolved against the base URI ('url' mode)
   * @param written the source exactly as written in the document
   */
  constructor(private src: string, private alt: string, private written: string, private mode: ImageMode) {
    super();
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-image-widget';
    const mode = this.mode;
    if (mode === 'text') {
      wrapper.textContent = `[Image: ${this.alt || 'image'}]`;
      wrapper.className = 'cm-md-image-widget cm-md-image-error';
      wrapper.title = this.written;
      return wrapper;
    }
    const img = document.createElement('img');
    img.alt = this.alt;
    if (this.alt) {
      img.title = this.alt;
    }
    if (mode === 'url') {
      img.src = this.src;
      img.onerror = (): void => {
        wrapper.textContent = `[Image: ${this.alt || this.src}]`;
        wrapper.className = 'cm-md-image-widget cm-md-image-error';
      };
    } else {
      const unavailable = (): void => {
        wrapper.textContent = this.alt ? `${this.alt} · Image unavailable` : 'Image unavailable';
        wrapper.className = 'cm-md-image-widget cm-md-image-error';
        wrapper.title = this.written;
      };
      img.onerror = unavailable;
      mode(this.written).then(url => {
        if (url) img.src = url;
        else unavailable();
      }, unavailable);
    }
    wrapper.appendChild(img);
    return wrapper;
  }

  eq(other: ImageWidget): boolean {
    return this.src === other.src && this.alt === other.alt && this.written === other.written && this.mode === other.mode;
  }

  get estimatedHeight(): number {
    return 200;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const hiddenReplace = Decoration.replace({});
const linkTextMark = Decoration.mark({ class: 'cm-md-link-text' });
const imageTextMark = Decoration.mark({ class: 'cm-md-image-text' });

interface DecorationRange {
  from: number;
  to: number;
  decoration: Decoration;
}

interface LinkElement {
  type: 'link' | 'image';
  from: number;
  to: number;
  // Positions of the sub-parts
  labelFrom: number; // start of [ or ![
  labelTo: number; // end of label text (before ])
  urlFrom: number; // start of (
  urlTo: number; // end of )
  destFrom: number; // the destination itself (Lezer URL node), no title
  destTo: number;
}

function findLinks(state: EditorState): LinkElement[] {
  const elements: LinkElement[] = [];
  const tree = syntaxTree(state);

  tree.iterate({
    enter(node) {
      if (node.name === 'Link' || node.name === 'Image') {
        const isImage = node.name === 'Image';

        // Derive boundaries from the Lezer URL child, not string scanning.
        // `indexOf(']')`/`lastIndexOf(')')` mis-parse a label containing `]`
        // (e.g. `![alt [x]](src)`) or a URL containing `)`. Inline `[...](...)`
        // links always have a URL child; reference/shortcut links don't and are
        // intentionally skipped (no `(url)` to collapse).
        const urlNode = node.node.getChild('URL');
        if (!urlNode) return;

        const marks = node.node.getChildren('LinkMark');
        const openParen = marks.find(mark => state.sliceDoc(mark.from, mark.to) === '(')?.from;
        const labelTo = marks.find(mark => state.sliceDoc(mark.from, mark.to) === ']')?.from;
        if (openParen === undefined || labelTo === undefined) return;
        if (labelTo < node.from) return; // malformed

        elements.push({
          type: isImage ? 'image' : 'link',
          from: node.from,
          to: node.to,
          labelFrom: node.from, // [ or ![
          labelTo, // position of the label-closing ]
          urlFrom: openParen, // position of (
          urlTo: node.to, // position after ) (end of the Link/Image node)
          destFrom: urlNode.from,
          destTo: urlNode.to,
        });
      }
    },
  });

  return elements;
}

interface AutolinkElement {
  from: number; // start of the construct (includes < for angle autolinks)
  to: number; // end of the construct (includes >)
  urlFrom: number; // start of the URL text
  urlTo: number; // end of the URL text
}

function findAutolinks(state: EditorState): AutolinkElement[] {
  const elements: AutolinkElement[] = [];
  const tree = syntaxTree(state);

  tree.iterate({
    enter(node) {
      if (node.name === 'Autolink') {
        // CommonMark angle autolink <https://x.com> — LinkMark children are
        // the <> delimiters; the URL child sits between them.
        const urlNode = node.node.getChild('URL');
        if (!urlNode) return;
        elements.push({
          from: node.from,
          to: node.to,
          urlFrom: urlNode.from,
          urlTo: urlNode.to,
        });
      } else if (node.name === 'URL') {
        // GFM bare autolink (https://…, www.…, a@b.com) — a plain URL node in
        // flow content with no wrapper or delimiters. Skip URL nodes anywhere
        // inside Link/Image (decorated by findLinks; an extra mark would double
        // up — emphasis in a label nests the URL deeper than one level, e.g.
        // [*https://x.com*](…)) and inside Autolink (handled above). URLs in
        // LinkReference definitions have no such ancestor and stay styled.
        for (let parent = node.node.parent; parent; parent = parent.parent) {
          if (parent.name === 'Link' || parent.name === 'Image' || parent.name === 'Autolink') {
            return;
          }
        }
        elements.push({ from: node.from, to: node.to, urlFrom: node.from, urlTo: node.to });
      }
    },
  });

  return elements;
}

function isCursorInElement(state: EditorState, element: { from: number; to: number }): boolean {
  const sel = revealSelection(state);
  if (!sel) return false;
  if (sel.empty) {
    return sel.from >= element.from && sel.to <= element.to;
  }
  // A non-empty selection reveals any link it touches (Obsidian-style); see
  // inline.ts for the rationale. Inclusive bounds match cursor-at-boundary.
  return sel.from <= element.to && sel.to >= element.from;
}

export function getLinkDecorations(state: EditorState): DecorationSet {
  const links = findLinks(state);
  const baseUri = state.field(baseUriField, false) || '';
  const mode = state.facet(imageMode);
  const decorations: DecorationRange[] = [];

  for (const link of links) {
    const cursorInside = isCursorInElement(state, link);
    const prefixLength = link.type === 'image' ? 2 : 1; // ![ vs [

    if (link.type === 'image') {
      const altText = state.doc.sliceString(link.from + prefixLength, link.labelTo);
      const written = state.doc.sliceString(link.destFrom, link.destTo).replace(/^<([\s\S]*)>$/, '$1');
      // The destination alone: the text between the parentheses also holds
      // any title (`"Weekly visits"`) and the <> of an angle destination.
      const resolvedUrl = resolveImageUrl(written, baseUri);
      const widget = new ImageWidget(resolvedUrl, altText, written, mode);

      if (!cursorInside) {
        // Replace entire image syntax with rendered image widget.
        decorations.push({
          from: link.from,
          to: link.to,
          decoration: Decoration.replace({ widget }),
        });
        continue;
      }

      decorations.push({
        from: link.from,
        to: link.from,
        decoration: Decoration.widget({ widget, side: -1 }),
      });
    }

    // Regular link, or active image — existing text remains editable.
    const textFrom = link.from + prefixLength;
    const textTo = link.labelTo;

    // Style the label text
    if (textFrom < textTo) {
      const mark = link.type === 'image' ? imageTextMark : linkTextMark;
      decorations.push({ from: textFrom, to: textTo, decoration: mark });
    }

    // Hide syntax when cursor is NOT inside
    if (!cursorInside) {
      // Hide prefix: [ or ![
      decorations.push({
        from: link.from,
        to: link.from + prefixLength,
        decoration: hiddenReplace,
      });

      // Hide ](url) — from ] to end
      decorations.push({
        from: link.labelTo,
        to: link.to,
        decoration: hiddenReplace,
      });
    }
  }

  for (const auto of findAutolinks(state)) {
    const urlText = state.doc.sliceString(auto.urlFrom, auto.urlTo);
    if (resolveAutolinkUrl(urlText) === null) {
      continue; // unsafe scheme (javascript: etc.) — leave as plain text
    }

    // Style the URL text as a link (same class as [text](url) labels)
    if (auto.urlFrom < auto.urlTo) {
      decorations.push({ from: auto.urlFrom, to: auto.urlTo, decoration: linkTextMark });
    }

    // Angle autolinks: hide the <> delimiters when the cursor is outside.
    // Bare autolinks have no delimiters, so there is nothing to hide/reveal.
    const isAngle = auto.urlFrom > auto.from;
    if (isAngle && !isCursorInElement(state, auto)) {
      decorations.push({ from: auto.from, to: auto.urlFrom, decoration: hiddenReplace });
      decorations.push({ from: auto.urlTo, to: auto.to, decoration: hiddenReplace });
    }
  }

  // Let CodeMirror sort by from + startSide: a linked image's replace and its
  // link's label mark share a start, and a manual sort by from/to throws.
  return RangeSet.of(
    decorations.map((d) => d.decoration.range(d.from, d.to)),
    true
  );
}
