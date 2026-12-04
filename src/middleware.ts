import { defineMiddleware } from 'astro:middleware';

// HTML includes the account menu and can include private drafts or admin controls. Do not
// let shared caches reuse it for another visitor; badges use their own revalidation policy.
export const onRequest = defineMiddleware(async (_ctx, next) => {
  const response = await next();
  if (response.headers.get('content-type')?.startsWith('text/html')) {
    response.headers.set('cache-control', 'private, no-store');
    response.headers.set('x-frame-options', 'DENY');
  }
  return response;
});
