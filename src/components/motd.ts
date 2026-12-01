/**
 * Safe MOTD presentation. Runs come from the probe as {text,color?,bold?,italic?}.
 * Text is always rendered as text (Astro escapes / client uses textContent); colours are
 * whitelisted: Minecraft names or #RGB/#RRGGBB only, never passed through raw.
 */

export interface Run {
  text: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
}

const NAMED: Record<string, string> = {
  black: '#000000',
  dark_blue: '#0000AA',
  dark_green: '#00AA00',
  dark_aqua: '#00AAAA',
  dark_red: '#AA0000',
  dark_purple: '#AA00AA',
  gold: '#FFAA00',
  gray: '#AAAAAA',
  dark_gray: '#555555',
  blue: '#5555FF',
  green: '#55FF55',
  aqua: '#55FFFF',
  red: '#FF5555',
  light_purple: '#FF55FF',
  yellow: '#FFFF55',
  white: '#FFFFFF',
};

const hex = (v: number) => v.toString(16).padStart(2, '0');

/** Whitelisted #rrggbb (Minecraft colour name, #RGB or #RRGGBB), else null. */
function parseColor(raw: string | undefined | null): [number, number, number] | null {
  if (!raw) return null;
  let c = String(raw).trim().toLowerCase();
  if (Object.hasOwn(NAMED, c)) c = NAMED[c]!.toLowerCase();
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(c);
  if (m3) c = `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`;
  if (!/^#[0-9a-f]{6}$/.test(c)) return null;
  return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(r: number, g: number, b: number): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Luminance of the light-theme MOTD well (#f1f5f9) and the dark one (#131519). */
const LIGHT_WELL_LUM = luminance(0xf1, 0xf5, 0xf9);
const DARK_WELL_LUM = luminance(0x13, 0x15, 0x19);

/**
 * Same whitelist as motdColor(), adapted to the light MOTD well: mixes toward black (keeping the
 * hue) until the contrast ratio against #f1f5f9 is at least 4.5:1, so §f white or §e yellow stay legible.
 */
export function motdColorLight(raw: string | undefined | null): string | null {
  const rgb = parseColor(raw);
  if (!rgb) return null;
  let [r, g, b] = rgb;
  for (let i = 0; i < 24 && (LIGHT_WELL_LUM + 0.05) / (luminance(r, g, b) + 0.05) < 4.5; i++) {
    r = Math.round(r * 0.9);
    g = Math.round(g * 0.9);
    b = Math.round(b * 0.9);
  }
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * Inline style for one coloured run: `--mc` (dark well) and `--mcl` (light well). Only hex digits
 * from the whitelist ever reach the style attribute; null when the run has no valid colour.
 */
export function motdVars(raw: string | undefined | null): string | null {
  const dark = motdColor(raw);
  const light = motdColorLight(raw);
  return dark && light ? `--mc:${dark};--mcl:${light}` : null;
}

/**
 * Whitelisted colour for the dark MOTD well (#131519): dark codes (black, dark_blue, dark_gray…)
 * are mixed toward white until the contrast ratio is at least 4.5:1; light codes are unchanged.
 */
export function motdColor(raw: string | undefined | null): string | null {
  const rgb = parseColor(raw);
  if (!rgb) return null;
  let [r, g, b] = rgb;
  for (let i = 0; i < 24 && (luminance(r, g, b) + 0.05) / (DARK_WELL_LUM + 0.05) < 4.5; i++) {
    r = Math.round(r + (255 - r) * 0.18);
    g = Math.round(g + (255 - g) * 0.18);
    b = Math.round(b + (255 - b) * 0.18);
  }
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Normalise unknown JSON into runs; strips any leftover § codes from text. */
export function normalizeRuns(input: unknown): Run[] {
  if (!Array.isArray(input)) return [];
  const out: Run[] = [];
  for (const r of input.slice(0, 200)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const text = typeof o.text === 'string' ? o.text.replace(/§[0-9a-fk-orx]/gi, '') : '';
    if (!text) continue;
    out.push({
      text,
      color: typeof o.color === 'string' ? o.color : undefined,
      bold: o.bold === true,
      italic: o.italic === true,
    });
  }
  return out;
}

export const motdPlain = (runs: Run[]) => runs.map((r) => r.text).join('').trim();
