/**
 * Faces (small round avatars) and names for whoever made a change, plus the
 * icons and time labels the changes view uses.
 */
import type { Who } from './attribution';

/** The outside-edit face: Duncan's choice (contract v1.1), teal with a four-point sparkle. */
export const OUTSIDE_COLOUR = '#0f8b8d';
export const OUTSIDE_ICON = '<svg viewBox="0 0 16 16" fill="#fff" stroke="#fff" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.4c.5 3 2.4 5 5.6 5.6-3.2.6-5.1 2.6-5.6 5.6-.5-3-2.4-5-5.6-5.6 3.2-.6 5.1-2.6 5.6-5.6z"/></svg>';

export const YOU_COLOUR = '#59636e';
export const CLAUDE_COLOUR = '#d97757';
export const CODEX_COLOUR = '#1f2328';

/** The Claude asterisk, as on comment avatars. */
const CLAUDE_ICON = (() => {
  let rays = '';
  for (let i = 0; i < 10; i++) {
    const a = i * Math.PI / 5 + 0.12;
    const r2 = i % 2 ? 5 : 6.3;
    rays += `<line x1="${(8 + 1.5 * Math.cos(a)).toFixed(2)}" y1="${(8 + 1.5 * Math.sin(a)).toFixed(2)}" x2="${(8 + r2 * Math.cos(a)).toFixed(2)}" y2="${(8 + r2 * Math.sin(a)).toFixed(2)}"/>`;
  }
  return `<svg viewBox="0 0 16 16" aria-hidden="true"><g stroke="#fff" stroke-width="1.55" stroke-linecap="round">${rays}</g></svg>`;
})();

/** Codex: a terminal prompt. */
const CODEX_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 5.4 7 8l-2.8 2.6M8.6 11h3.4"/></svg>';

const PALETTE = ['#5b6ee1', '#2f855a', '#b7791f', '#c05621', '#6b46c1', '#2c7a7b', '#b83280'];

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function whoName(who: Who): string {
  switch (who.author) {
    case 'you': return 'You';
    case 'outside': return 'Outside edit';
    case 'claude': return 'Claude';
    case 'codex': return 'Codex';
    default: return who.name?.trim() || 'Someone else';
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0][0] ?? '?';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

/** Background colour of a face. */
export function whoColour(who: Who): string {
  switch (who.author) {
    case 'you': return YOU_COLOUR;
    case 'outside': return OUTSIDE_COLOUR;
    case 'claude': return CLAUDE_COLOUR;
    case 'codex': return CODEX_COLOUR;
    default: {
      let h = 0;
      for (const ch of who.name ?? '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      return PALETTE[h % PALETTE.length];
    }
  }
}

/** A face as HTML: a coloured circle with the author's glyph or initials. */
export function faceHTML(who: Who, extraClass = ''): string {
  const inner = who.author === 'you' ? 'D'
    : who.author === 'outside' ? OUTSIDE_ICON
    : who.author === 'claude' ? CLAUDE_ICON
    : who.author === 'codex' ? CODEX_ICON
    : esc(initials(who.name ?? ''));
  const text = who.author === 'you' || who.author === 'other';
  return `<span class="cm-md-chg-face${text ? ' cm-md-chg-face-text' : ''}${extraClass ? ` ${extraClass}` : ''}" data-who="${esc(who.author)}" style="background:${whoColour(who)}" title="${esc(whoName(who))}">${inner}</span>`;
}

/* ---------- icons (24×24, currentColor) ---------- */

const svg = (inner: string, sw = 1.6): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

export const ICONS = {
  stamp: svg('<path d="M9.7 10.3 9.1 6.4a2.95 2.95 0 1 1 5.8 0l-.6 3.9"/><path d="M5 12.6c0-1.15.93-2.1 2.08-2.1h9.84c1.15 0 2.08.95 2.08 2.1v2.5H5z"/><path d="M5.6 19h12.8"/>'),
  changes: svg('<rect x="3.5" y="4.5" width="7.5" height="15" rx="1.8"/><rect x="13" y="4.5" width="7.5" height="15" rx="1.8"/><path d="M5.6 12h3.3M15.1 12h3.3M16.75 10.35v3.3"/>'),
  up: svg('<path d="M7 14.5 12 9.5l5 5"/>'),
  down: svg('<path d="M7 9.5 12 14.5l5-5"/>'),
  chev: svg('<path d="M7.5 10 12 14.5l4.5-4.5"/>', 2),
  revert: svg('<path d="M5 9.5h9.5a4.5 4.5 0 0 1 0 9H9"/><path d="M8.5 6 5 9.5 8.5 13"/>'),
  inline: svg('<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4"/>'),
  side: svg('<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M12 4v16M6.3 9h3M6.3 12.5h3M14.7 9h3M14.7 12.5h3"/>'),
  editor: svg('<rect x="6.5" y="4" width="13" height="16" rx="2"/><path d="M9.8 9h6.4M9.8 12.5h6.4M9.8 16h3.6"/><path d="M3.5 8.5v5" stroke-width="2.3"/>'),
  source: svg('<path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4"/>'),
};

/* ---------- times ---------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number): string => String(n).padStart(2, '0');

/** "Today, 11:58", "Yesterday, 17:12", "29 Oct, 18:40", "29 Oct 2025". */
export function whenLabel(time: number, now = Date.now()): string {
  const d = new Date(time);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (days === 0) return `Today, ${clock}`;
  if (days === 1) return `Yesterday, ${clock}`;
  const date = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === today.getFullYear() ? `${date}, ${clock}` : `${date} ${d.getFullYear()}`;
}

/** The short form for the hover bar: "12:05" today, else as whenLabel. */
export function shortWhen(time: number, now = Date.now()): string {
  const label = whenLabel(time, now);
  return label.startsWith('Today, ') ? label.slice(7) : label;
}
