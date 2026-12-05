import { mathjax } from 'mathjax-full/js/mathjax';
import { TeX } from 'mathjax-full/js/input/tex';
import { SVG } from 'mathjax-full/js/output/svg';
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html';
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages';
import { SafeHandler, type SafeMathDocument } from 'mathjax-full/js/ui/safe/SafeHandler';
import type { LiteElement } from 'mathjax-full/js/adaptors/lite/Element';
import type { LiteText } from 'mathjax-full/js/adaptors/lite/Text';
import type { LiteDocument } from 'mathjax-full/js/adaptors/lite/Document';
import { sanitizeUrl } from './sanitize-url';

// Initialize MathJax with liteAdaptor (no browser DOM dependency for rendering)
const adaptor = liteAdaptor();
SafeHandler(RegisterHTMLHandler(adaptor));

const tex = new TeX({ packages: AllPackages });
const svg = new SVG({ fontCache: 'local' });
const mjDocument = mathjax.document('', { InputJax: tex, OutputJax: svg }) as SafeMathDocument<LiteElement, LiteText, LiteDocument>;
// MathJax's safe URL filter does not strip embedded browser-ignored control
// characters. Apply the same scheme check as ordinary Markdown links first.
const originalFilterURL = mjDocument.safe.filterMethods.filterURL;
mjDocument.safe.filterMethods.filterURL = function (safe, value, ...args) {
  if (typeof value === 'string' && sanitizeUrl(value) === '#') return '';
  return originalFilterURL(safe, value, ...args);
};

// Cache rendered SVG by LaTeX string + display mode
const cache = new Map<string, string>();

function cacheKey(latex: string, display: boolean): string {
  return `${display ? 'D' : 'I'}:${latex}`;
}

/**
 * Render a LaTeX math string to an SVG HTML string.
 * Results are cached for performance.
 */
export function renderMath(latex: string, display: boolean): string {
  const key = cacheKey(latex, display);
  const cached = cache.get(key);
  if (cached) return cached;

  try {
    const node = mjDocument.convert(latex, { display });
    const svgHtml = adaptor.outerHTML(node as LiteElement);
    cache.set(key, svgHtml);
    return svgHtml;
  } catch {
    // Return error indicator on parse failure
    const escaped = latex.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const errorHtml = `<span class="cm-md-math-error">${escaped}</span>`;
    cache.set(key, errorHtml);
    return errorHtml;
  }
}

/**
 * Clear the render cache (useful if styles change).
 */
export function clearMathCache(): void {
  cache.clear();
}
