import test from 'node:test';
import assert from 'node:assert/strict';
import { fullLoadOnly } from '../src/components/nav-policy.ts';

/**
 * onPage() 在三种入口下都必须恰好跑一次：
 *  - 没有 ClientRouter 的页面（/admin、/login）：只有一次普通加载；
 *  - 有 ClientRouter 的初次访问：脚本执行后还会收到一次由 window load 触发的 astro:page-load；
 *  - 软导航：astro:before-swap → astro:after-swap → (新脚本执行) → astro:page-load。
 * 每个模块实例都是全新的（?case=），document 用最小的 EventTarget 替身。
 */
type FakeDoc = EventTarget & { readyState: DocumentReadyState };
let n = 0;
async function fresh(readyState: DocumentReadyState = 'complete') {
  const doc = Object.assign(new EventTarget(), { readyState }) as FakeDoc;
  (globalThis as { document?: unknown }).document = doc;
  const mod = (await import(`../src/components/page.client.ts?case=${++n}`)) as typeof import('../src/components/page.client.ts');
  const fire = (name: string) => doc.dispatchEvent(new Event(name));
  return { doc, onPage: mod.onPage, fire };
}
function recorder() {
  const signals: AbortSignal[] = [];
  return { signals, init: (s: AbortSignal) => void signals.push(s) };
}

test('without a router the init runs exactly once and is never aborted', async () => {
  const { onPage } = await fresh('complete');
  const r = recorder();
  onPage(r.init);
  assert.equal(r.signals.length, 1);
  assert.equal(r.signals[0].aborted, false);
});

test('a script evaluated while the document is still loading waits for DOMContentLoaded', async () => {
  const { doc, onPage, fire } = await fresh('loading');
  const r = recorder();
  onPage(r.init);
  assert.equal(r.signals.length, 0);
  doc.readyState = 'interactive';
  fire('DOMContentLoaded');
  assert.equal(r.signals.length, 1);
  fire('astro:page-load'); // ClientRouter 在 window load 时补发一次
  assert.equal(r.signals.length, 1, '初次访问不能重复初始化');
});

test('router first load: the load-time astro:page-load does not re-run the init', async () => {
  const { onPage, fire } = await fresh('complete');
  const r = recorder();
  onPage(r.init);
  fire('astro:page-load');
  assert.equal(r.signals.length, 1);
});

test('soft navigation aborts the old page scope and re-runs with a fresh signal', async () => {
  const { onPage, fire } = await fresh('complete');
  const a = recorder();
  const b = recorder();
  onPage(a.init);
  onPage(b.init);
  fire('astro:page-load');

  fire('astro:before-preparation');
  assert.equal(a.signals[0].aborted, false, '只开始准备、还没换页时旧页面监听仍然有效');
  fire('astro:before-swap');
  assert.equal(a.signals[0].aborted, true, '换页前旧页面的监听全部解绑');
  assert.equal(b.signals[0].aborted, true);
  fire('astro:after-swap');
  fire('astro:page-load');
  assert.equal(a.signals.length, 2);
  assert.equal(b.signals.length, 2);
  assert.equal(a.signals[1].aborted, false);
  assert.equal(a.signals[1], b.signals[1], '同一页的初始化共用一个页面作用域');

  fire('astro:before-swap');
  fire('astro:after-swap');
  fire('astro:page-load');
  assert.equal(a.signals.length, 3);
  assert.equal(a.signals[1].aborted, true);
});

test('a module first executed after a soft swap runs immediately and only once for that page', async () => {
  const { onPage, fire } = await fresh('complete');
  onPage(() => {}); // 先有别的模块把生命周期挂上
  fire('astro:page-load');
  fire('astro:before-swap');
  fire('astro:after-swap');
  const r = recorder();
  onPage(r.init); // ClientRouter 在 after-swap 之后、page-load 之前执行新页面的脚本
  assert.equal(r.signals.length, 1);
  fire('astro:page-load');
  assert.equal(r.signals.length, 1);
  assert.equal(r.signals[0].aborted, false);
});

test('a throwing init does not stop the others', async () => {
  const { onPage } = await fresh('complete');
  const reported: unknown[] = [];
  const g = globalThis as { reportError?: (e: unknown) => void };
  const prev = g.reportError;
  g.reportError = (e) => void reported.push(e);
  try {
    const r = recorder();
    onPage(() => {
      throw new Error('boom');
    });
    onPage(r.init);
    assert.equal(r.signals.length, 1);
    assert.equal(reported.length, 1);
  } finally {
    g.reportError = prev;
  }
});

test('auth, admin and API URLs always take a full page load', () => {
  for (const p of ['/login', '/login/', '/admin', '/admin/', '/api/account/logout', '/api/servers']) {
    assert.equal(fullLoadOnly(p), true, p);
  }
  for (const p of ['/', '/submit', '/server/tsl', '/tag/pvp', '/edition/java', '/administrator', '/loginx', '/apis']) {
    assert.equal(fullLoadOnly(p), false, p);
  }
});

test('public navigation warms hovered links', async () => {
  delete (globalThis as { document?: unknown }).document; // 上面的替身会让 astro 依赖误判为浏览器环境
  const { default: config } = (await import('../astro.config.mjs')) as { default: { prefetch?: unknown } };
  assert.deepEqual(config.prefetch, { defaultStrategy: 'hover', prefetchAll: true });
});
