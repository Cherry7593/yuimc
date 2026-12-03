import { STALE_MS } from '../components/status.ts';

/** SQLite equivalent of isLive(health(server, now)) for stored probe readings (0/1/NULL).
 * Apply before history aggregation, ranking or pagination. The cutoff is inclusive. */
export const LIVE_READING_SQL = 'last_online=1 AND last_checked_at>0 AND last_checked_at >= $liveSince';
export const liveSince = (now: number) => now - STALE_MS;

/** Re-applies LIVE_READING_SQL at a later clock to a row that matched it at an earlier one: only the
 * cutoff moves. Non-numeric stored values sort above every number in SQLite, so they stay matched. */
export const stillLive = (s: { last_checked_at: unknown }, now: number) =>
  typeof s.last_checked_at !== 'number' || s.last_checked_at >= liveSince(now);
