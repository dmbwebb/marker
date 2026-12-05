import type { Extension } from '@codemirror/state';
import { commentsState, type CommentsOptions } from './state';
import { commentsUI } from './ui';

export type { CommentsOptions };
export { commentsField, commentsConfig, stripComments } from './state';
export { hiddenRanges, parseComments } from './format';
export { commentsRail } from './panel';

/**
 * Google Docs style comments stored in the Markdown itself (see format.ts).
 * `rendered` wraps the parts Source view takes away.
 */
export function comments(options: CommentsOptions, rendered: (ext: Extension) => Extension = ext => ext): Extension {
  return [commentsState(options, rendered), rendered(commentsUI)];
}
