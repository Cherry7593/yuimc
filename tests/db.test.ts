import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { samplePoints } from '../src/lib/history.ts';
import { db, listServers, getServer, recordSample } from '../src/lib/db.ts';

const dir = mkdtempSync(join(tmpdir(), 'minepulse-test-'));
process.env.DB_PATH = join(dir, 'real.db');
after(() => { db().close(); rmSync(dir, { recursive: true, force: true }); });
const hour = 3_600_000;
const result = { online: true, playersOnline: 12, playersMax: 50, latencyMs: 37, version: '1.21', motd: [{ text: '星光服', bold: true }], icon: null };

test('采样原子更新、按窗口计算、乱序不倒退、默认仅列出已发布服', () => {
  const d = db();
  assert.equal(d.prepare('pragma journal_mode').get()?.journal_mode, 'wal');
  d.exec(`INSERT INTO servers(slug,name,address,status,tags) VALUES ('one','甲','one.example','approved','["生存"]'),('two','乙','two.example','pending','[]')`);
  const now = Date.now();
  recordSample(1, result, now);
  recordSample(1, { ...result, online: false, playersOnline: 0 }, now - 2 * hour);
  recordSample(1, { ...result, playersOnline: 800 }, now - 25 * hour);
  recordSample(1, { ...result, playersOnline: 999 }, now - 8 * 24 * hour);
  const [s] = listServers();
  assert.equal(listServers().length, 1); assert.equal(listServers('pending')[0]?.slug, 'two');
  assert.deepEqual(s.tags, ['生存']); assert.deepEqual(s.last_motd_json, result.motd);
  assert.equal(s.last_checked_at, now); assert.equal(s.last_players_online, 12);
  assert.equal(s.peak_24h, 12); assert.equal(s.uptime_24h, 50);
  assert.ok(Math.abs(s.uptime_7d! - 200 / 3) < .1);
  assert.deepEqual(samplePoints([1],24,now).get(1)?.map(x => Number(x.on)), [0,1]);
  assert.equal(getServer('missing'), undefined);
  d.exec(`UPDATE server_samples SET sampled_at=sampled_at-${9*24*hour}`);
  assert.equal(getServer('one')?.uptime_7d, null, '即使停采，过期样本不参与统计');
});

test('采样写入复用已编译语句，不缓存绑定、窗口或结果', t => {
  const d = db(), at = Date.now();
  const { lastInsertRowid } = d.prepare("INSERT INTO servers(slug,name,address) VALUES('cache','丙','cache.example')").run();
  const id = Number(lastInsertRowid);
  const raw = d.prepare('SELECT last_players_online,uptime_7d,peak_24h FROM servers WHERE id=?');
  recordSample(id, result, at);
  const prepares = t.mock.method(d, 'prepare');
  recordSample(id, { ...result, playersOnline: 20 }, at);
  assert.deepEqual(Object.values(raw.get(id)!), [20,100,20]);
  t.mock.method(Date, 'now', () => at + 8*24*hour);
  recordSample(id, { ...result, online: false }, Date.now());
  assert.deepEqual(Object.values(raw.get(id)!), [0,0,0]);
  assert.equal(prepares.mock.callCount(), 0);
});

test('默认种子幂等且无假点；演示库必须全新、与真实库隔离、带横幅读取', () => {
  const path = join(dir,'seed.db'), demo = join(dir,'minepulse-demo.db');
  function run(args:string[], p:string, banner='false', mode='test') {
    return spawnSync(process.execPath,args,{encoding:'utf8',env:{...process.env, DB_PATH:p, DEMO_DATA_BANNER:banner, NODE_ENV:mode}});
  }
  for (let i=0;i<2;i++) assert.equal(run(['scripts/seed.mjs'],path).status,0);
  const read = ['--input-type=module','-e',`import {db,listServers} from './src/lib/db.ts'; console.log(JSON.stringify([listServers()[0].slug,listServers().length,db().prepare('SELECT COUNT(*) AS n FROM server_samples').get().n]))`];
  const [first,count,n]=JSON.parse(run(read,path).stdout);
  assert.equal(first,'tsl');assert.ok(count>=10);assert.equal(n,0);
  const seedDb = new DatabaseSync(path, { readOnly:true });
  try {
    assert.deepEqual(seedDb.prepare('SELECT slug FROM servers WHERE featured=1').all().map(r => r.slug), ['tsl']);
    assert.equal(seedDb.prepare('SELECT COUNT(*) AS n FROM servers WHERE featured=0').get()?.n, count - 1);
  } finally { seedDb.close(); }
  const gen=['scripts/seed-demo-history.mjs'];
  assert.notEqual(run(gen,path,'true').status,0); assert.notEqual(run(gen,demo).status,0);
  assert.notEqual(run(gen,demo,'true','production').status,0);
  const created=run(gen,demo,'true');assert.equal(created.status,0,created.stderr);
  assert.notEqual(run(gen,demo,'true').status,0);assert.notEqual(run(read,demo).status,0);
  assert.ok(JSON.parse(run(read,demo,'true').stdout)[2]>1000);
  const renamed=join(dir,'renamed.db'); copyFileSync(demo,renamed);
  assert.notEqual(run(read,renamed).status,0,'重命名不能绕过演示库标记');
  assert.equal(JSON.parse(run(read,path).stdout)[2],0);
});

