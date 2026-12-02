import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { ProbeReading } from '../src/lib/model.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'true';
const { db } = await import('../src/lib/db.ts');
const { ProbeRejectedError } = await import('../src/lib/protocol.ts');
const { runOnce, startPoller } = await import('../src/lib/poller.ts');

const online: ProbeReading = { online: true, playersOnline: 7, playersMax: 20, latencyMs: 30, version: '1.21', motd: [{ text: 'hi' }], icon: null };
const offline: ProbeReading = { online: false, playersOnline: 0, playersMax: 0, latencyMs: 0, version: '', motd: [], icon: null };

/** 本地假探测：按脚本返回/抛出并记录调用，脚本耗尽即报错（抓额外探测）；sleep 只记录时长、立即返回。 */
function fake(steps: Array<ProbeReading | Error | Promise<ProbeReading>>) {
  const calls: string[] = [], waits: number[] = [];
  return {
    calls, waits,
    probe: async (address: string) => {
      calls.push(address);
      const step = steps.shift();
      if (step === undefined) throw new Error('意外的额外探测调用');
      if (step instanceof Error) throw step;
      return step;
    },
    sleep: async (ms: number) => { waits.push(ms); },
  };
}
function addServer(slug: string, status = 'approved') {
  return Number(db().prepare('INSERT INTO servers(slug,name,address,status) VALUES(?,?,?,?)')
    .run(slug, slug, `${slug}.example`, status).lastInsertRowid);
}
const samples = (id: number) => db().prepare('SELECT online,players_online FROM server_samples WHERE server_id=?').all(id)
  .map(r => ({ online: Number(r.online), players: Number(r.players_online) }));
const leases = () => Number(db().prepare('SELECT COUNT(*) AS n FROM probe_leases').get()!.n);
async function until(cond: () => boolean, label: string) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise(r => setImmediate(r));
  assert.ok(cond(), `等待超时：${label}`);
}

beforeEach(() => db().exec('DELETE FROM server_samples; DELETE FROM probe_leases; DELETE FROM servers;'));

test('后台一次在线：只探测一次、不等待、写一条在线样本', async () => {
  const id = addServer('a'), f = fake([online]);
  assert.equal(await runOnce(undefined, f), 1);
  assert.deepEqual(f.calls, ['a.example']);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(samples(id), [{ online: 1, players: 7 }]);
  assert.equal(leases(), 0);
});

test('后台离线后复测在线：等待 2200ms 一次，立即采信在线，只写一条', async () => {
  const id = addServer('b'), f = fake([offline, online]);
  assert.equal(await runOnce(undefined, f), 1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.waits, [2200]);
  assert.deepEqual(samples(id), [{ online: 1, players: 7 }]);
});

test('后台三次都离线：两次 2200ms 等待，最终只写一条离线样本', async () => {
  const id = addServer('c'), f = fake([offline, offline, offline]);
  assert.equal(await runOnce(undefined, f), 1);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.waits, [2200, 2200]);
  assert.deepEqual(samples(id), [{ online: 0, players: 0 }]);
  assert.equal(leases(), 0);
});

test('异常不重试、不落库、释放 lease', async t => {
  const cases = [
    { name: 'ProbeRejectedError', steps: [new ProbeRejectedError('TARGET_REJECTED')], calls: 1, waits: [] },
    { name: '复测中途探测异常', steps: [offline, new Error('boom')], calls: 2, waits: [2200] },
    { name: '非 abort 的 sleep 异常', steps: [offline], calls: 1, waits: [2200], sleepFails: true },
  ];
  for (const c of cases) await t.test(c.name, async () => {
    db().exec('DELETE FROM servers');
    const id = addServer('d'), f = fake(c.steps);
    const sleep = c.sleepFails ? async (ms: number) => { f.waits.push(ms); throw new Error('timer broke'); } : f.sleep;
    await assert.rejects(runOnce(undefined, { probe: f.probe, sleep }), AggregateError);
    assert.equal(f.calls.length, c.calls);
    assert.deepEqual(f.waits, c.waits);
    assert.deepEqual(samples(id), []);
    assert.equal(leases(), 0);
  });
});

