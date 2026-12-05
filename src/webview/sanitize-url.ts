/**
 * Returns `url` if it is safe to place in an `href`/`src` attribute, otherwise
 * returns '#'. Blocks `javascript:`, `data:` and `vbscript:` schemes.
 *
 * This matters because rendered markdown links are injected as HTML into
 * widgets (table cells, footnote bodies). The Marker Mac app loads its page
 * from a `file://` URL with NO Content-Security-Policy, so a `javascript:` URL
 * in an authored `.md` file would execute on click — there is no browser CSP
 * backstop as there is in the VS Code webview.
 */
// Control characters and spaces (U+0000–U+0020) that browsers ignore when
// resolving a URL scheme, e.g. "java\tscript:" or a leading newline.
const STRIP_IGNORED = /[\x00-\x20]+/g;
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript):/;

export function sanitizeUrl(url: string): string {
  const normalized = url.replace(STRIP_IGNORED, '').toLowerCase();
  return DANGEROUS_SCHEME.test(normalized) ? '#' : url;
}
