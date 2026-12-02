/** MOTD text: sanitising, colours, legacy `§` codes, Java chat components and safe HTML rendering. Pure. */

import type { Run as MotdRun } from '../model.ts';
import { LIMITS, isRecord } from './common.ts';

// C0/C1 controls (except \n), DEL, bidi overrides/isolates, zero-width & BOM.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function sanitizeText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(UNSAFE_CHARS, '');
}

export const NAMED_COLORS: Readonly<Record<string, string>> = Object.freeze({
  black: '#000000',
  dark_blue: '#0000aa',
  dark_green: '#00aa00',
  dark_aqua: '#00aaaa',
  dark_red: '#aa0000',
  dark_purple: '#aa00aa',
  gold: '#ffaa00',
  gray: '#aaaaaa',
  dark_gray: '#555555',
  blue: '#5555ff',
  green: '#55ff55',
  aqua: '#55ffff',
  red: '#ff5555',
  light_purple: '#ff55ff',
  yellow: '#ffff55',
  white: '#ffffff',
});

/** Legacy `§0`–`§f` are the 16 named colours above, in declaration order. */
const LEGACY_COLORS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.values(NAMED_COLORS).map((hex, i) => [i.toString(16), hex])),
);

/** Bedrock-only colour codes (note: §m/§n are colours on Bedrock, not formatting). */
const BEDROCK_EXTRA_COLORS: Readonly<Record<string, string>> = Object.freeze({
  g: '#ddd605',
  h: '#e3d4d1',
  i: '#cecaca',
  j: '#443a3b',
  m: '#971607',
  n: '#b4684d',
  p: '#deb12d',
  q: '#47a036',
  s: '#2cbaa8',
  t: '#21497b',
  u: '#9a5cc6',
  v: '#eb7114',
});

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export function parseColor(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const lower = input.toLowerCase();
  if (HEX_COLOR.test(lower)) return lower;
  return NAMED_COLORS[lower];
}

interface Style {
  color?: string;
  bold: boolean;
  italic: boolean;
}

const EMPTY_STYLE: Style = Object.freeze({ bold: false, italic: false }) as Style;

class RunBuilder {
  runs: MotdRun[] = [];
  chars = 0;

  get full(): boolean {
    return this.chars >= LIMITS.maxMotdChars;
  }

  push(text: string, style: Style): void {
    if (!text || this.full) return;
    let clean = sanitizeText(text);
    if (!clean) return;
    const room = LIMITS.maxMotdChars - this.chars;
    if (clean.length > room) clean = clean.slice(0, room);
    this.chars += clean.length;
    const last = this.runs[this.runs.length - 1];
    if (
      last &&
      last.color === style.color &&
      !!last.bold === style.bold &&
      !!last.italic === style.italic
    ) {
      last.text += clean;
      return;
    }
    if (this.runs.length >= LIMITS.maxMotdRuns) {
      // Too many style changes: append unstyled to the last run.
      if (last) last.text += clean;
      return;
    }
    const run: MotdRun = { text: clean };
    if (style.color) run.color = style.color;
    if (style.bold) run.bold = true;
    if (style.italic) run.italic = true;
    this.runs.push(run);
  }
}

type Dialect = 'java' | 'bedrock';

/** Applies legacy `§` formatting codes inside `text`, starting from `base` style. */
function appendLegacy(builder: RunBuilder, text: string, base: Style, dialect: Dialect): void {
  let style: Style = { ...base };
  let segment = '';
  const flush = () => {
    if (segment) builder.push(segment, style);
    segment = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\u00a7') {
      segment += ch;
      continue;
    }
    if (i + 1 >= text.length) break; // dangling §
    const code = text.charAt(i + 1).toLowerCase();
    i++;
    // BungeeCord hex: §x§R§R§G§G§B§B
    if (dialect === 'java' && code === 'x') {
      const m = /^(?:\u00a7[0-9a-fA-F]){6}/.exec(text.slice(i + 1, i + 13));
      if (m) {
        flush();
        const hex = m[0].replace(/\u00a7/g, '').toLowerCase();
        style = { color: `#${hex}`, bold: false, italic: false };
        i += 12;
      }
      continue;
    }
    const color =
      (dialect === 'bedrock' ? BEDROCK_EXTRA_COLORS[code] : undefined) ?? LEGACY_COLORS[code];
    if (color) {
      flush();
      style = { color, bold: false, italic: false };
    } else if (code === 'l') {
      flush();
      style = { ...style, bold: true };
    } else if (code === 'o') {
      flush();
      style = { ...style, italic: true };
    } else if (code === 'r') {
      flush();
      style = { ...base };
    }
    // §k §m §n (java) and unknown codes: consumed, no visible style in our model.
  }
  flush();
}

