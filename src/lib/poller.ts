import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { db, DAY, isDemoDatabase, recordSample, sampleGuardMatches, type SampleGuard } from './db.ts';
import { PROBE_INTERVAL_MS, type Edition, type ProbeReading } from './model.ts';

/** Background polls re-check an offline reading after a fixed pause, up to this many probes in total. */
const OFFLINE_RECHECK_DELAY_MS = 2200, BACKGROUND_PROBE_ATTEMPTS = 3;
/** Max probes in flight per process; a lease outlives any single observation; samples older than this are pruned. */
const MAX_PARALLEL_PROBES = 4, LEASE_TTL_MS = 2 * 60_000, SAMPLE_RETENTION_MS = 30 * DAY;

export interface PollerDeps {
  probe: (address: string, port: number, edition: Edition) => Promise<ProbeReading>;
  /** Must settle (resolve or reject) promptly once `signal` aborts, so stop() never waits out a re-check pause. */
  sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
}
const defaultDeps: PollerDeps = {
  probe: async (address, port, edition) => (await import('./protocol.ts')).probe(address, port, edition),
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

/** Aborted by stop(): no new probes start and pending re-check sleeps wake immediately. */
let drain = new AbortController();

/**
 * Manual probes stay single-shot. Background probes re-check offline readings; an online reading is accepted
 * immediately. Any throw (incl. ProbeRejectedError) propagates without retry. Returns undefined when draining
 * interrupts an unconfirmed offline sequence, so nothing is written and no further probe is issued.
 */
async function observe(id: number, target: SampleGuard, deps: PollerDeps): Promise<ProbeReading | undefined> {
  const { address, port, edition, manual } = target;
  const { signal } = drain;
  for (let attempt = 1; ; attempt++) {
    const reading = await deps.probe(address, port, edition);
    if (manual || reading.online || attempt >= BACKGROUND_PROBE_ATTEMPTS) return reading;
    if (signal.aborted) return undefined;
    // Abort rejections are expected; any other sleep failure propagates.
    await deps.sleep(OFFLINE_RECHECK_DELAY_MS, signal).catch(e => { if (!signal.aborted) throw e; });
    if (signal.aborted || !sampleGuardMatches(db(), id, target, Date.now())) return undefined;
  }
}

const jobs = new Map<number, Promise<number>>();
let batch: Promise<number> | undefined, slots = 0;
const waiters: Array<() => void> = [];
async function bounded<T>(work: () => Promise<T>): Promise<T> {
  if (slots === MAX_PARALLEL_PROBES) await new Promise<void>(resolve => waiters.push(resolve));
  else slots++;
  try { return await work(); }
  finally { const next = waiters.shift(); if (next) next(); else slots--; }
}
function schedule(id: number, manual: boolean, deps: PollerDeps): Promise<number> {
  const existing = jobs.get(id);
  if (existing) return existing;
  const task = bounded(async () => {
    if (drain.signal.aborted) return 0;
    const d = db(), token = randomUUID();
    // Re-read after queuing: an editor may have rejected or changed this endpoint.
    const row = d.prepare(`SELECT address,port,edition FROM servers WHERE id=? AND
      (status='approved' OR (? AND status='pending'))`).get(id, Number(manual));
    if (!row) return 0;
    // Take the lease only if it is free or expired; another live holder means another process owns this probe.
    const now = Date.now();
    const claim = d.prepare(`INSERT INTO probe_leases (server_id,token,expires_at) VALUES(?,?,?)
      ON CONFLICT(server_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
      WHERE probe_leases.expires_at<=?`).run(id, token, now + LEASE_TTL_MS, now);
    if (!claim.changes) return 0;
    try {
      const target = { token, address: String(row.address), port: Number(row.port), edition: row.edition as Edition, manual };
      const reading = await observe(id, target, deps);
      // Recheck under the write lock too: the target may change during the probe itself.
      return reading && recordSample(id, reading, Date.now(), target) ? 1 : 0;
    } finally { d.prepare('DELETE FROM probe_leases WHERE server_id=? AND token=?').run(id, token); }
  }).finally(() => jobs.delete(id));
  jobs.set(id, task);
  return task;
}

/** Returns the number of observations committed, not the number of online servers. */
export async function runOnce(id?: number, overrides: Partial<PollerDeps> = {}): Promise<number> {
  if (drain.signal.aborted || isDemoDatabase()) return 0;
  const deps = { ...defaultDeps, ...overrides };
  const d = db();
  d.prepare('DELETE FROM server_samples WHERE sampled_at < ?').run(Date.now() - SAMPLE_RETENTION_MS);
  if (id !== undefined) return schedule(id, true, deps);
  if (!batch) {
    const rows = d.prepare("SELECT id FROM servers WHERE status='approved' ORDER BY id").all();
    // An already-running single-server job owns its observation; don't count it as a confirmed batch round.
    const ids = rows.map(r => Number(r.id)).filter(id => !jobs.has(id));
    batch = Promise.allSettled(ids.map(id => schedule(id, false, deps))).then(results => {
      let written = 0;
      const errors: unknown[] = [];
      for (const r of results) { if (r.status === 'fulfilled') written += r.value; else errors.push(r.reason); }
      if (errors.length) throw new AggregateError(errors, `${errors.length} 个探测任务失败；其余已写入 ${written} 条`);
      return written;
    }).finally(() => { batch = undefined; });
  }
  return batch;
}

let stop: (() => Promise<void>) | undefined;
export function startPoller(deps: Partial<PollerDeps> = {}): () => Promise<void> {
  if (stop) return stop;
  if (process.env.ENABLE_BUILTIN_POLLER !== 'true' || isDemoDatabase()) return async () => {};
  // A manual batch may already be using this controller when the periodic poller starts.
  if (drain.signal.aborted) drain = new AbortController();
  const { signal } = drain;
  let timer: NodeJS.Timeout | undefined;
  async function tick() {
    try { await runOnce(undefined, deps); } catch (e) { console.error('[MinePulse] 轮询失败', e); }
    if (!signal.aborted) { timer = setTimeout(tick, PROBE_INTERVAL_MS); timer.unref(); }
  }
  const onSignal = (signal: NodeJS.Signals) => {
    // If no other listener owns shutdown, restore Node's default signal behavior after draining.
    const forward = process.listenerCount(signal) === 1;
    void stop?.().finally(() => { if (forward) process.kill(process.pid, signal); });
  };
  stop = async () => {
    drain.abort(); clearTimeout(timer);
    await Promise.allSettled([...jobs.values()]);
    process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
    stop = undefined;
  };
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  void tick(); return stop;
}
