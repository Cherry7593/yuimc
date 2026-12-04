// 仅由 smoke 的临时服务通过 node --import 加载。邮件、MC 流量均不出进程。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import dgram from 'node:dgram';
import { promises as dns } from 'node:dns';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { encodeString, framePacket } from '../src/lib/protocol.ts';

const outbox = process.env.SMOKE_OUTBOX;
if (outbox && process.env.RESEND_API_KEY !== 'smoke-not-a-key') throw Error('临时发件箱配置有误');
const forbidden = () => { throw Error('smoke 禁止 DNS/UDP 探测'); };
dns.Resolver.prototype.resolveSrv = dns.Resolver.prototype.resolve4 = forbidden;
dgram.createSocket = forbidden;
// 固定的字面 IP 不触发 DNS；保留真实路由、会话、挑战、目标校验、协议解析和事务。
// 本进程的 net.connect 绝不调用真实 TCP，其他目的地或端口直接失败。
net.connect = ({ host, port }) => {
  assert.equal(host, '93.184.216.34');
  assert.ok([25565, 25566, 25567].includes(port), `意外的探测端口 ${port}`);
  let sentStatus = false;
  return new Duplex({
    read() {},
    write(packet, _encoding, done) {
      if (!sentStatus) {
        sentStatus = true;
        const description = process.env.SMOKE_MOTD ? readFileSync(process.env.SMOKE_MOTD, 'utf8') : '离线探针夹具';
        const version = port === 25566 ? 'Paper 1.21.4' : port === 25567 ? '未知' : '1.21';
        const status = { description, players: { online: 7, max: 20 }, version: { name: version } };
        this.push(framePacket(0, encodeString(JSON.stringify(status))));
      } else this.push(Buffer.from(packet)); // 回显 Java ping 帧
      done();
    },
  });
};

globalThis.fetch = async (url, init) => {
  if (!outbox || url !== 'https://api.resend.com/emails' || init?.method !== 'POST' ||
      new Headers(init.headers).get('authorization') !== 'Bearer smoke-not-a-key') {
    throw Error('smoke 禁止外部 fetch');
  }
  writeFileSync(outbox, init.body, { flag: 'wx', mode: 0o600 });
  return Response.json({ id: 'local-smoke' });
};
