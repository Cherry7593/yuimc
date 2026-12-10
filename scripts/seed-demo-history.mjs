// DEMO_DATA_BANNER=true DB_PATH=data/minepulse-demo.db node scripts/seed-demo-history.mjs
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, DEMO_APPLICATION_ID, DEMO_FILENAME, DAY, recordSample } from '../src/lib/db.ts';
import { PROBE_INTERVAL_MS as step } from '../src/lib/model.ts';
import { seed } from './seed.mjs';
import { applyChanges, plan } from './backfill-charity-profile.mjs';
import { addDays, bjDate } from '../src/components/launches.ts';

if (process.env.NODE_ENV === 'production' || process.env.DEMO_DATA_BANNER !== 'true') throw Error('仅限非生产环境，且必须设置 DEMO_DATA_BANNER=true');
const target = resolve(process.env.DB_PATH || join('data', DEMO_FILENAME));
if (basename(target) !== DEMO_FILENAME || [target,target+'-wal',target+'-shm',target+'-journal'].some(p=>existsSync(p))) throw Error(`仅允许创建全新的 ${DEMO_FILENAME}，不会覆盖或更新已有库`);
mkdirSync(dirname(target), {recursive:true});
const stage = mkdtempSync(join(dirname(target),'.minepulse-preview-'));
try {
  // Build privately, then publish with an atomic, no-overwrite hard link.
  const path = join(stage,DEMO_FILENAME);
  const marker = new DatabaseSync(path); marker.exec(`PRAGMA application_id=${DEMO_APPLICATION_ID}`); marker.close();
  process.env.DB_PATH=path;
  const d=db();
  try {
    seed();
    // 演示库同样带上已核实的公益体检档案（与 backfill-charity-profile.mjs --apply 相同），便于预览体检卡与筛选。
    d.exec('BEGIN');
    applyChanges(d, plan(d.prepare('SELECT * FROM servers').all()).changes);
    d.exec('COMMIT');
    const rows = d.prepare('SELECT id FROM servers ORDER BY id').all(), end=Date.now();
    const insert=d.prepare('INSERT INTO server_samples VALUES(?,?,?,?,?,?)');
    d.exec('BEGIN');
    // Deterministic synthetic daily rhythm; this script never opens a real database.
    for (const {id} of rows) {
      for(let i=0; i<7*DAY/step;i++) {
        const at=end-7*DAY+i*step, phase=(at/DAY+8/24-.55)*2*Math.PI;
        const up=(i+id*53)%593>2, n=Math.round((10+3*id)*(1.12+Math.sin(phase)) + 4*(1+Math.sin(i*.13+id)));
        insert.run(id,at,Number(up),up?n:0,up?180:null,up?31+Math.round(11*Math.sin(i*.22+id)):null);
      }
    }
    d.exec('COMMIT');
    // Synthetic, clearly labelled demo MOTDs on two of every three servers (the rest keep none),
    // using light Minecraft colours so both themes' MOTD rendering can be previewed.
    const demoMotd=(id)=>id%3===0?[]:[
      {text:'✦ ',color:'gold'},{text:'演示 MOTD',color:id%2?'aqua':'yellow',bold:true},{text:' · ',color:'dark_gray'},{text:'本地预览数据',color:'white'},
      {text:'\n',color:'gray'},{text:'仅用于展示彩色渲染，',color:'gray'},{text:'不是真实服务器读数',color:'green'},
    ];
    for(const {id} of rows) {
      const last=d.prepare('SELECT * FROM server_samples WHERE server_id=? ORDER BY sampled_at DESC LIMIT 1').get(id);
      recordSample(id,{online:Boolean(last.online),playersOnline:last.players_online,playersMax:last.players_max,latencyMs:last.latency_ms,version:null,motd:last.online?demoMotd(id):[],icon:null},end);
    }
    // 演示开荒记录（相对今天的北京时间日期）：正在开荒、即将开荒各至少 1 条，供本地预览与 E2E 使用。
    const today = bjDate(end), idOf = d.prepare('SELECT id FROM servers WHERE slug=?');
    const launch = d.prepare(`INSERT INTO server_launches(server_id,title,kind,launch_date,summary,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`);
    for (const [slug, kind, days, title, summary] of [
      ['tsl', 'new_season', -2, '26.3 新周目开荒', '全新种子、原版生存，预览用演示数据：和邻居一起从第一棵树开始。'],
      ['kedama', 'major_update', 2, '1.21 大版本升级', '演示数据：升级到新版本，红石机器先做好备份。'],
      ['nyaacat', 'event', 12, '冬日建筑节', '演示数据：限时建筑活动，作品会永久保留在主城。'],
    ]) {
      const row = idOf.get(slug);
      if (row) launch.run(row.id, title, kind, addDays(today, days), summary, end, end);
    }
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { d.close(); }
  linkSync(path,target);
} finally { rmSync(stage,{recursive:true,force:true}); }
console.log(`已创建独立本地演示库 ${target}。预览：DEMO_DATA_BANNER=true DB_PATH=${JSON.stringify(target)} npm run dev`);
