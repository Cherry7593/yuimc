// 公益体检档案存量标注：把已通过官方 / 公开资料核实的四项档案（赞助 / 生电 / 存档 / 白名单）补进库里。
//
//   node scripts/backfill-charity-profile.mjs [--db <path>]                 # 默认 dry-run：只打印将补齐的服务器与字段，不写库
//   node scripts/backfill-charity-profile.mjs [--db <path>] --apply         # 只补当前为 NULL（未标注）的字段
//   node scripts/backfill-charity-profile.mjs [--db <path>] --apply --overwrite  # 已有不同取值时也按下表覆盖
//
// 数据库路径取 --db，其次 DB_PATH 环境变量，最后与应用相同的默认值 data/minepulse.db。
// 绝不删除记录，也绝不把已有取值清空：下表里为 null 的字段（未核实）一律不动。
// dry-run 以只读方式直接打开库（不跑启动迁移，老库缺列时按「全部未标注」预演）；--apply 才经应用 db() 打开（含幂等补列）。
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { CHARITY_FIELDS, CHARITY_VALUES } from '../src/components/charity-profile.ts';

/** 已核实的档案；未核实的字段保持 null，不瞎填。 */
export const VERIFIED_PROFILES = {
  tsl: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'apply' },
  kedama: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'open' },
  nyaacat: { donation_policy: 'voluntary', redstone_policy: 'building', wipe_policy: 'never', whitelist_mode: 'apply' },
  mua: { donation_policy: 'none', redstone_policy: null, wipe_policy: null, whitelist_mode: 'apply' },
  'sjmc-hub': { donation_policy: 'none', redstone_policy: null, wipe_policy: null, whitelist_mode: 'apply' },
  'sjmc-exhibition': { donation_policy: 'none', redstone_policy: 'building', wipe_policy: 'never', whitelist_mode: 'open' },
  'sjmc-sjrs': { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: 'apply' },
  tianjimc: { donation_policy: 'none', redstone_policy: 'moderate', wipe_policy: 'major_update', whitelist_mode: 'open' },
  iminecraft: { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'major_update', whitelist_mode: 'open' },
  assn: { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: 'apply' },
  weeaxe: { donation_policy: 'voluntary', redstone_policy: 'building', wipe_policy: 'never', whitelist_mode: 'open' },
  bilicraft: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: 'major_update', whitelist_mode: 'apply' },
  molecraft: { donation_policy: 'voluntary', redstone_policy: null, wipe_policy: 'never', whitelist_mode: 'open' },
  ict: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'apply' },
  cct: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: 'apply' },
  kaituo: { donation_policy: 'none', redstone_policy: null, wipe_policy: null, whitelist_mode: 'open' },
  ranmc: { donation_policy: 'voluntary', redstone_policy: 'building', wipe_policy: 'never', whitelist_mode: 'open' },
  fengzhiyu: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: 'open' },
  starwilds: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: null },
  windmc: { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: null },
  pueh: { donation_policy: 'voluntary', redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: 'open' },
  vlssu: { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: null },
};
for (const [slug, profile] of Object.entries(VERIFIED_PROFILES)) {
  for (const k of CHARITY_FIELDS) {
    const v = profile[k];
    if (v !== null && !CHARITY_VALUES[k].includes(v)) throw Error(`档案 ${slug}.${k} 取值非法：${v}`);
  }
}

export function parseArgs(argv) {
  const out = { apply: false, overwrite: false, db: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--overwrite') out.overwrite = true;
    else if (a === '--db' || a.startsWith('--db=')) {
      out.db = a === '--db' ? argv[++i] : a.slice(5);
      // 显式给了 --db 却是空值：绝不回退到 DB_PATH / 默认库，免得 --apply 改错库。
      if (!out.db?.trim()) throw Error('--db 需要非空的数据库路径');
    }
    else if (a === '-h' || a === '--help') out.help = true;
    else throw Error(`未知参数：${a}`);
  }
  return out;
}

