import { EditorState, RangeSet, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { renderMath } from '../math-renderer';
import { sanitizeUrl } from '../sanitize-url';
import { revealChanged, revealRanges } from '../reveal';

interface FootnoteReference {
  id: string;
  from: number;
  to: number;
}

interface FootnoteDefinition {
  id: string;
  from: number;
  to: number;
  labelFrom: number;
  labelTo: number;
  content: string;
}

interface CodeRange {
  from: number;
  to: number;
}

interface FootnoteIndex {
  references: FootnoteReference[];
  definitions: FootnoteDefinition[];
  definitionsById: Map<string, FootnoteDefinition>;
  referencedIds: Set<string>;
  numbersById: Map<string, number>;
}

interface DecorationRange {
  from: number;
  to: number;
  decoration: Decoration;
}

const FULL_PARSE_TIMEOUT_MS = 100;
const FOOTNOTE_ACTION_TO_DEFINITION = 'to-definition';
const FOOTNOTE_ACTION_TO_REFERENCE = 'to-reference';
const footnoteReferencePattern = /\[\^([^\]\s]+)\]/g;
const footnoteDefinitionPattern = /^([ \t]{0,3}\[\^([^\]\s]+)\]:[ \t]*)(.*)$/;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineMarkdown(text: string): string {
  const placeholders: string[] = [];
  // Placeholders nest (a link label holds code or maths), so restore deeply;
  // the depth cap is a backstop, as each one only holds earlier ones.
  const restore = (html: string, depth: number): string =>
    html.replace(/\x00FN(\d+)\x00/g, (_match, index: string) =>
      depth > placeholders.length ? '' : restore(placeholders[parseInt(index, 10)] ?? '', depth + 1));
  // NUL becomes U+FFFD (CommonMark), so the text cannot forge a placeholder.
  return restore(renderInlineWithPlaceholders(text.replace(/\x00/g, '�'), placeholders, new Map()), 0);
}

/**
 * A link destination or title as plain text: backslash escapes back to their
 * characters, or null when it holds code or maths, which never belong there.
 */
function placeholdersToText(text: string, escapes: Map<number, string>): string | null {
  const plain = text.replace(/\x00FN(\d+)\x00/g, (match, index: string) => escapes.get(parseInt(index, 10)) ?? match);
  return plain.includes('\x00') ? null : plain;
}

function renderInlineWithPlaceholders(text: string, placeholders: string[], escapes: Map<number, string>): string {
  const placeholder = (html: string): string => {
    const index = placeholders.length;
    placeholders.push(html);
    return `\x00FN${index}\x00`;
  };

  let processed = text;

  processed = processed.replace(/`([^`]+)`/g, (_match, code: string) =>
    placeholder(`<code>${escapeHtml(code)}</code>`)
  );
  // math.ts's Pandoc delimiter rules: dollar amounts and \$ stay text.
  processed = processed.replace(
    /(?<![$\\])\$(?![\s$])((?:[^$\\]|\\.)+?)(?<=\S)\$(?![\d$])/g,
    (_match, latex: string) => placeholder(renderMath(latex, false))
  );
  // Backslash escapes (after code and maths, which keep their backslashes):
  // the character shows literally and starts no emphasis or link.
  processed = processed.replace(/\\([!-/:-@[-`{-~])/g, (_match, ch: string) => {
    escapes.set(placeholders.length, ch);
    return placeholder(escapeHtml(ch));
  });
  processed = processed.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (match, label: string, rawUrl: string, rawTitle?: string) => {
      // The destination is sanitized as the characters it stands for
      // (javascript\:… is javascript:…); code or maths in it, or in the
      // title, leaves the whole link as text.
      const url = placeholdersToText(rawUrl, escapes);
      const title = rawTitle === undefined ? '' : placeholdersToText(rawTitle, escapes);
      if (url === null || title === null) return match;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      // The label shares the placeholders its code and maths already became.
      return placeholder(
        `<a href="${escapeHtml(sanitizeUrl(url))}"${titleAttr}>${renderInlineWithPlaceholders(label, placeholders, escapes)}</a>`
      );
    }
  );

  let html = escapeHtml(processed);
  html = html.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_]+?)__/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*]+?)\*(?!\*)/g, '$1<em>$2</em>');
  html = html.replace(/(^|[^_])_([^_]+?)_(?!_)/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~]+?)~~/g, '<del>$1</del>');
  html = html.replace(/==([^=]+?)==/g, '<span class="cm-md-highlight">$1</span>');
  return html;
}

