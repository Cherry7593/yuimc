export { startServer, handler, options } from '@astrojs/node/server.js';
import { startPoller } from './lib/poller.ts';
if (process.env.ASTRO_NODE_AUTOSTART !== 'disabled') startPoller();
