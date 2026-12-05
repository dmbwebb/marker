import mermaid from 'mermaid';

// Track initialization state
let initialized = false;

// Cache: source -> SVG HTML string (or error HTML)
const cache = new Map<string, string>();

// Track in-flight renders to deduplicate concurrent requests
const pending = new Map<string, Promise<string>>();

function detectTheme(): 'dark' | 'default' {
  // Generic data-theme attribute (used by Marker Mac app)
  const genericTheme = document.body.dataset.theme;
  if (genericTheme === 'light') return 'default';
  if (genericTheme === 'dark') return 'dark';

  // VS Code theme detection
  const themeKind = document.body.dataset.vscodeThemeKind;
  if (themeKind === 'vscode-light' || themeKind === 'vscode-high-contrast-light') {
    return 'default';
  }
  if (themeKind) return 'dark';

  // Fallback: system preference
  if (window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'default';
  }
  return 'dark';
}

function ensureInitialized(): void {
  if (initialized) return;
  mermaid.initialize({
    startOnLoad: false,
    theme: detectTheme(),
    securityLevel: 'strict',
  });
  initialized = true;
}

/**
 * Synchronous cache lookup. Returns cached SVG HTML, or undefined on miss.
 */
export function getCachedMermaid(source: string): string | undefined {
  return cache.get(source);
}

/**
 * Check if a source string has been cached (including error results).
 */
export function hasCachedMermaid(source: string): boolean {
  return cache.has(source);
}

// Auto-incrementing ID for mermaid.render() calls
let renderId = 0;

/**
 * Async render. Populates the cache on completion.
 * Returns the SVG HTML string.
 * Deduplicates concurrent renders of the same source.
 */
export async function renderMermaid(source: string): Promise<string> {
  // Return from cache if available
  const cached = cache.get(source);
  if (cached !== undefined) return cached;

  // Every widget must wait for the same completed render. Resolving early
  // with an empty string can leave duplicate diagrams stuck on a placeholder.
  const inFlight = pending.get(source);
  if (inFlight) return inFlight;

  const rendering = renderUncached(source);
  pending.set(source, rendering);
  try {
    return await rendering;
  } finally {
    pending.delete(source);
  }
}

async function renderUncached(source: string): Promise<string> {
  try {
    ensureInitialized();
    const id = `mermaid-render-${renderId++}`;
    const { svg } = await mermaid.render(id, source);
    cache.set(source, svg);
    return svg;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const escaped = message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const errorHtml = `<span class="cm-md-mermaid-error">Mermaid error: ${escaped}</span>`;
    cache.set(source, errorHtml);
    return errorHtml;
  }
}

/**
 * Clear the render cache and re-initialize with current theme.
 * Call on VS Code theme change.
 */
export function clearMermaidCache(): void {
  cache.clear();
  initialized = false;
}
