import { defineConfig } from 'astro/config';
import node from '@astrojs/node';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// Keep the stock standalone HTTP server. Add a process-lifetime probe scheduler
// at its entry point, not in request middleware (an idle site still gets sampled).
const adapter = node({ mode: 'standalone', bodySizeLimit: 32 * 1024 });
const configure = adapter.hooks['astro:config:done'];
adapter.hooks['astro:config:done'] = ctx => configure({ ...ctx,
  setAdapter: options => ctx.setAdapter({ ...options, serverEntrypoint: fileURLToPath(new URL('./src/standalone.ts', import.meta.url)) }),
});
let stopDevPoller;
const devProbe = { name: 'minepulse:dev-probe', hooks: {
  'astro:server:start': async () => {
    if (process.env.ENABLE_BUILTIN_POLLER === 'true') {
      const { startPoller } = await import('./src/lib/poller.ts');
      stopDevPoller = startPoller();
    }
  },
  'astro:server:done': async () => { await stopDevPoller?.(); },
} };
// Only public navigation is warmed. Authentication links opt out and HTML stays private, no-store.
export default defineConfig({ output: 'server', adapter, integrations: [devProbe], devToolbar: { enabled: false }, prefetch: { defaultStrategy: 'hover', prefetchAll: true },
  vite: { plugins: [tailwind()] }, server: { host: '127.0.0.1', port: 4321 },
});