export function parseLegacyMotd(text: string, dialect: Dialect = 'java'): MotdRun[] {
  const b = new RunBuilder();
  appendLegacy(b, text, EMPTY_STYLE, dialect);
  return b.runs;
}

function styleOf(node: Record<string, unknown>, parent: Style): Style {
  const color = node.color === 'reset' ? undefined : (parseColor(node.color) ?? parent.color);
  return {
    color,
    bold: typeof node.bold === 'boolean' ? node.bold : parent.bold,
    italic: typeof node.italic === 'boolean' ? node.italic : parent.italic,
  };
}

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** Parses a Java chat component (string / object / array) into flat MOTD runs. */
export function parseChatComponent(component: unknown): MotdRun[] {
  const b = new RunBuilder();
  let nodes = 0;

  const walk = (node: unknown, parent: Style, depth: number): void => {
    if (b.full || depth > LIMITS.maxComponentDepth || ++nodes > LIMITS.maxComponentNodes) return;
    if (isScalar(node)) {
      appendLegacy(b, String(node), parent, 'java');
      return;
    }
    if (Array.isArray(node)) {
      if (node.length === 0) return;
      // First element is the parent; the rest inherit its style.
      const head = node[0];
      walk(head, parent, depth + 1);
      const headStyle = isRecord(head) ? styleOf(head, parent) : parent;
      for (let i = 1; i < node.length; i++) walk(node[i], headStyle, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    const style = styleOf(node, parent);
    let text: unknown = node.text;
    if (text === undefined && typeof node.translate === 'string') {
      text = typeof node.fallback === 'string' ? node.fallback : node.translate;
    }
    if (isScalar(text)) appendLegacy(b, String(text), style, 'java');
    if (Array.isArray(node.extra)) {
      for (const child of node.extra) walk(child, style, depth + 1);
    }
  };

  walk(component, EMPTY_STYLE, 0);
  return b.runs;
}

/** Strips legacy formatting codes and unsafe characters; trims and caps length. */
export function plainText(s: string, max = LIMITS.maxVersionChars): string {
  return sanitizeText(s.replace(/\u00a7./gs, '').replace(/\u00a7$/, ''))
    .replace(/\n/g, ' ')
    .trim()
    .slice(0, max);
}

const HTML_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
});

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c] ?? '');
}

/**
 * Renders MOTD runs to an HTML fragment. Safe for untrusted input (e.g. runs loaded from
 * a database): text is escaped, colours must be `#rrggbb`, only boolean styles applied.
 * Newlines become `<br>`.
 */
export function renderMotd(runs: readonly MotdRun[] | null | undefined): string {
  if (!Array.isArray(runs)) return '';
  let html = '';
  for (const run of runs.slice(0, LIMITS.maxMotdRuns)) {
    if (!isRecord(run) || typeof run.text !== 'string' || run.text === '') continue;
    const body = escapeHtml(sanitizeText(run.text)).replace(/\n/g, '<br>');
    const css: string[] = [];
    if (typeof run.color === 'string' && HEX_COLOR.test(run.color)) css.push(`color:${run.color.toLowerCase()}`);
    if (run.bold === true) css.push('font-weight:bold');
    if (run.italic === true) css.push('font-style:italic');
    html += css.length ? `<span style="${css.join(';')}">${body}</span>` : body;
  }
  return html;
}
