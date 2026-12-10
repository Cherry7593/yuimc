// 目录升级为中文正版公益服专站后的存量清理：把白名单（CHARITY_WHITELIST）以外、仍为 approved / pending 的服务器下架。
//
//   node scripts/prune-non-charity.mjs [--db <path>]            # 默认 dry-run：只打印将下架 / 保留的清单，不写库
//   node scripts/prune-non-charity.mjs [--db <path>] --apply    # 真正写库
//
// 数据库路径取 --db，其次 DB_PATH 环境变量，最后与应用相同的默认值 data/minepulse.db。
// 下架 = status='rejected'、featured=0、写审核备注与 updated_at；绝不物理 DELETE，样本、评价、举报与外键全部保留。
// 离开公开目录的条目同时记入 directory_removals，sitemap 的列表 lastmod 随之前进。
// dry-run 以只读方式直接打开库，不跑应用的启动迁移，保证预演对库零写入；--apply 才经应用 db() 打开（含迁移）。
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { CHARITY_WHITELIST, isPublicListing, PRUNE_REVIEW_NOTE } from '../src/lib/directory-policy.ts';
import { matchingTopics } from '../src/lib/topics.ts';

export function parseArgs(argv) {
  const out = { apply: false, db: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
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

/** apply=false 时以只读连接预演；apply=true 时经应用 db()（DB_PATH=path）在一个写事务里下架。 */
export async function prune({ path, apply = false, now = Date.now() }) {
  let d, close = false;
  if (apply) {
    process.env.DB_PATH = path;
    const { db } = await import('../src/lib/db.ts');
    d = db();
  } else {
    d = new DatabaseSync(path, { readOnly: true });
    close = true;
  }
  const allow = new Set(CHARITY_WHITELIST);
  d.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
  try {
    const rows = d.prepare(`SELECT id,slug,name,region,auth_mode,status,edition,tags FROM servers
      WHERE status IN ('approved','pending') ORDER BY id`).all();
    const pruned = rows.filter(r => !allow.has(String(r.slug)));
    const kept = rows.filter(r => allow.has(String(r.slug)));
    const present = new Set(d.prepare('SELECT slug FROM servers').all().map(r => String(r.slug)));
    const missing = CHARITY_WHITELIST.filter(s => !present.has(s));
    if (apply && pruned.length) {
      const reject = d.prepare(`UPDATE servers SET status='rejected', featured=0, review_note=?, updated_at=?
        WHERE id=? AND status IN ('approved','pending')`);
      const stamp = d.prepare(`INSERT INTO directory_removals VALUES (?, ?) ON CONFLICT(path)
        DO UPDATE SET changed_at = MAX(changed_at, excluded.changed_at)`);
      for (const r of pruned) {
        reject.run(PRUNE_REVIEW_NOTE, now, r.id);
        if (isPublicListing(r)) {
          for (const p of ['/', ...matchingTopics({ edition: r.edition, tags: JSON.parse(String(r.tags)) }).map(t => t.path)]) stamp.run(p, now);
        }
      }
    }
    d.exec(apply ? 'COMMIT' : 'ROLLBACK');
    const pick = ({ id, slug, name, region, auth_mode, status }) => ({ id: Number(id), slug, name, region, auth_mode, status });
    return { apply, pruned: pruned.map(pick), kept: kept.map(pick), missing };
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  } finally {
    if (close) d.close();
  }
}

function table(rows) {
  if (!rows.length) return '  （无）';
  return rows.map(r => `  #${r.id}\t${r.slug}\t${r.name}\t${r.region}\t${r.auth_mode}\t${r.status}`).join('\n');
}

export function report({ apply, pruned, kept, missing }) {
  const lines = [
    apply ? '== 已执行（--apply）==' : '== dry-run：未写入数据库，确认无误后加 --apply ==',
    `${apply ? '已下架' : '将下架'}（非白名单的 approved / pending，共 ${pruned.length} 台）：`,
    '  id\tslug\tname\tregion\tauth_mode\tstatus',
    table(pruned),
    `保留（白名单内，共 ${kept.length} 台）：`,
    table(kept),
  ];
  // 白名单内但地区 / 验证方式不合规的 approved 行不会被下架，也不会公开；提醒到后台修正字段。
  const hidden = kept.filter(r => r.status === 'approved' && !isPublicListing(r));
  if (hidden.length) lines.push(`注意：以下白名单服的地区或验证方式不符合公开准入，当前不会展示，请在后台改为 cn + 正版 / 外置皮肤站：`, table(hidden));
  if (missing.length) lines.push(`白名单中库里不存在的 slug（${missing.length}）：${missing.join(', ')}`);
  lines.push(`汇总：${apply ? '下架' : '待下架'} ${pruned.length}，保留 ${kept.length}，白名单缺失 ${missing.length}。` +
    (apply ? `已写入 status='rejected'、featured=0、review_note='${PRUNE_REVIEW_NOTE}'，未删除任何记录。` : ''));
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log('用法：node scripts/prune-non-charity.mjs [--db <path>] [--apply]');
    } else {
      const path = args.db ?? (process.env.DB_PATH || 'data/minepulse.db');
      // 打开不存在的路径会新建空库：路径写错时直接报错，而不是“成功清理 0 台”。
      if (!existsSync(path)) throw Error(`数据库不存在：${path}`);
      console.log(`数据库：${path}`);
      console.log(report(await prune({ path, apply: args.apply })));
    }
  } catch (e) {
    console.error(`清理失败：${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
}
