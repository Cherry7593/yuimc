import { geometry, HOUR, MIN_POINTS, type Pt } from '../components/chart.ts';
import { joinAddress } from '../components/format.ts';
import { health, HEALTH_LABEL, isLive } from '../components/status.ts';
import type { Server } from './model.ts';
import { isAddressHidden, redactAddress } from './address-privacy.ts';
import type { BadgeStyle, BadgeTheme } from './badge-embed.ts';

export type BadgeServer = Pick<Server, 'id' | 'name' | 'address' | 'port' | 'edition' | 'last_online' |
  'last_checked_at' | 'last_latency_ms' | 'last_players_online' | 'last_players_max'> & Partial<Pick<Server, 'hide_address'>>;

// Standalone images cannot inherit the host page's CSS. Colours mirror global.css.
const palettes = {
  light: { surface: '#ffffff', border: '#d1d5db', fg: '#111827', muted: '#5b6472', brand: '#15803d' },
  dark: { surface: '#1e2127', border: '#3d4350', fg: '#eef0f3', muted: '#9aa1ad', brand: '#4ade80' },
};
const dots = { online: '#22c55e', slow: '#f59e0b', offline: '#ef4444', unknown: '#9ca3af', stale: '#9ca3af' };
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
// XML 1.0 forbids some code points even in character references (including unpaired surrogates).
const xml = (s: string) => s.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd').replace(/[&<>"']/g, c => entities[c]!);
const valid = (v: number | null): v is number => v !== null && Number.isFinite(v) && v >= 0;
const count = (v: number | null) => valid(v) ? String(Math.round(v)) : '—';

// Conservative em widths for system fonts; a nested SVG also clips the label at the slot edge.
function fit(s: string, size: number, budget: number) {
  let label = '', width = 0;
  for (const c of s) {
    const advance = size * (/^[ilI.,' :|!]$/.test(c) ? 0.4 : /^[\x20-\x7e]$/.test(c) && !/[mMW@%]/.test(c) ? 0.72 : 1.05);
    if (width + advance > budget - size) return { label: label + '…', width: budget };
    width += advance; label += c;
  }
  return { label, width: Math.ceil(width) };
}

export function renderBadge(raw: BadgeServer | undefined, style: BadgeStyle, theme: BadgeTheme, now: number, points: Pt[] = []): string {
  const c = palettes[theme];
  // Hidden address: never print it, and mask it inside the server name too.
  const hidden = !!raw && isAddressHidden(raw);
  const s = raw && hidden ? { ...raw, name: redactAddress(raw.name, raw.address) } : raw;
  const text = (x: number, y: number, value: string, size = 13, fill = c.fg, weight = 500) =>
    `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-weight="${weight}">${xml(value)}</text>`;
  const dot = (x: number, y: number, color: string) => `<circle cx="${x}" cy="${y}" r="4" fill="${color}"/>`;
  const frame = (width: number, height: number, radius: number, title: string, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title" font-family="system-ui,sans-serif"><title id="title">${xml(title)}</title><rect x="0.5" y="0.5" width="${width-1}" height="${height-1}" rx="${radius}" fill="${c.surface}" stroke="${c.border}"/>${body}</svg>`;
  if (!s) return frame(188, 30, 15, '404 · 服务器未收录', text(12, 20, '404 · 服务器未收录') + text(135, 20, 'YuiMC', 12, c.muted, 650));

  const h = health(s, now), live = isLive(h), state = HEALTH_LABEL[h];
  const players = `${count(s.last_players_online)} / ${count(s.last_players_max)}`;
  const reading = live && valid(s.last_players_online) ? players : state;
  const title = `${s.name} · ${state}${live && valid(s.last_players_online) ? ` · ${players}` : ''} · YuiMC`;
  if (style === 'pill') {
    const name = fit(s.name, 13, 208), stat = fit(reading, 12, 144);
    const statX = 24 + name.width + 12, brandX = statX + stat.width + 19;
    return frame(brandX + 49, 30, 15, title, dot(13, 15, dots[h]) +
      `<svg x="24" width="${name.width}" height="30">${text(0, 20, name.label, 13, c.fg, 650)}</svg>` +
      text(statX, 20, stat.label, 12) + `<path d="M${brandX-10} 7v16" stroke="${c.border}"/>` + text(brandX, 20, 'YuiMC', 12, c.muted, 650));
  }

  const addr = hidden ? '地址未公开' : joinAddress(s.address, s.port, s.edition);
  const g = points.length >= MIN_POINTS ? geometry(points, now - 24 * HOUR, now, 132, 26, undefined, 2) : null;
  const trend = g && (g.line || g.offline.length) ? `<g transform="translate(232 65)"><title>最近 24 小时在线人数</title>
    <path d="M0 26h132" stroke="${c.border}"/>${g.offline.map(([a,b]) => `<rect x="${a}" y="24" width="${Math.max(1,b-a)}" height="2" fill="${dots.offline}"/>`).join('')}
    ${g.line ? `<path d="${g.line}" fill="none" stroke="${c.brand}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` : ''}</g>` : '';
  const latency = live && valid(s.last_latency_ms) ? ` · ${Math.round(s.last_latency_ms)} ms` : '';
  return frame(384, 128, 14, `${title} · ${addr}`, `
    <svg x="16" width="270" height="39">${text(0, 29, fit(s.name, 18, 268).label, 18, c.fg, 700)}</svg>
    ${dot(306, 23, dots[h])}${text(318, 28, state, 13, c.muted)}
    ${text(16, 50, fit(addr, 12, 350).label, 12, c.muted)}
    ${text(16, 89, live ? fit(players, 21, 206).label : '—', 21, c.fg, 650)}${text(16, 113, `在线人数${latency}`, 12, c.muted)}
    ${trend}${trend ? text(232, 113, '24h', 11, c.muted) : ''}${text(322, 113, 'YuiMC', 13, c.brand, 650)}`);
}
