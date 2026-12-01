import { isNum, truthy } from './format.ts';

/**
 * Card / hero state derived from the last probe.
 * - unknown: never probed
 * - stale:   last probe is older than STALE_MS, the reading is shown muted
 * - offline: last probe failed
 * - slow:    online but latency ≥ SLOW_MS
 * - online
 */
export type Health = 'online' | 'slow' | 'offline' | 'stale' | 'unknown';

/** Poller runs every 5 minutes; three missed rounds make a reading stale. */
export const STALE_MS = 20 * 60 * 1000;
export const SLOW_MS = 150;

export interface ProbeReading {
  last_online?: unknown;
  last_checked_at?: number | null;
  last_latency_ms?: number | null;
}

export function health(s: ProbeReading, now: number): Health {
  if (!isNum(s.last_checked_at) || s.last_checked_at <= 0) return 'unknown';
  if (now - s.last_checked_at > STALE_MS) return 'stale';
  if (!truthy(s.last_online)) return 'offline';
  if (isNum(s.last_latency_ms) && s.last_latency_ms >= SLOW_MS) return 'slow';
  return 'online';
}

export const HEALTH_LABEL: Record<Health, string> = {
  online: '在线',
  slow: '高延迟',
  offline: '离线',
  stale: '待更新',
  unknown: '待探测',
};

/** Fresh and reachable: counts towards "current players". */
export const isLive = (h: Health) => h === 'online' || h === 'slow';

/** Hero terrain input: one column per server. */
export interface VoxelServer {
  slug: string;
  name: string;
  /** live player count, null when not live */
  players: number | null;
  health: Health;
}