/** 计算每台服要写的字段：只补 NULL（overwrite 时也改不同的已有值），档案里为 null 的字段从不触碰。 */
export function plan(rows, { overwrite = false, profiles = VERIFIED_PROFILES } = {}) {
  const bySlug = new Map(rows.map(r => [String(r.slug), r]));
  const changes = [], missing = [];
  for (const [slug, profile] of Object.entries(profiles)) {
    const row = bySlug.get(slug);
    if (!row) { missing.push(slug); continue; }
    const fields = [];
    for (const k of CHARITY_FIELDS) {
      const want = profile[k], have = row[k] ?? null;
      if (want === null || want === have) continue;
      if (have === null || overwrite) fields.push({ field: k, from: have, to: want });
    }
    if (fields.length) changes.push({ id: Number(row.id), slug, name: String(row.name), fields });
  }
  return { changes, missing };
}

/** 在调用方的写事务里写入 plan() 的结果；列名只来自 CHARITY_FIELDS 白名单。 */
export function applyChanges(d, changes, now = Date.now()) {
  for (const c of changes) {
    if (!c.fields.every(f => CHARITY_FIELDS.includes(f.field))) throw Error(`非法字段：${c.slug}`);
    d.prepare(`UPDATE servers SET ${c.fields.map(f => `${f.field}=?`).join(', ')}, updated_at=? WHERE id=?`)
      .run(...c.fields.map(f => f.to), now, c.id);
  }
}

export async function backfill({ path, apply = false, overwrite = false, now = Date.now() }) {
  let d, close = false;
  if (apply) {
    process.env.DB_PATH = path;
    const { db } = await import('../src/lib/db.ts');
    d = db();
  } else {
    d = new DatabaseSync(path, { readOnly: true });
    close = true;
  }
  d.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
  try {
    const cols = new Set(d.prepare("SELECT name FROM pragma_table_info('servers')").all().map(r => String(r.name)));
    const migrated = CHARITY_FIELDS.every(k => cols.has(k));
    // 老库（未迁移）预演：四列都按 NULL 处理；--apply 经 db() 打开，必然已补列。
    const select = CHARITY_FIELDS.map(k => (cols.has(k) ? k : `NULL AS ${k}`)).join(',');
    const rows = d.prepare(`SELECT id,slug,name,${select} FROM servers ORDER BY id`).all();
    const result = plan(rows, { overwrite });
    if (apply) applyChanges(d, result.changes, now);
    d.exec(apply ? 'COMMIT' : 'ROLLBACK');
    return { apply, overwrite, migrated, ...result };
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  } finally {
    if (close) d.close();
  }
}

export function report({ apply, overwrite, migrated, changes, missing }) {
  const n = changes.reduce((sum, c) => sum + c.fields.length, 0);
  const lines = [
    apply ? `== 已执行（--apply${overwrite ? ' --overwrite' : ''}）==` : '== dry-run：未写入数据库，确认无误后加 --apply ==',
    `${apply ? '已补齐' : '将补齐'}（${changes.length} 台，${n} 个字段）：`,
    ...(changes.length ? changes.map(c => `  #${c.id}\t${c.slug}\t${c.name}\t${c.fields.map(f => `${f.field}: ${f.from ?? 'NULL'} → ${f.to}`).join('；')}`) : ['  （无）']),
  ];
  if (!migrated) lines.push('注意：库里还没有公益档案列，预演按全部未标注计算；--apply 会先幂等补列。');
  if (missing.length) lines.push(`档案表中库里不存在的 slug（${missing.length}）：${missing.join(', ')}`);
  lines.push(`汇总：${apply ? '写入' : '待写入'} ${n} 个字段，涉及 ${changes.length} 台；${overwrite ? '已有不同取值会被覆盖' : '只补未标注（NULL）字段'}，未删除任何记录。`);
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log('用法：node scripts/backfill-charity-profile.mjs [--db <path>] [--apply] [--overwrite]');
    } else {
      const path = args.db ?? (process.env.DB_PATH || 'data/minepulse.db');
      if (!existsSync(path)) throw Error(`数据库不存在：${path}`);
      console.log(`数据库：${path}`);
      console.log(report(await backfill({ path, apply: args.apply, overwrite: args.overwrite })));
    }
  } catch (e) {
    console.error(`标注失败：${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
}
