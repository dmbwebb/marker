import { readFileSync } from 'node:fs';

/** The shipped Mac app source, for suites that compile parts of it. */
export const markerSwift = readFileSync('macos/MarkerApp.swift', 'utf8');

/** Slice a brace-balanced Swift declaration out of the source. */
export function extractDeclaration(source: string, header: string): string {
  const start = source.indexOf(header);
  if (start < 0) throw new Error(`MarkerApp.swift no longer declares \`${header}\``);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces after \`${header}\``);
}