test('管理员手动单服：保持单次探测，离线立即落库、不等待', async () => {
  const id = addServer('f', 'pending'), f = fake([offline]);
  assert.equal(await runOnce(id, f), 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(samples(id), [{ online: 0, players: 0 }]);
});

test('复测等待期间同服手动探测复用同一任务（去重），不额外探测', async () => {
  const id = addServer('g'), f = fake([offline, online]);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const all = runOnce(undefined, { probe: f.probe, sleep: () => gate });
  await until(() => f.calls.length === 1 && leases() === 1, '首轮离线进入等待');
  const manual = runOnce(id, f);
  release();
  assert.deepEqual(await Promise.all([manual, all]), [1, 1]);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(samples(id), [{ online: 1, players: 7 }]);
});

test('等待复测期间目标、审核状态或租约失效：不再联系旧地址，不写样本', async () => {
  for (const change of ["UPDATE servers SET address='new.example'", "UPDATE servers SET status='archived'",
    "UPDATE probe_leases SET token='other'", 'UPDATE probe_leases SET expires_at=0']) {
    db().exec('DELETE FROM servers');
    const id = addServer('stale'), f = fake([offline, online]);
    assert.equal(await runOnce(undefined, { probe: f.probe, sleep: async () => { db().exec(change); } }), 0, change);
    assert.deepEqual(f.calls, ['stale.example']);
    assert.deepEqual(samples(id), []);
    if (change.includes("token='other'")) assert.equal(leases(), 1, '不能释放别人的租约');
  }
});

test('单服任务先启动：全量轮询跳过在途探测，不冒充已确认轮次', async () => {
  const id = addServer('manual-first');
  const { promise, resolve } = Promise.withResolvers<ProbeReading>();
  const f = fake([promise]);
  const manual = runOnce(id, f);
  assert.equal(await runOnce(undefined, f), 0);
  resolve(offline);
  assert.equal(await manual, 1);
  assert.deepEqual(f.calls, ['manual-first.example']);
  assert.deepEqual(samples(id), [{ online: 0, players: 0 }]);
});

/** 按地址门控的假探测：每次调用挂起，由测试逐个放行，统计并发峰值。 */
function gated() {
  const pending = new Map<string, (r: ProbeReading | Error) => void>();
  let inFlight = 0, peak = 0;
  return {
    pending, get peak() { return peak; },
    probe: (address: string) => new Promise<ProbeReading>((resolve, reject) => {
      peak = Math.max(peak, ++inFlight);
      pending.set(address, r => { inFlight--; pending.delete(address); if (r instanceof Error) reject(r); else resolve(r); });
    }),
    sleep: async () => {},
  };
}

test('全量轮询最多 4 个探测并发，放行后全部写入并释放租约', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(s => addServer(s)), g = gated();
  const all = runOnce(undefined, g);
  await until(() => g.pending.size === 4, '前 4 个探测在途');
  for (let done = 0; done < ids.length; done++) {
    await until(() => g.pending.size > 0, '有在途探测');
    [...g.pending.values()][0]!(online);
  }
  assert.equal(await all, 6);
  assert.equal(g.peak, 4);
  for (const id of ids) assert.deepEqual(samples(id), [{ online: 1, players: 7 }]);
  assert.equal(leases(), 0);
});

test('全量轮询中单台异常不阻断其他服写入，汇总为 AggregateError', async () => {
  const bad = addServer('bad'), good = addServer('good');
  const probe = async (address: string) => { if (address === 'bad.example') throw new Error('boom'); return online; };
  await assert.rejects(runOnce(undefined, { probe, sleep: async () => {} }), (e: unknown) =>
    e instanceof AggregateError && e.errors.length === 1 && /1 个探测任务失败；其余已写入 1 条/.test(e.message));
  assert.deepEqual(samples(bad), []);
  assert.deepEqual(samples(good), [{ online: 1, players: 7 }]);
  assert.equal(leases(), 0);
});

test('并发调用全量轮询复用同一批次，每台只探测一次', async () => {
  addServer('dup'); const g = gated();
  const first = runOnce(undefined, g), second = runOnce(undefined, g);
  await until(() => g.pending.size === 1, '探测在途');
  g.pending.get('dup.example')!(online);
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
});

test('他人未过期租约：跳过且不探测；已过期租约：接管、写入并释放', async () => {
  const id = addServer('leased'), f = fake([online]);
  db().prepare('INSERT INTO probe_leases(server_id,token,expires_at) VALUES(?,?,?)').run(id, 'other', Date.now() + 60_000);
  assert.equal(await runOnce(id, f), 0);
  assert.deepEqual(f.calls, []);
  assert.equal(leases(), 1, '不能动别人的有效租约');
  db().prepare('UPDATE probe_leases SET expires_at=? WHERE server_id=?').run(Date.now() - 1, id);
  assert.equal(await runOnce(id, f), 1);
  assert.deepEqual(samples(id), [{ online: 1, players: 7 }]);
  assert.equal(leases(), 0);
});

test('手动探测不存在、已拒绝或已归档的服务器：不探测、不写入；全量轮询跳过待审', async () => {
  const f = fake([]);
  const ids = [addServer('rej', 'rejected'), addServer('arc', 'archived'), 999_999];
  for (const id of ids) assert.equal(await runOnce(id, f), 0);
  addServer('pend', 'pending');
  assert.equal(await runOnce(undefined, f), 0);
  assert.deepEqual(f.calls, []);
  assert.equal(leases(), 0);
});

// 以下用例会 stop 轮询器（进入 draining），必须放在文件末尾。
test('启动后在默认真实计时器上等待复测，stop 立即唤醒退出：不落库、释放 lease、不再探测', async () => {
  const id = addServer('i'), f = fake([offline, online]);
  const stop = startPoller({ probe: f.probe });
  await until(() => f.calls.length === 1 && leases() === 1, '首轮离线');
  await new Promise(r => setTimeout(r, 20));
  const t0 = performance.now();
  await stop();
  assert.ok(performance.now() - t0 < 1000, `stop 用时 ${performance.now() - t0}ms`);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(samples(id), []);
  assert.equal(leases(), 0);
  assert.equal(await runOnce(undefined, f), 0, 'draining 后不发起新探测');
  assert.equal(f.calls.length, 1);
});

test('stop 时首轮探测仍在进行且返回离线：不落库、不复测、不等待', async () => {
  const id = addServer('j');
  let resolveProbe!: (r: ProbeReading) => void;
  const f = fake([new Promise<ProbeReading>(r => { resolveProbe = r; }), online]);
  const stop = startPoller(f);
  await until(() => f.calls.length === 1, '首轮探测开始');
  const stopping = stop();
  resolveProbe(offline);
  await stopping;
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(samples(id), []);
  assert.equal(leases(), 0);
});