function renderFootnoteContent(content: string): string {
  const paragraphs = content
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);

  if (paragraphs.length === 0) {
    return '<p></p>';
  }

  return paragraphs
    .map((paragraph) => `<p>${renderInlineMarkdown(paragraph.replace(/\n/g, ' '))}</p>`)
    .join('');
}

export class FootnoteReferenceWidget extends WidgetType {
  constructor(
    public readonly number: number,
    public readonly id: string,
    private readonly missingDefinition: boolean,
    private readonly referenceFrom: number,
    private readonly definitionFrom: number | null
  ) {
    super();
  }

  eq(other: FootnoteReferenceWidget): boolean {
    return (
      this.number === other.number &&
      this.id === other.id &&
      this.missingDefinition === other.missingDefinition &&
      this.referenceFrom === other.referenceFrom &&
      this.definitionFrom === other.definitionFrom
    );
  }

  toDOM(): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = this.missingDefinition
      ? 'cm-md-footnote-ref cm-md-footnote-missing'
      : 'cm-md-footnote-ref';
    button.textContent = String(this.number);
    button.title = this.missingDefinition
      ? `Missing footnote definition: ${this.id}`
      : `Jump to footnote ${this.number}`;
    button.setAttribute('aria-label', button.title);
    button.dataset.footnoteAction = FOOTNOTE_ACTION_TO_DEFINITION;
    button.dataset.footnoteId = this.id;
    button.dataset.referenceFrom = String(this.referenceFrom);
    if (this.definitionFrom !== null) {
      button.dataset.definitionFrom = String(this.definitionFrom);
    }
    return button;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

export class FootnoteDefinitionWidget extends WidgetType {
  constructor(
    public readonly number: number,
    public readonly id: string,
    public readonly content: string,
    private readonly unreferenced: boolean
  ) {
    super();
  }

  eq(other: FootnoteDefinitionWidget): boolean {
    return (
      this.number === other.number &&
      this.id === other.id &&
      this.content === other.content &&
      this.unreferenced === other.unreferenced
    );
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = this.unreferenced
      ? 'cm-md-footnote-definition cm-md-footnote-unreferenced'
      : 'cm-md-footnote-definition';

    const nav = document.createElement('div');
    nav.className = 'cm-md-footnote-nav';

    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'cm-md-footnote-back';
    back.title = this.unreferenced
      ? `No reference found for footnote ${this.number}`
      : `Back to footnote reference ${this.number}`;
    back.setAttribute('aria-label', back.title);
    back.dataset.footnoteAction = FOOTNOTE_ACTION_TO_REFERENCE;
    back.dataset.footnoteId = this.id;
    if (this.unreferenced) {
      back.disabled = true;
    }

    const number = document.createElement('div');
    number.className = 'cm-md-footnote-number';
    number.textContent = String(this.number);

    const label = document.createElement('span');
    label.className = 'cm-md-footnote-back-label';
    label.textContent = 'Back';

    back.append(number, label);
    nav.append(back);

    const body = document.createElement('div');
    body.className = 'cm-md-footnote-body';
    body.innerHTML = renderFootnoteContent(this.content);

    wrapper.append(nav, body);
    return wrapper;
  }