test('探针合并同时触发的任务、并发上限、审核范围、租约、过期清理', () => {
  // Stub the wire boundary in a child process: no DNS, live hosts or network timing required.
  const script = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { db,DAY } from './src/lib/db.ts';
    globalThis.live=0;globalThis.peak=0;globalThis.calls=[];
    registerHooks({load(url,ctx,next) {if(!url.endsWith('/lib/protocol.ts'))return next(url,ctx);
      return {shortCircuit:true,format:'module',source:\`export async function probe(host){
        calls.push(host); peak=Math.max(peak,++live); await new Promise(r=>setTimeout(r,25)); live--;
        return {online:false,playersOnline:null,playersMax:null,latencyMs:null,version:null,motd:[],icon:null};}\`};
    }});
    const {runOnce}=await import('./src/lib/poller.ts');
    const d=db(), ins=d.prepare('INSERT INTO servers(slug,name,address,status) VALUES(?,?,?,?)');
    for (let i=1;i<=12;i++) ins.run('s'+i,'sample','s'+i+'.example',i<10?'approved':i===10?'pending':i===11?'archived':'rejected');
    d.prepare('INSERT INTO probe_leases VALUES (?,?,?)').run(9,'other',Date.now()+DAY);
    d.prepare('INSERT INTO server_samples VALUES (1,?,1,1,2,3)').run(Date.now()-31*DAY);
    const counts=await Promise.all([runOnce(),runOnce(),runOnce(1),runOnce(10),runOnce(11),runOnce(12)]);
    assert.deepEqual(counts,[8,8,1,1,0,0]);assert.equal(peak,4);assert.equal(calls.length,new Set(calls).size);
    assert.equal(d.prepare('SELECT count(*) n FROM server_samples').get().n,9);
  `;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',env:{...process.env,DB_PATH:join(dir,'poll.db')}});
  assert.equal(child.status,0,child.stderr);
});

test('在途探针：目标/状态/租约在写锁内复核，过期读数丢弃，不变编辑保留', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { db, recordSample } from './src/lib/db.ts';
    globalThis.calls=[];
    registerHooks({load(url,ctx,next) {if(!url.endsWith('/lib/protocol.ts'))return next(url,ctx);
      return {shortCircuit:true,format:'module',source:\`export const DEFAULT_JAVA_PORT=25565,DEFAULT_BEDROCK_PORT=19132;
        export function isPublicIPv4(){throw Error('test expects a hostname');}
        export function isAllowedPort(){return true;}
        export async function probe(host){
        calls.push(host); await globalThis.gate;
        return {online:true,playersOnline:5,playersMax:10,latencyMs:9,version:'1.21',motd:[],icon:null};}\`};
    }});
    const {runOnce}=await import('./src/lib/poller.ts');
    const {updateServer}=await import('./src/lib/actions.ts');
    const d=db(), n=()=>d.prepare('SELECT count(*) n FROM server_samples WHERE server_id=1').get().n;
    d.prepare("INSERT INTO servers(slug,name,address,status,verified_owner) VALUES('a','甲','old.example.com','approved',1)").run();
    async function inflight(edit) {
      let release; globalThis.gate=new Promise(r=>release=r);
      const before=calls.length, job=runOnce(1), until=Date.now()+1500;
      while (calls.length===before) { assert.ok(Date.now()<until, '探测未启动'); await new Promise(r=>setTimeout(r,2)); }
      edit(); release(); return job;
    }
    const target={address:'new.example.com',port:25565,edition:'java'};
    assert.equal(await inflight(()=>assert.ok(updateServer(1,target).ok)),0,'改目标后旧读数拒写');
    let s=d.prepare('SELECT * FROM servers WHERE id=1').get();
    assert.deepEqual([n(),s.last_checked_at,s.verified_owner],[0,null,0]);
    assert.equal(d.prepare('SELECT count(*) n FROM probe_leases').get().n,0);
    assert.equal(await inflight(()=>assert.ok(updateServer(1,{...target,name:'改名'}).ok)),1,'目标不变照常写入');
    assert.equal(n(),1);
    assert.equal(await inflight(()=>assert.ok(updateServer(1,{status:'rejected'}).ok)),0,'下架后丢弃');
    d.prepare("UPDATE servers SET status='approved' WHERE id=1").run();
    assert.equal(await inflight(()=>d.prepare('UPDATE probe_leases SET token=? WHERE server_id=1').run('stolen')),0,'租约被他人接管后丢弃');
    assert.equal(n(),1);
    const r={online:true,playersOnline:1,playersMax:2,latencyMs:3,version:null,motd:[],icon:null};
    d.prepare("UPDATE servers SET status='approved' WHERE id=1").run();
    d.prepare('INSERT OR REPLACE INTO probe_leases VALUES (1,?,?)').run('t',Date.now()+60000);
    assert.equal(recordSample(1,r,Date.now(),{token:'x',...target,manual:false}),false);
    assert.equal(recordSample(1,r,Date.now(),{token:'t',...target,port:25566,manual:false}),false);
    assert.equal(recordSample(1,r,Date.now(),{token:'t',...target,manual:false}),true);
    assert.equal(n(),2);
  `;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:6000,env:{...process.env,DB_PATH:join(dir,'stale.db')}});
  assert.equal(child.status,0,child.stderr);
});
