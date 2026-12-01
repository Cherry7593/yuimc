// 仅由社区 smoke 的临时服务通过 node --import 加载。绝不转发 fetch。
import { writeFileSync } from 'node:fs';

const outbox = process.env.SMOKE_OUTBOX;
if (!outbox || process.env.RESEND_API_KEY !== 'smoke-not-a-key') throw Error('缺少临时发件箱');
globalThis.fetch = async (url, init) => {
  if (url !== 'https://api.resend.com/emails' || init?.method !== 'POST' ||
      new Headers(init.headers).get('authorization') !== 'Bearer smoke-not-a-key') {
    throw Error('社区 smoke 禁止外部 fetch');
  }
  writeFileSync(outbox, init.body, { flag: 'wx', mode: 0o600 });
  return Response.json({ id: 'local-smoke' });
};