  get estimatedHeight(): number {
    const lineCount = Math.max(1, this.content.split('\n').length);
    const paragraphCount = Math.max(
      1,
      this.content.split(/\n{2,}/).filter((paragraph) => paragraph.trim()).length
    );

    return 36 + lineCount * 24 + Math.max(0, paragraphCount - 1) * 10;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function getCodeRanges(state: EditorState): CodeRange[] {
  const ranges: CodeRange[] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_TIMEOUT_MS) ?? syntaxTree(state);

  tree.iterate({
    enter(node) {
      if (node.name === 'FencedCode' || node.name === 'InlineCode' || node.name === 'CodeBlock') {
        ranges.push({ from: node.from, to: node.to });
      }
    },
  });

  return ranges;
}

function overlapsRange(from: number, to: number, ranges: CodeRange[]): boolean {
  return ranges.some((range) => from < range.to && to > range.from);
}

function isIndentedContinuation(text: string): boolean {
  return text.startsWith('\t') || /^ {4,}/.test(text);
}

function stripContinuationIndent(text: string): string {
  if (text.startsWith('\t')) {
    return text.slice(1);
  }
  return text.replace(/^ {4}/, '');
}

function isDefinitionLabel(from: number, to: number, definitions: FootnoteDefinition[]): boolean {
  return definitions.some((definition) => from >= definition.labelFrom && to <= definition.labelTo);
}

function isSelectionInRange(state: EditorState, from: number, to: number): boolean {
  return revealRanges(state).some((range) => {
    if (range.empty) {
      return range.from >= from && range.from <= to;
    }
    return range.from < to && range.to > from;
  });
}

function collectFootnoteDefinitions(state: EditorState, codeRanges: CodeRange[]): FootnoteDefinition[] {
  const definitions: FootnoteDefinition[] = [];

  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const line = state.doc.line(lineNumber);
    const match = footnoteDefinitionPattern.exec(line.text);
    if (!match) {
      continue;
    }

    // A "[^id]: ..." line inside a fenced/inline code block is code text, not
    // a footnote definition. References already skip code ranges; definitions
    // must too, otherwise the line renders as a definition widget overlapping
    // the code-block decoration.
    if (overlapsRange(line.from, line.to, codeRanges)) {
      continue;
    }

    const id = match[2];
    const labelOffset = match[1].indexOf('[^');
    const labelFrom = line.from + labelOffset;
    const labelTo = labelFrom + id.length + 3;
    const contentLines = [match[3]];
    let to = line.to;
    let nextLineNumber = lineNumber + 1;

    while (nextLineNumber <= state.doc.lines) {
      const nextLine = state.doc.line(nextLineNumber);

      if (isIndentedContinuation(nextLine.text)) {
        contentLines.push(stripContinuationIndent(nextLine.text));
        to = nextLine.to;
        nextLineNumber++;
        continue;
      }

      if (nextLine.text.trim() === '' && nextLineNumber < state.doc.lines) {
        const followingLine = state.doc.line(nextLineNumber + 1);
        if (isIndentedContinuation(followingLine.text)) {
          contentLines.push('');
          to = nextLine.to;
          nextLineNumber++;
          continue;
        }
      }

      break;
    }

    definitions.push({
      id,
      from: line.from,
      to,
      labelFrom,
      labelTo,
      content: contentLines.join('\n').trim(),
    });
    lineNumber = nextLineNumber - 1;
  }

