import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import {
  ensureSyntaxTree,
  syntaxTree,
  highlightingFor,
  LanguageDescription,
  LanguageSupport,
} from '@codemirror/language';
import { tags as t, highlightTree, type Tag } from '@lezer/highlight';
import { languages } from '@codemirror/language-data';
import {
  codeLanguages,
  codeHighlightStyle,
  codeHighlighting,
} from '../../src/webview/code-highlight';
import { getBlockDecorations } from '../../src/webview/decorations/blocks';

function createState(doc: string, cursorPos?: number) {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM], codeLanguages })],
    selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
  });
}

function getTree(state: EditorState) {
  return ensureSyntaxTree(state, state.doc.length, 5000) ?? syntaxTree(state);
}

/** Node names from a plain iterate() walk (does NOT enter overlay mounts). */
function iterateNames(state: EditorState): string[] {
  const names: string[] = [];
  getTree(state).iterate({
    enter(node) {
      names.push(node.name);
    },
  });
  return names;
}

/** Ancestor chain (innermost first) at pos — resolveInner DOES enter mounts. */
function innerChain(state: EditorState, pos: number): string[] {
  const names: string[] = [];
  for (let n: ReturnType<ReturnType<typeof getTree>['resolveInner']> | null = getTree(
    state
  ).resolveInner(pos, 1); n; n = n.parent) {
    names.push(n.name);
  }
  return names;
}

async function loadLanguage(info: string): Promise<LanguageDescription> {
  const desc = LanguageDescription.matchLanguageName(codeLanguages, info);
  expect(desc, `expected registry match for ${JSON.stringify(info)}`).not.toBeNull();
  await desc!.load();
  return desc!;
}

interface Span {
  from: number;
  to: number;
  classes: string;
}

function highlightSpans(state: EditorState): Span[] {
  const spans: Span[] = [];
  highlightTree(getTree(state), codeHighlightStyle, (from, to, classes) => {
    spans.push({ from, to, classes });
  });
  return spans;
}

function spanAt(spans: Span[], pos: number): Span | undefined {
  return spans.find((s) => s.from <= pos && pos < s.to);
}

// ---------------------------------------------------------------------------
// Discovery tests — pin down Lezer facts the rest of the suite relies on.
// ---------------------------------------------------------------------------

describe('discovery: nested parse tree inside fenced code', () => {
  it('iterate() walks markdown nodes only — overlay mounts are not entered', async () => {
    await loadLanguage('python');
    const state = createState('```python\ndef foo():\n    return 1\n```\n');
    // The nested python tree is an *overlay* mount on CodeText; a default
    // iterate() shows the markdown shell only.
    expect(iterateNames(state)).toEqual([
      'Document',
      'FencedCode',
      'CodeMark',
      'CodeInfo',
      'CodeText',
      'CodeMark',
    ]);
  });

  it('resolveInner() enters the mounted python tree', async () => {
    await loadLanguage('python');
    const state = createState('```python\ndef foo():\n    return 1\n```\n');
    // pos 10 is the "d" of "def" (CodeText starts at 10).
    const chain = innerChain(state, 10);
    expect(chain).toEqual(['def', 'FunctionDefinition', 'Script', 'FencedCode', 'Document']);
  });
});

// ---------------------------------------------------------------------------
// Registry / alias resolution
// ---------------------------------------------------------------------------

