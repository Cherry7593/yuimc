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

/**
 * Whitelisted colour, lifted so very dark codes (black, dark_blue…) stay readable on the
 * dark MOTD well: mixes toward white until relative luminance ≥ ~0.06.
 */
export function motdColor(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let c = String(raw).trim().toLowerCase();
  if (NAMED[c]) c = NAMED[c]!.toLowerCase();
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(c);
  if (m3) c = `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`;
  if (!/^#[0-9a-f]{6}$/.test(c)) return null;
  let [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) as [number, number, number];
  const lum = (x: number, y: number, z: number) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(x) + 0.7152 * f(y) + 0.0722 * f(z);
  };
  for (let i = 0; i < 8 && lum(r, g, b) < 0.06; i++) {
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