  return definitions;
}

function collectFootnoteReferences(
  state: EditorState,
  definitions: FootnoteDefinition[],
  codeRanges: CodeRange[]
): FootnoteReference[] {
  const references: FootnoteReference[] = [];
  const doc = state.doc.toString();
  let match: RegExpExecArray | null;

  footnoteReferencePattern.lastIndex = 0;
  while ((match = footnoteReferencePattern.exec(doc)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
    if (overlapsRange(from, to, codeRanges)) {
      continue;
    }
    if (isDefinitionLabel(from, to, definitions)) {
      continue;
    }
    references.push({ id: match[1], from, to });
  }

  return references;
}

function buildFootnoteIndex(state: EditorState): FootnoteIndex {
  const codeRanges = getCodeRanges(state);
  const definitions = collectFootnoteDefinitions(state, codeRanges);
  const references = collectFootnoteReferences(state, definitions, codeRanges);
  const definitionsById = new Map<string, FootnoteDefinition>();
  const referencedIds = new Set<string>();
  const numbersById = new Map<string, number>();

  for (const definition of definitions) {
    if (!definitionsById.has(definition.id)) {
      definitionsById.set(definition.id, definition);
    }
  }

  for (const reference of references) {
    referencedIds.add(reference.id);

    if (!numbersById.has(reference.id)) {
      numbersById.set(reference.id, numbersById.size + 1);
    }
  }

  for (const definition of definitions) {
    if (!numbersById.has(definition.id)) {
      numbersById.set(definition.id, numbersById.size + 1);
    }
  }

  return { references, definitions, definitionsById, referencedIds, numbersById };
}

function parsePosition(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }

  const position = Number(value);
  return Number.isFinite(position) ? position : null;
}

/** Each footnote definition's source, label and continuation lines included. */
export function findFootnoteDefinitionRanges(state: EditorState): { from: number; to: number }[] {
  return collectFootnoteDefinitions(state, getCodeRanges(state)).map(({ from, to }) => ({ from, to }));
}

export function findFootnoteDefinitionPosition(state: EditorState, id: string): number | null {
  return buildFootnoteIndex(state).definitionsById.get(id)?.from ?? null;
}

export function findFootnoteReferencePosition(
  state: EditorState,
  id: string,
  preferredFrom?: number
): number | null {
  const references = buildFootnoteIndex(state).references.filter((reference) => reference.id === id);
  if (references.length === 0) {
    return null;
  }

  const preferred = references.find((reference) => reference.from === preferredFrom);
  return (preferred ?? references[0]).from;
}

function scrollToPosition(view: EditorView, position: number): void {
  view.dispatch({
    effects: EditorView.scrollIntoView(position, { y: 'center' }),
  });
  view.focus();
}

export const footnoteNavigation = ViewPlugin.fromClass(
  class {
    private lastReferenceById = new Map<string, number>();
    private handler: (event: MouseEvent) => void;

    constructor(private view: EditorView) {
      this.handler = this.onMouseDown.bind(this);
      this.view.dom.addEventListener('mousedown', this.handler, true);
    }

    destroy(): void {
      this.view.dom.removeEventListener('mousedown', this.handler, true);
    }

    private onMouseDown(event: MouseEvent): void {
      const target = (event.target as Element | null)?.closest(
        '[data-footnote-action]'
      ) as HTMLElement | null;
      if (!target || !this.view.dom.contains(target)) {
        return;
      }

      const id = target.dataset.footnoteId;
      if (!id) {
        return;
      }

      switch (target.dataset.footnoteAction) {
        case FOOTNOTE_ACTION_TO_DEFINITION:
          this.navigateToDefinition(event, target, id);
          break;
        case FOOTNOTE_ACTION_TO_REFERENCE:
          this.navigateToReference(event, id);
          break;
      }
    }

    private navigateToDefinition(event: MouseEvent, target: HTMLElement, id: string): void {
      const referenceFrom = parsePosition(target.dataset.referenceFrom);
      const definitionFrom =
        parsePosition(target.dataset.definitionFrom) ??
        findFootnoteDefinitionPosition(this.view.state, id);

      if (definitionFrom === null) {
        return;
      }

      if (referenceFrom !== null) {
        this.lastReferenceById.set(id, referenceFrom);
      }

      event.preventDefault();
      event.stopPropagation();
      scrollToPosition(this.view, definitionFrom);
    }

    private navigateToReference(event: MouseEvent, id: string): void {
      const referenceFrom = findFootnoteReferencePosition(
        this.view.state,
        id,
        this.lastReferenceById.get(id)
      );
      if (referenceFrom === null) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      scrollToPosition(this.view, referenceFrom);
    }
  }
);

export function buildFootnoteDecorations(state: EditorState): DecorationSet {
  const index = buildFootnoteIndex(state);
  const decorations: DecorationRange[] = [];

  for (const reference of index.references) {
    if (isSelectionInRange(state, reference.from, reference.to)) {
      continue;
    }

    const definition = index.definitionsById.get(reference.id);
    decorations.push({
      from: reference.from,
      to: reference.to,
      decoration: Decoration.replace({
        widget: new FootnoteReferenceWidget(
          index.numbersById.get(reference.id) ?? 1,
          reference.id,
          !definition,
          reference.from,
          definition?.from ?? null
        ),
      }),
    });
  }

  for (const definition of index.definitions) {
    if (isSelectionInRange(state, definition.from, definition.to)) {
      continue;
    }

    decorations.push({
      from: definition.from,
      to: definition.to,
      decoration: Decoration.replace({
        widget: new FootnoteDefinitionWidget(
          index.numbersById.get(definition.id) ?? 1,
          definition.id,
          definition.content,
          !index.referencedIds.has(definition.id)
        ),
        block: true,
      }),
    });
  }

  return RangeSet.of(
    decorations.map((decoration) => decoration.decoration.range(decoration.from, decoration.to)),
    true
  );
}

export const footnoteDecorationField = StateField.define<DecorationSet>({
  create(state) {
    return buildFootnoteDecorations(state);
  },
  update(value, tr) {
    if (tr.docChanged || tr.selection || revealChanged(tr)) {
      return buildFootnoteDecorations(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
