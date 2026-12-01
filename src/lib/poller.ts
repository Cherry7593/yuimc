import { randomUUID } from 'node:crypto';
import { db, DAY, isDemoDatabase, recordSample } from './db.ts';
import { PROBE_INTERVAL_MS, type Edition } from './model.ts';

const LIMIT = 4;
const jobs = new Map<number, Promise<number>>();
let batch: Promise<number> | undefined, slots = 0, draining = false;
const waiters: Array<() => void> = [];
async function bounded<T>(work: () => Promise<T>): Promise<T> {
  if (slots === LIMIT) await new Promise<void>(resolve => waiters.push(resolve));
  else slots++;
  try { return await work(); }
  finally { const next = waiters.shift(); if (next) next(); else slots--; }
}
function schedule(id: number, manual: boolean): Promise<number> {
  const existing = jobs.get(id);
  if (existing) return existing;
  const task = bounded(async () => {
    if (draining) return 0;
    const d = db(), token = randomUUID();
    // Re-read after queuing: an editor may have rejected or changed this endpoint.
    const row = d.prepare(`SELECT address,port,edition FROM servers WHERE id=? AND
      (status='approved' OR (? AND status='pending'))`).get(id,Number(manual));
    if (!row) return 0;
    const now=Date.now();
    const claim=d.prepare(`INSERT INTO probe_leases (server_id,token,expires_at) VALUES(?,?,?)
      ON CONFLICT(server_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
      WHERE probe_leases.expires_at<=?`).run(id,token,now+2*60_000,now);
    if (!claim.changes) return 0;
    try {
      const {probe} = await import('./protocol.ts');
      const reading = await probe(String(row.address), Number(row.port), row.edition as Edition);
      // Lease/target/status are re-validated inside recordSample's write lock; stale readings are dropped.
      return recordSample(id,reading,Date.now(),{token,address:String(row.address),port:Number(row.port),
        edition:row.edition as Edition,manual}) ? 1 : 0;
    } finally { d.prepare('DELETE FROM probe_leases WHERE server_id=? AND token=?').run(id,token); }
  }).finally(()=>jobs.delete(id));
  jobs.set(id,task);
  return task;
}

/** Returns the number of observations committed, not the number of online servers. */
export async function runOnce(id?: number): Promise<number> {
  if (draining || isDemoDatabase()) return 0;
  const d=db();
  d.prepare('DELETE FROM server_samples WHERE sampled_at < ?').run(Date.now()-30*DAY);
  if (id !== undefined) return schedule(id,true);
  if (!batch) {
    const rows=d.prepare("SELECT id FROM servers WHERE status='approved' ORDER BY id").all();
    batch=Promise.allSettled(rows.map(r=>schedule(Number(r.id),false))).then(results=>{
      let written=0;
      const errors: unknown[]=[];
      for (const r of results) { if(r.status==='fulfilled') written+=r.value; else errors.push(r.reason); }
      if (errors.length) throw new AggregateError(errors,`${errors.length} 个探测任务失败；其余已写入 ${written} 条`);
      return written;
    }).finally(()=>{batch=undefined;});
  }
  return batch;
}

let stop: (() => Promise<void>) | undefined;
export function startPoller(): () => Promise<void> {
  if (stop) return stop;
  if (process.env.ENABLE_BUILTIN_POLLER !== 'true' || isDemoDatabase()) return async () => {};
  draining=false;
  let timer: NodeJS.Timeout | undefined;
  async function tick() {
    try { await runOnce(); } catch (e) { console.error('[MinePulse] 轮询失败',e); }
    if (!draining) { timer=setTimeout(tick,PROBE_INTERVAL_MS); timer.unref(); }
  }
  const onSignal=(signal: NodeJS.Signals)=>{
    // If no other listener owns shutdown, restore Node's default signal behavior after draining.
    const forward=process.listenerCount(signal)===1;
    void stop?.().finally(()=>{ if(forward) process.kill(process.pid,signal); });
  };
  stop=async () => {
    draining=true; clearTimeout(timer);
    await Promise.allSettled([...jobs.values()]);
    process.off('SIGTERM',onSignal); process.off('SIGINT',onSignal);
    stop=undefined;
  };
  process.on('SIGTERM',onSignal);process.on('SIGINT',onSignal);
  void tick(); return stop;
}
