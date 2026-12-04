import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import { db } from '../src/lib/db.ts';

// 后台待审行：登录投稿且无服主 → 默认不勾选的「绑定」复选框；游客投稿无复选框；已有服主只提示保留；非待审不出现。
// 公开详情不出现投稿账号。
type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
function elements(node: Node): Element[] {
  return [...('tagName' in node ? [node] : []), ...('childNodes' in node ? node.childNodes.flatMap(elements) : [])];
}
const attr = (el: Element, key: string) => el.attrs.find(a => a.name === key)?.value;
const has = (el: Element, key: string) => el.attrs.some(a => a.name === key);
function text(node: Node): string {
  return 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(text).join('') : '';
}

describe('后台过审绑定：Astro SSR', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const scratch = join(root, 'test-results');
  mkdirSync(scratch, { recursive: true });
  const tmp = mkdtempSync(join(scratch, 'admin-bind-'));
  let server: Awaited<ReturnType<typeof import('astro')['dev']>>, base: string;
  let d: ReturnType<typeof db> | undefined;
  const ids: Record<string, number> = {};
  before(async () => {
    for (const path of ['src', 'astro.config.mjs', 'tsconfig.json', 'package.json', 'public']) cpSync(join(root, path), join(tmp, path), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'dir');
    Object.assign(process.env, { DB_PATH: join(tmp, 'fixture.db'), SESSION_SECRET: 'isolated-admin-bind-session-secret', ADMIN_PASSWORD: 'correct horse battery',
      ENABLE_BUILTIN_POLLER: 'false', ASTRO_TELEMETRY_DISABLED: '1', ASTRO_DISABLE_UPDATE_CHECK: 'true', HOME: tmp, XDG_CONFIG_HOME: tmp });
    delete process.env.ADMIN_EMAILS;
    d = db();
    const user = d.prepare('INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (?,?,?,1,1)');
    user.run(1, 'maker@example.invalid', '投稿玩家');
    user.run(2, 'boss@example.invalid', '原服主');
    const insert = d.prepare(`INSERT INTO servers(slug,name,address,status,submitted_by_user_id,owner_user_id,verified_owner,last_online,last_checked_at)
      VALUES (?,?,?,?,?,?,?,1,?)`);
    d.exec('PRAGMA foreign_keys=OFF');
    for (const [key, status, submitter, owner] of [['dangling', 'pending', 999, null], ['member', 'pending', 1, null], ['guest', 'pending', null, null],
      ['kept', 'pending', 1, 2], ['live', 'approved', 1, null]] as const) {
      ids[key] = Number(insert.run(key, `服务器 ${key}`, `${key}.example.invalid`, status, submitter, owner, owner ? 1 : 0, Date.now()).lastInsertRowid);
    }
    d.exec('PRAGMA foreign_keys=ON');
    const { dev } = await import('astro');
    server = await dev({ root: tmp, logLevel: 'error', cacheDir: join(tmp, '.cache'), server: { host: '127.0.0.1', port: 0 },
      vite: { resolve: { preserveSymlinks: true }, cacheDir: join(tmp, '.vite'), server: { watch: null } } });
    base = `http://127.0.0.1:${server.address.port}`;
  });
  after(async () => { try { await server?.stop(); } finally { d?.close(); rmSync(tmp, { recursive: true, force: true }); } });

  async function page(path: string, admin: boolean) {
    const res = await fetch(base + path, { headers: admin ? { cookie: `${ADMIN_COOKIE}=${createAdminSession()}` } : {}, redirect: 'error' });
    assert.equal(res.status, 200, path);
    const raw = await res.text();
    return { raw, all: elements(parse(raw)) };
  }
  const rowOf = (all: Element[], id: number) => {
    const row = all.find(e => e.tagName === 'li' && attr(e, 'data-id') === String(id));
    assert.ok(row, `行 ${id}`);
    return elements(row);
  };
  const box = (row: Element[]) => row.find(e => e.tagName === 'input' && has(e, 'data-bind-submitter'));

  it('待审：显示投稿昵称、邮箱和默认不勾选的绑定复选框', async () => {
    const { all } = await page('/admin?status=pending', true);
    const member = rowOf(all, ids.member);
    const input = box(member);
    assert.ok(input, '复选框');
    assert.equal(attr(input, 'type'), 'checkbox');
    assert.ok(!has(input, 'checked'), '默认不绑定');
    const label = member.find(e => e.tagName === 'label' && elements(e).includes(input));
    assert.match(text(label!), /绑定投稿账号为服主/);
    const hint = member.find(e => attr(e, 'id') === attr(input, 'aria-describedby'));
    assert.match(text(hint!), /投稿玩家/);
    const account = text(member.find(e => has(e, 'data-submitter'))!);
    assert.match(account, /投稿玩家/);
    assert.match(account, /maker@example\.invalid/);
  });

  it('待审：游客投稿无复选框；已有服主只提示保留', async () => {
    const { all } = await page('/admin?status=pending', true);
    const dangling = rowOf(all, ids.dangling);
    assert.equal(box(dangling), undefined);
    assert.doesNotMatch(text(dangling.find(e => has(e, 'data-submitter'))!), /999|maker@example/);
    const guest = rowOf(all, ids.guest);
    assert.equal(box(guest), undefined);
    assert.match(text(guest.find(e => has(e, 'data-submitter'))!), /游客/);
    const kept = rowOf(all, ids.kept);
    assert.equal(box(kept), undefined);
    assert.ok(kept.some(e => has(e, 'data-bind-kept')));
    assert.match(text(kept.find(e => has(e, 'data-owner'))!), /原服主\s*#2/);
  });

  it('已上架：不出现绑定复选框', async () => {
    const { all } = await page('/admin?status=approved', true);
    assert.equal(box(rowOf(all, ids.live)), undefined);
  });

  it('公开目录与详情 HTML 不泄露投稿账号', async () => {
    for (const path of ['/', '/server/live']) {
      const { raw } = await page(path, false);
      assert.doesNotMatch(raw, /投稿玩家|maker@example\.invalid|submitted_by_user_id|submitter_(nickname|email)/, path);
    }
  });
});