describe('codeLanguages registry', () => {
  const aliasCases: [string, string][] = [
    ['js', 'JavaScript'],
    ['javascript', 'JavaScript'],
    ['ts', 'TypeScript'],
    ['typescript', 'TypeScript'],
    ['jsx', 'JSX'],
    ['tsx', 'TSX'],
    ['py', 'Python'],
    ['python', 'Python'],
    ['r', 'R'],
    ['bash', 'Shell'],
    ['sh', 'Shell'],
    ['zsh', 'Shell'],
    ['shell', 'Shell'],
    ['yml', 'YAML'],
    ['yaml', 'YAML'],
    ['tex', 'LaTeX'],
    ['latex', 'LaTeX'],
    ['json', 'JSON'],
    ['html', 'HTML'],
    ['css', 'CSS'],
    ['c', 'C'],
    ['cpp', 'C++'],
    ['c++', 'C++'],
    ['java', 'Java'],
    ['rust', 'Rust'],
    ['go', 'Go'],
    ['sql', 'SQL'],
    ['markdown', 'Markdown'],
  ];

  for (const [alias, name] of aliasCases) {
    it(`resolves \`\`\`${alias} to ${name}`, () => {
      const desc = LanguageDescription.matchLanguageName(codeLanguages, alias);
      expect(desc?.name).toBe(name);
    });
  }

  it('matches case-insensitively (PY, Python)', () => {
    expect(LanguageDescription.matchLanguageName(codeLanguages, 'PY')?.name).toBe('Python');
    expect(LanguageDescription.matchLanguageName(codeLanguages, 'Python')?.name).toBe('Python');
  });

  it('does NOT match mermaid — those blocks belong to the mermaid StateField', () => {
    expect(LanguageDescription.matchLanguageName(codeLanguages, 'mermaid')).toBeNull();
    expect(LanguageDescription.matchLanguageName(codeLanguages, 'mermaid', false)).toBeNull();
  });

  it('returns null for unknown languages', () => {
    expect(LanguageDescription.matchLanguageName(codeLanguages, 'notareallanguage')).toBeNull();
  });

  it('covers every @codemirror/language-data entry', () => {
    expect(codeLanguages.length).toBe(languages.length);
    const names = new Set(codeLanguages.map((d) => d.name));
    for (const base of languages) {
      expect(names.has(base.name)).toBe(true);
    }
  });

  it('the augmented Python entry keeps its extensions and still loads', async () => {
    const desc = LanguageDescription.matchLanguageName(codeLanguages, 'py')!;
    expect(desc.extensions).toContain('py');
    const support = await desc.load();
    expect(support).toBeInstanceOf(LanguageSupport);
  });
});

// ---------------------------------------------------------------------------
// Nested parsing inside fenced code blocks
// ---------------------------------------------------------------------------

describe('nested parsing inside fenced code', () => {
  it('parses python inside ```python after the description is loaded', async () => {
    await loadLanguage('python');
    const doc = '```python\ndef foo():\n    return 1\n```\n';
    const state = createState(doc);
    const chain = innerChain(state, doc.indexOf('def'));
    expect(chain).toContain('Script');
    expect(chain).toContain('FunctionDefinition');
  });

  it('keeps the markdown fence structure (CodeMark/CodeInfo) intact', async () => {
    await loadLanguage('python');
    const state = createState('```python\ndef foo():\n    return 1\n```\n');
    const names = iterateNames(state);
    expect(names.filter((n) => n === 'CodeMark')).toHaveLength(2);
    expect(names).toContain('CodeInfo');
    expect(names).toContain('FencedCode');
  });

  it('parses via the py alias', async () => {
    await loadLanguage('py');
    const doc = '```py\nx = 42\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('42'))).toContain('Script');
  });

  it('parses with an uppercase info string (```PY)', async () => {
    await loadLanguage('py');
    const doc = '```PY\nx = 42\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('42'))).toContain('Script');
  });

  it('parses when the info string has trailing attributes', async () => {
    await loadLanguage('python');
    const doc = '```python title=example\nx = 42\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('42'))).toContain('Script');
  });

  it('parses javascript inside ```js', async () => {
    await loadLanguage('js');
    const doc = '```js\nconst x = 1;\n```\n';
    const state = createState(doc);
    const chain = innerChain(state, doc.indexOf('const'));
    expect(chain).toContain('Script');
    expect(chain).toContain('VariableDeclaration');
  });

  it('parses r via a legacy-modes stream parser', async () => {
    await loadLanguage('r');
    const doc = '```r\nx <- c(1, 2)\n```\n';
    const state = createState(doc);
    // StreamLanguage mounts a nested tree (top node "Document") that replaces
    // CodeText in resolveInner chains — so there are two Documents: the
    // nested r one and the outer markdown one.
    const chain = innerChain(state, doc.indexOf('x <-'));
    expect(chain).not.toContain('CodeText');
    expect(chain).toContain('FencedCode');
    expect(chain.filter((n) => n === 'Document')).toHaveLength(2);
  });

  it('parses an unterminated fence at end of document', async () => {
    await loadLanguage('python');
    const doc = '```python\ndef foo():';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('def'))).toContain('Script');
  });

  it('handles a fence at the very start and end of the document', async () => {
    await loadLanguage('js');
    const doc = '```js\nconst x = 1;\n```';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('const'))).toContain('Script');
  });

  it('handles an empty document', () => {
    const state = createState('');
    expect(iterateNames(state)).toEqual(['Document']);
  });

  it('leaves unknown-language fences as plain CodeText', () => {
    const doc = '```notareallanguage\nfoo bar\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('foo'))).toContain('CodeText');
  });

  it('leaves fences without an info string as plain CodeText', () => {
    const doc = '```\nfoo bar\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('foo'))).toContain('CodeText');
  });

  it('leaves mermaid blocks as plain CodeText (no nested parse)', () => {
    const doc = '```mermaid\ngraph TD\n    A-->B\n```\n';
    const state = createState(doc);
    expect(innerChain(state, doc.indexOf('graph'))).toContain('CodeText');
  });
});

