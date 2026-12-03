/**
 * 哪些站内地址必须整页加载，不交给 Astro ClientRouter 软导航。
 * - /login、/admin：不挂 ClientRouter（登录 / 后台会改 cookie、渲染私有内容，Turnstile 也按整页生命周期设计）；
 * - /api/*：不是页面。
 * Base.astro 用它决定是否渲染 <ClientRouter />；客户端在 astro:before-preparation 里用它把这些跳转改成整页跳转，
 * 避免路由器先 fetch 一遍私有 HTML 再发现没有路由器、二次整页加载。
 * 纯函数，服务端与客户端共用。
 */
const FULL_LOAD = /^\/(?:login|admin)(?:\/|$)|^\/api\//;

export function fullLoadOnly(pathname: string): boolean {
  return FULL_LOAD.test(pathname);
}