// ---------------------------------------------------------------------------
// HighlightStyle — token classes
// ---------------------------------------------------------------------------

describe('codeHighlightStyle', () => {
  const requiredTags: [string, Tag][] = [
    ['keyword', t.keyword],
    ['string', t.string],
    ['special(string)', t.special(t.string)],
    ['comment', t.comment],
    ['lineComment', t.lineComment],
    ['blockComment', t.blockComment],
    ['number', t.number],
    ['integer', t.integer],
    ['float', t.float],
    ['bool', t.bool],
    ['null', t.null],
    ['operator', t.operator],
    ['className', t.className],
    ['typeName', t.typeName],
    ['propertyName', t.propertyName],
    ['function(variableName)', t.function(t.variableName)],
    ['definition(variableName)', t.definition(t.variableName)],
    ['regexp', t.regexp],
    ['meta', t.meta],
    ['atom', t.atom],
    ['labelName', t.labelName],
  ];

  for (const [label, tag] of requiredTags) {
    it(`assigns a class to ${label}`, () => {
      expect(codeHighlightStyle.style([tag])).toBeTruthy();
    });
  }

  it('styles comments in italic', () => {
    const commentSpec = codeHighlightStyle.specs.find(
      (spec) => Array.isArray(spec.tag) && spec.tag.includes(t.comment)
    );
    expect(commentSpec?.fontStyle).toBe('italic');
  });

  it('line and block comments share the comment class', () => {
    const commentClass = codeHighlightStyle.style([t.comment]);
    expect(codeHighlightStyle.style([t.lineComment])).toBe(commentClass);
    expect(codeHighlightStyle.style([t.blockComment])).toBe(commentClass);
  });

  it('integer and float share the number class', () => {
    const numberClass = codeHighlightStyle.style([t.number]);
    expect(codeHighlightStyle.style([t.integer])).toBe(numberClass);
    expect(codeHighlightStyle.style([t.float])).toBe(numberClass);
  });

  it('every color rule uses a theme-aware --vscode-* variable with a hex fallback', () => {
    const colorSpecs = codeHighlightStyle.specs.filter((spec) => spec.tag !== t.processingInstruction);
    expect(colorSpecs.length).toBeGreaterThanOrEqual(11);
    for (const spec of colorSpecs) {
      expect(spec.color, `spec for ${spec.tag}`).toMatch(
        /^var\(--vscode-[a-zA-Z-]+, #[0-9a-f]{3,6}\)$/
      );
    }
  });

  // Prose tags belong to the markdown decoration modules — this style must
  // not touch them, or the two systems fight over the same spans.
  const proseTags: [string, Tag][] = [
    ['heading', t.heading],
    ['heading1', t.heading1],
    ['heading2', t.heading2],
    ['emphasis', t.emphasis],
    ['strong', t.strong],
    ['link', t.link],
    ['monospace', t.monospace],
    ['url', t.url],
    ['strikethrough', t.strikethrough],
    ['contentSeparator', t.contentSeparator],
    ['quote', t.quote],
  ];

  for (const [label, tag] of proseTags) {
    it(`does NOT assign a class to markdown prose tag ${label}`, () => {
      expect(codeHighlightStyle.style([tag])).toBeNull();
    });
  }

  // processingInstruction (markdown's HeaderMark/EmphasisMark/ListMark/
  // CodeMark/…) is a child of meta in lezer's tag hierarchy, so it needs an
  // explicit inert override rather than no rule at all.
  it('shields markdown markers (processingInstruction) from the meta color', () => {
    const markerClass = codeHighlightStyle.style([t.processingInstruction]);
    const metaClass = codeHighlightStyle.style([t.meta]);
    expect(markerClass).not.toBe(metaClass);
    expect(markerClass).not.toContain(metaClass!);

    const overrideSpec = codeHighlightStyle.specs.find((spec) => spec.tag === t.processingInstruction);
    expect(overrideSpec).toBeDefined();
    // The override must carry NO styling — markers are owned by decorations.
    expect(Object.keys(overrideSpec!)).toEqual(['tag']);
  });
});

// ---------------------------------------------------------------------------
// codeHighlighting extension — end-to-end class assignment
// ---------------------------------------------------------------------------

describe('codeHighlighting extension', () => {
  function createHighlightingState(doc: string, cursorPos?: number) {
    return EditorState.create({
      doc,
      extensions: [markdown({ extensions: [GFM], codeLanguages }), codeHighlighting],
      selection: cursorPos !== undefined ? { anchor: cursorPos } : undefined,
    });
  }

  it('highlightingFor resolves classes through the extension', () => {
    const state = createHighlightingState('hello');
    expect(highlightingFor(state, [t.keyword])).toBe(codeHighlightStyle.style([t.keyword]));
    expect(highlightingFor(state, [t.heading])).toBeNull();
  });

  const pythonDoc = '```python\n# note\nx = 1\ns = "hi"\ndef f():\n    return True\n```\n';

  it('assigns token classes to spans inside a python block', async () => {
    await loadLanguage('python');
    const state = createHighlightingState(pythonDoc);
    const spans = highlightSpans(state);

    const expectClass = (text: string, tag: Tag) => {
      const span = spanAt(spans, pythonDoc.indexOf(text));
      expect(span, `expected a highlight span over ${JSON.stringify(text)}`).toBeDefined();
      expect(span!.classes).toBe(codeHighlightStyle.style([tag]));
    };

    expectClass('# note', t.lineComment);
    expectClass('1', t.number);
    expectClass('"hi"', t.string);
    expectClass('def', t.keyword);
    expectClass('return', t.keyword);
    expectClass('True', t.bool);
  });

  it('does not color markdown prose outside code blocks', async () => {
    await loadLanguage('python');
    const doc = '# Heading\n\n**bold** and *italic*\n\n```python\nx = 1\n```\n';
    const state = createHighlightingState(doc);
    const spans = highlightSpans(state);

    // Markdown markers (#, **, ```) carry the inert processingInstruction
    // class; every span with actual styling must be inside the fenced block
    // construct (the "python" CodeInfo is tagged labelName, so the boundary
    // is the fence start, not the code text).
    const inertClass = codeHighlightStyle.style([t.processingInstruction]);
    const fenceFrom = doc.indexOf('```python');
    for (const span of spans.filter((s) => s.classes !== inertClass)) {
      expect(span.from).toBeGreaterThanOrEqual(fenceFrom);
    }
    // Prose text itself gets no span at all.
    expect(spanAt(spans, doc.indexOf('Heading'))).toBeUndefined();
    expect(spanAt(spans, doc.indexOf('bold'))).toBeUndefined();
    expect(spanAt(spans, doc.indexOf('italic'))).toBeUndefined();
  });

  it('highlighting does not depend on cursor position', async () => {
    await loadLanguage('python');
    const outside = highlightSpans(createHighlightingState(pythonDoc, 0));
    const inside = highlightSpans(
      createHighlightingState(pythonDoc, pythonDoc.indexOf('def') + 1)
    );
    expect(inside).toEqual(outside);
  });
});

// ---------------------------------------------------------------------------
// Interaction with existing fence decorations (blocks.ts)
// ---------------------------------------------------------------------------

describe('interaction with block decorations', () => {
  it('fence markers are still hidden when a nested parse is mounted', async () => {
    await loadLanguage('python');
    const doc = 'before\n\n```python\nx = 1\n```\n';
    const state = createState(doc, 0); // cursor outside the block
    const decorations = getBlockDecorations(state);

    const replaceRanges: { from: number; to: number }[] = [];
    let sawCodeblockMark = false;
    const iter = decorations.iter();
    while (iter.value) {
      const spec = iter.value.spec;
      if (spec.class === 'cm-md-codeblock') sawCodeblockMark = true;
      if (!spec.class && !spec.widget) replaceRanges.push({ from: iter.from, to: iter.to });
      iter.next();
    }

    const openFence = doc.indexOf('```python');
    expect(sawCodeblockMark).toBe(true);
    // Opening fence (``` + info) and closing fence are hidden.
    expect(replaceRanges.some((r) => r.from === openFence)).toBe(true);
    expect(replaceRanges.some((r) => r.from === doc.lastIndexOf('```'))).toBe(true);
  });
});
