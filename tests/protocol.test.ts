import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';
import net from 'node:net';
import { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { describe, it, after } from 'node:test';
import zlib from 'node:zlib';

import {
  ProbeRejectedError,
  ProtocolError,
  RAKNET_MAGIC,
  bedrockStatusOverSocket,
  buildHandshake,
  buildUnconnectedPing,
  createProber,
  decodeVarInt,
  encodeString,
  encodeVarInt,
  escapeHtml,
  framePacket,
  LIMITS,
  isAllowedPort,
  isPublicIPv4,
  javaStatusOverStream,
  jsonDepth,
  normalizeHost,
  parseChatComponent,
  parseJavaStatus,
  parseLegacyMotd,
  parseUnconnectedPong,
  probe,
  renderMotd,
  resolveTarget,
  safeJsonParse,
  sanitizeFavicon,
} from '../src/lib/protocol.ts';
import type { DnsResolver, SrvRecordLike } from '../src/lib/protocol.ts';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(data, zlib.crc32(t)));
  return Buffer.concat([len, t, data, crc]);
}

function makePng(w = 64, h = 64): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (1 + w * 4)); // filter byte 0 per row, transparent pixels
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const dataUri = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;

function fakeDns(opts: {
  a?: Record<string, string[] | Error>;
  srv?: Record<string, SrvRecordLike[] | Error>;
}): DnsResolver & { calls: string[] } {
  const calls: string[] = [];
  const nx = () => Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' });
  return {
    calls,
    async resolve4(host) {
      calls.push(`A ${host}`);
      const v = opts.a?.[host];
      if (v instanceof Error) throw v;
      if (!v) throw nx();
      return v;
    },
    async resolveSrv(name) {
      calls.push(`SRV ${name}`);
      const v = opts.srv?.[name];
      if (v instanceof Error) throw v;
      if (!v) throw Object.assign(new Error('querySrv ENODATA'), { code: 'ENODATA' });
      return v;
    },
  };
}

async function assertRejected(p: Promise<unknown>, code?: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ProbeRejectedError, `expected ProbeRejectedError, got ${String(err)}`);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

// --- Java fixture server ----------------------------------------------------

type JavaFixtureMode = {
  /** raw bytes to send instead of a proper status frame */
  rawStatus?: Buffer;
  statusJson?: string;
  pong?: 'echo' | 'wrong' | 'none' | 'close';
  silent?: boolean;
};

interface Captured {
  protocol?: number;
  host?: string;
  port?: number;
  nextState?: number;
}

async function javaFixture(mode: JavaFixtureMode) {
  const captured: Captured = {};
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let stage = 0;
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const len = decodeVarInt(buf, 0);
        if (!len || buf.length < len.size + len.value) return;
        const frame = buf.subarray(len.size, len.size + len.value);
        buf = buf.subarray(len.size + len.value);
        const id = decodeVarInt(frame, 0)!;
        if (stage === 0) {
          let off = id.size;
          const proto = decodeVarInt(frame, off)!;
          off += proto.size;
          const sl = decodeVarInt(frame, off)!;
          off += sl.size;
          captured.protocol = proto.value;
          captured.host = frame.subarray(off, off + sl.value).toString('utf8');
          off += sl.value;
          captured.port = frame.readUInt16BE(off);
          captured.nextState = decodeVarInt(frame, off + 2)!.value;
          stage = 1;
        } else if (stage === 1) {
          assert.equal(id.value, 0);
          stage = 2;
          if (mode.silent) return;
          if (mode.rawStatus) sock.write(mode.rawStatus);
          else sock.write(framePacket(0x00, encodeString(mode.statusJson ?? '{}')));
        } else if (stage === 2 && id.value === 1) {
          const payload = frame.subarray(id.size);
          if (mode.pong === 'close') sock.destroy();
          else if (mode.pong === 'wrong') sock.write(framePacket(0x01, Buffer.alloc(8, 7)));
          else if (mode.pong !== 'none') setTimeout(() => sock.write(framePacket(0x01, payload)), 15);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    captured,
    connect: () => net.connect(port, '127.0.0.1'),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// --- Bedrock fixture server -------------------------------------------------

function pongPacket(time: bigint, str: string, magic = RAKNET_MAGIC): Buffer {
  const s = Buffer.from(str, 'utf8');
  const b = Buffer.alloc(35 + s.length);
  b[0] = 0x1c;
  b.writeBigInt64BE(time, 1);
  b.writeBigInt64BE(123456789n, 9);
  magic.copy(b, 17);
  b.writeUInt16BE(s.length, 33);
  s.copy(b, 35);
  return b;
}

async function bedrockFixture(reply: (ping: Buffer) => Buffer | null) {
  const server = dgram.createSocket('udp4');
  let pings = 0;
  server.on('message', (msg, rinfo) => {
    pings++;
    const out = reply(msg);
    if (out) server.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => server.bind(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    get pings() {
      return pings;
    },
    async client() {
      const sock = dgram.createSocket('udp4');
      await new Promise<void>((r) => sock.connect(port, '127.0.0.1', r));
      return sock;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const MOTD_STR = 'MCPE;§aHello §gGold;712;1.21.30;5;20;13253860892328930865;Bedrock level;Survival;1;19132;19133;';

// ---------------------------------------------------------------------------
// codec
// ---------------------------------------------------------------------------

describe('VarInt', () => {
  const vectors: Array<[number, string]> = [
    [0, '00'],
    [1, '01'],
    [127, '7f'],
    [128, '8001'],
    [255, 'ff01'],
    [25565, 'ddc701'],
    [2097151, 'ffff7f'],
    [2147483647, 'ffffffff07'],
    [-1, 'ffffffff0f'],
    [-2147483648, '8080808008'],
  ];
  for (const [value, hex] of vectors) {
    it(`round-trips ${value}`, () => {
      assert.equal(encodeVarInt(value).toString('hex'), hex);
      assert.deepEqual(decodeVarInt(Buffer.from(hex, 'hex')), { value, size: hex.length / 2 });
    });
  }
  it('returns null on incomplete input and throws on >5 bytes', () => {
    assert.equal(decodeVarInt(Buffer.from('80', 'hex')), null);
    assert.equal(decodeVarInt(Buffer.alloc(0)), null);
    assert.throws(() => decodeVarInt(Buffer.from('ffffffffff01', 'hex')), ProtocolError);
    assert.throws(() => decodeVarInt(Buffer.from('ffffffff1f', 'hex')), ProtocolError);
    assert.throws(() => encodeVarInt(2 ** 31), RangeError);
    assert.throws(() => encodeVarInt(1.5), RangeError);
  });
  it('builds a spec-compliant handshake', () => {
    const hs = buildHandshake('mc.example.com', 25565);
    const len = decodeVarInt(hs)!;
    assert.equal(hs.length, len.size + len.value);
    const body = hs.subarray(len.size);
    assert.equal(body[0], 0x00); // packet id
    assert.equal(body.subarray(1, 6).toString('hex'), 'ffffffff0f'); // protocol -1
    assert.equal(body[6], 14);
    assert.equal(body.subarray(7, 21).toString(), 'mc.example.com');
    assert.equal(body.readUInt16BE(21), 25565);
    assert.equal(body[23], 1); // next state: status
  });
});

// ---------------------------------------------------------------------------
// MOTD
// ---------------------------------------------------------------------------

describe('MOTD parsing', () => {
  it('parses legacy § codes (Java)', () => {
    assert.deepEqual(parseLegacyMotd('§aHello §lWorld§r!\n§oit'), [
      { text: 'Hello ', color: '#55ff55' },
      { text: 'World', color: '#55ff55', bold: true },
      { text: '!\n' },
      { text: 'it', italic: true },
    ]);
  });
  it('maps every legacy §0-§f code to the matching named colour', () => {
    const hex = ['000000', '0000aa', '00aa00', '00aaaa', 'aa0000', 'aa00aa', 'ffaa00', 'aaaaaa',
      '555555', '5555ff', '55ff55', '55ffff', 'ff5555', 'ff55ff', 'ffff55', 'ffffff'];
    for (let i = 0; i < 16; i++) {
      const code = i.toString(16);
      assert.deepEqual(parseLegacyMotd(`§${code}x§${code.toUpperCase()}y`), [{ text: 'xy', color: `#${hex[i]}` }], code);
      assert.deepEqual(parseLegacyMotd(`§${code}x`, 'bedrock'), [{ text: 'x', color: `#${hex[i]}` }], code);
    }
  });
  it('colour codes reset bold/italic; unknown and dangling codes are dropped', () => {
    assert.deepEqual(parseLegacyMotd('§l§cA§zB§'), [{ text: 'AB', color: '#ff5555' }]);
  });
  it('supports BungeeCord §x hex colours', () => {
    assert.deepEqual(parseLegacyMotd('§x§1§2§a§B§c§dHex'), [{ text: 'Hex', color: '#12abcd' }]);
  });
  it('supports Bedrock-only colour codes', () => {
    assert.deepEqual(parseLegacyMotd('§gCoin§mRed', 'bedrock'), [
      { text: 'Coin', color: '#ddd605' },
      { text: 'Red', color: '#971607' },
    ]);
    // on Java §m is strikethrough (no colour)
    assert.deepEqual(parseLegacyMotd('§mX', 'java'), [{ text: 'X' }]);
  });
  it('parses JSON chat components with inheritance', () => {
    const runs = parseChatComponent({
      text: 'A',
      color: 'gold',
      bold: true,
      extra: [
        'b',
        { text: 'C', color: '#FF00ff', bold: false },
        { text: 'D', italic: true, extra: [{ text: 'E', color: 'reset' }] },
        { translate: 'x.y', fallback: 'F' },
        { text: '§9G' },
      ],
    });
    assert.deepEqual(runs, [
      { text: 'Ab', color: '#ffaa00', bold: true },
      { text: 'C', color: '#ff00ff' },
      { text: 'D', color: '#ffaa00', bold: true, italic: true },
      { text: 'E', bold: true, italic: true },
      { text: 'F', color: '#ffaa00', bold: true },
      { text: 'G', color: '#5555ff' },
    ]);
  });
  it('handles array components and primitives', () => {
    assert.deepEqual(parseChatComponent([{ text: 'x', color: 'red' }, 'y', 3]), [{ text: 'xy3', color: '#ff5555' }]);
    assert.deepEqual(parseChatComponent('plain'), [{ text: 'plain' }]);
    assert.deepEqual(parseChatComponent(null), []);
  });
  it('ignores invalid colours and strips control/bidi characters', () => {
    assert.deepEqual(parseChatComponent({ text: 'a\u202eb\u0000c\r\nd', color: 'red;x:1' }), [{ text: 'abc\nd' }]);
  });
  it('bounds component depth, node count and text length', () => {
    let deep: unknown = { text: 'leaf' };
    for (let i = 0; i < 100; i++) deep = { text: '', extra: [deep] };
    assert.deepEqual(parseChatComponent(deep), []);
    const wide = { text: '', extra: Array.from({ length: 5000 }, (_, i) => ({ text: 'x', color: i % 2 ? 'red' : 'blue' })) };
    const runs = parseChatComponent(wide);
    assert.ok(runs.length <= 256);
    const long = parseChatComponent('y'.repeat(100_000));
    assert.equal(long[0]!.text.length, 1024);
  });
});

describe('renderMotd (XSS safety)', () => {
  it('escapes text and renders styles', () => {
    const html = renderMotd([
      { text: '<script>alert("x")</script>&\'`', color: '#FF0000', bold: true },
      { text: 'line1\nline2', italic: true },
    ]);
    assert.equal(
      html,
      '<span style="color:#ff0000;font-weight:bold">&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;&#96;</span>' +
        '<span style="font-style:italic">line1<br>line2</span>',
    );
  });
  it('drops malicious colours and non-boolean styles from untrusted runs', () => {
    const html = renderMotd([
      { text: 'a', color: 'red;background:url(javascript:alert(1))' },
      { text: 'b', color: '#fff" onmouseover="x' },
      { text: 'c', bold: 'true' as unknown as boolean },
      { text: 1 as unknown as string },
      null as unknown as { text: string },
    ]);
    assert.equal(html, 'abc');
    assert.ok(!html.includes('javascript'));
    assert.equal(renderMotd(undefined), '');
    assert.equal(renderMotd('<b>' as unknown as []), '');
  });
  it('end-to-end: hostile component JSON yields inert HTML', () => {
    const runs = parseChatComponent({ text: '<img src=x onerror=alert(1)>', color: 'javascript:alert(1)' });
    assert.equal(renderMotd(runs), '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(escapeHtml('"<>&'), '&quot;&lt;&gt;&amp;');
  });
});

// ---------------------------------------------------------------------------
// JSON / icon / status
// ---------------------------------------------------------------------------

describe('JSON limits', () => {
  it('measures depth ignoring brackets in strings', () => {
    assert.equal(jsonDepth('{"a":"[[[[{{{{","b":[1,[2]]}'), 3);
  });
  it('rejects overly deep JSON before parsing', () => {
    assert.throws(() => safeJsonParse('['.repeat(33) + ']'.repeat(33)), ProtocolError);
    assert.deepEqual(safeJsonParse('[[1]]'), [[1]]);
    assert.throws(() => safeJsonParse('{bad'), ProtocolError);
  });
});

describe('favicon', () => {
  const png = makePng();
  it('accepts a real PNG and canonicalises base64 (newlines allowed)', () => {
    const b64 = png.toString('base64');
    const wrapped = `data:image/png;base64,${b64.slice(0, 10)}\n${b64.slice(10)}`;
    assert.equal(sanitizeFavicon(wrapped), dataUri(png));
  });
  it('rejects non-PNG and malformed images', () => {
    const badCrc = Buffer.from(png);
    badCrc[30]! ^= 0xff;
    const truncated = png.subarray(0, png.length - 12);
    const trailing = Buffer.concat([png, Buffer.from('junk')]);
    const cases: unknown[] = [
      null,
      42,
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'javascript:alert(1)',
      `data:image/png;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`,
      dataUri(badCrc),
      dataUri(truncated),
      dataUri(trailing),
      dataUri(makePng(32, 64)),
      dataUri(makePng(512, 512)),
      'data:image/png;base64,@@@@',
      `data:image/png;base64,${png.toString('base64')}"><script>`,
    ];
    for (const c of cases) assert.equal(sanitizeFavicon(c), null, String(c).slice(0, 60));
  });
});

describe('parseJavaStatus', () => {
  it('extracts fields', () => {
    const s = parseJavaStatus(
      JSON.stringify({
        version: { name: '§cPaper 1.21.4', protocol: 769 },
        players: { online: 3, max: 100, sample: [] },
        description: { text: 'Hi', color: 'aqua' },
        favicon: dataUri(makePng()),
      }),
    );
    assert.equal(s.version, 'Paper 1.21.4');
    assert.equal(s.protocol, 769);
    assert.equal(s.playersOnline, 3);
    assert.equal(s.playersMax, 100);
    assert.deepEqual(s.motd, [{ text: 'Hi', color: '#55ffff' }]);
    assert.ok(s.icon?.startsWith('data:image/png;base64,'));
  });
  it('tolerates missing/invalid fields', () => {
    const s = parseJavaStatus('{"players":{"online":-1,"max":"20"},"description":"§eYo","favicon":"x"}');
    assert.deepEqual(s, { version: null, protocol: null, playersOnline: null, playersMax: null, motd: [{ text: 'Yo', color: '#ffff55' }], icon: null });
    assert.throws(() => parseJavaStatus('[]'), ProtocolError);
  });
});

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

describe('IPv4 allowlist', () => {
  it('classifies addresses', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '45.33.1.1', '100.63.255.255', '100.128.0.0', '172.32.0.1', '198.20.0.1', '223.255.255.255']) {
      assert.equal(isPublicIPv4(ip), true, ip);
    }
    for (const ip of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
      '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7',
      '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
      '01.1.1.1', '1.1.1', '1.1.1.1.1', '256.1.1.1', ' 1.1.1.1',
    ]) {
      assert.equal(isPublicIPv4(ip), false, ip);
    }
  });
  it('normalises hosts and rejects dangerous forms', () => {
    assert.deepEqual(normalizeHost('Play.Example.COM.'), { kind: 'name', name: 'play.example.com' });
    assert.deepEqual(normalizeHost('1.2.3.4'), { kind: 'ipv4', ip: '1.2.3.4' });
    assert.deepEqual(normalizeHost('mc.例え.jp'), { kind: 'name', name: 'mc.xn--r8jz45g.jp' });
    for (const h of [
      '::1', '[::1]', '2001:db8::1', 'example.com:25565', 'localhost', 'foo.localhost', 'printer.local',
      'db.internal', 'metadata', '127.1', '0x7f000001', '2130706433', '0177.0.0.1', '1.2.3.4.5',
      '1.in-addr.arpa', 'x.home.arpa',
    ]) {
      assert.throws(() => normalizeHost(h), ProbeRejectedError, h);
    }
    for (const h of ['', 'a'.repeat(300), 'bad host.com', 'evil/.com', '-a.com', 'a..b']) {
      assert.throws(() => normalizeHost(h), ProbeRejectedError, h);
    }
  });
});

describe('resolveTarget', () => {
  it('does not allow legacy port overrides for direct, crossplay or SRV targets', async () => {
    const saved = process.env.MC_PROBE_EXTRA_PORTS;
    process.env.MC_PROBE_EXTRA_PORTS = '443,999,6379';
    try {
      const dns = fakeDns({ srv: { '_minecraft._tcp.mc.example.com': [
        { name: 'node.example.net', port: 6379, weight: 0, priority: 0 },
      ] } });
      const p = createProber(dns);
      await assertRejected(p('mc.example.com', 999, 'java'), 'TARGET_REJECTED');
      await assertRejected(p('mc.example.com', 6379, 'crossplay'), 'TARGET_REJECTED');
      await assertRejected(p('mc.example.com', 25565, 'java'), 'TARGET_REJECTED');
    } finally {
      if (saved === undefined) delete process.env.MC_PROBE_EXTRA_PORTS;
      else process.env.MC_PROBE_EXTRA_PORTS = saved;
    }
  });
  it('pins a public A record', async () => {
    const dns = fakeDns({ a: { 'mc.example.com': ['93.184.216.34'] } });
    assert.deepEqual(await resolveTarget('mc.example.com', 25565, 'java', dns), {
      ip: '93.184.216.34',
      port: 25565,
      handshakeHost: 'mc.example.com',
    });
    assert.deepEqual(dns.calls, ['SRV _minecraft._tcp.mc.example.com', 'A mc.example.com']);
  });
  it('follows SRV only for default Java port and validates its target', async () => {
    const dns = fakeDns({
      srv: { '_minecraft._tcp.mc.example.com': [{ name: 'node.example.net', port: 31234, priority: 0, weight: 5 }] },
      a: { 'node.example.net': ['8.8.4.4'], 'mc.example.com': ['9.9.9.9'] },
    });
    assert.deepEqual(await resolveTarget('mc.example.com', 25565, 'java', dns), {
      ip: '8.8.4.4', port: 31234, handshakeHost: 'mc.example.com',
    });
    assert.equal((await resolveTarget('mc.example.com', 25566, 'java', dns)).ip, '9.9.9.9');
    const bedrock = await resolveTarget('mc.example.com', 19132, 'bedrock', dns);
    assert.equal(bedrock.ip, '9.9.9.9');
    assert.ok(!dns.calls.slice(2).some((c) => c.startsWith('SRV')));
  });
  it('rejects SRV pointing to private IPs or untrusted ports', async () => {
    const a = { 'internal.example.net': ['8.8.4.4'] };
    const priv = fakeDns({
      srv: { '_minecraft._tcp.mc.example.com': [{ name: 'internal.example.net', port: 31234, priority: 0, weight: 0 }] }, a,
    });
    assert.equal((await resolveTarget('mc.example.com', 25565, 'java', priv)).ip, '8.8.4.4');
    a['internal.example.net'].push('10.0.0.5'); // 下一轮必须重新校验，混入一个非公网地址即拒绝
    await assertRejected(resolveTarget('mc.example.com', 25565, 'java', priv), 'TARGET_REJECTED');
    for (const blocked of [999, 3306, 5432, 6379]) {
      const dns = fakeDns({
        srv: { '_minecraft._tcp.mc.example.com': [{ name: 'node.example.net', port: blocked, priority: 0, weight: 0 }] },
      });
      await assertRejected(resolveTarget('mc.example.com', 25565, 'java', dns), 'TARGET_REJECTED');
      assert.deepEqual(dns.calls, ['SRV _minecraft._tcp.mc.example.com']);
    }
    const loop = fakeDns({ srv: { '_minecraft._tcp.mc.example.com': [{ name: 'localhost', port: 25565, priority: 0, weight: 0 }] } });
    await assertRejected(resolveTarget('mc.example.com', 25565, 'java', loop), 'TARGET_REJECTED');
  });
  it('rejects when any A record is non-public (rebinding/mixed answers)', async () => {
    const dns = fakeDns({ a: { 'mc.example.com': ['8.8.8.8', '127.0.0.1'] } });
    await assertRejected(resolveTarget('mc.example.com', 25565, 'java', dns), 'TARGET_REJECTED');
  });
  it('treats DNS failures as ordinary errors (not rejections)', async () => {
    await assert.rejects(resolveTarget('nx.example.com', 25565, 'java', fakeDns({})), (e: unknown) => !(e instanceof ProbeRejectedError));
  });
  it('allows public high ports; rejects privileged and sensitive ports before DNS', async () => {
    const dns = fakeDns({ a: { 'mc.example.com': ['8.8.8.8'] } });
    for (const ed of ['java', 'bedrock'] as const) {
      for (const port of [1000, 1009, 1025, 25566, 31234, 65535]) {
        assert.equal((await resolveTarget('mc.example.com', port, ed, dns)).port, port);
      }
      const lookups = dns.calls.length;
      for (const port of [1, 22, 53, 80, 443, 999, 1080, 1433, 1521, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 9200, 9300, 11211, 27017]) {
        await assertRejected(resolveTarget('mc.example.com', port, ed, dns), 'TARGET_REJECTED');
      }
      assert.equal(dns.calls.length, lookups);
      await assertRejected(resolveTarget('127.0.0.1', 31234, ed, dns), 'TARGET_REJECTED');
    }
    for (const invalid of [-1, 0, 65536, 31234.5, NaN, Infinity]) assert.equal(isAllowedPort(invalid), false);
  });
});

describe('probe() security boundary', () => {
  const dangerous: Array<[string, number, 'java' | 'bedrock' | 'crossplay']> = [
    ['127.0.0.1', 25565, 'java'],
    ['10.0.0.1', 25565, 'java'],
    ['169.254.169.254', 25565, 'java'],
    ['192.168.1.10', 19132, 'bedrock'],
    ['0.0.0.0', 19132, 'bedrock'],
    ['::1', 25565, 'java'],
    ['[2001:4860::8888]', 25565, 'java'],
    ['localhost', 25565, 'java'],
    ['redis.internal', 25565, 'crossplay'],
    ['8.8.8.8', 22, 'java'],
    ['8.8.8.8', 6379, 'java'],
    ['8.8.8.8', 53, 'bedrock'],
  ];
  for (const [addr, port, ed] of dangerous) {
    it(`rejects ${addr}:${port} (${ed}) without leaking details`, async () => {
      await assert.rejects(probe(addr, port, ed), (err: unknown) => {
        assert.ok(err instanceof ProbeRejectedError);
        assert.ok(!err.message.includes(addr.replace(/[[\]]/g, '')));
        assert.ok(!err.message.includes(String(port)));
        return true;
      });
    });
  }
  it('rejects invalid edition / port types', async () => {
    await assertRejected(probe('8.8.8.8', 25565, 'http' as 'java'), 'INVALID_INPUT');
    await assertRejected(probe('8.8.8.8', 25565.5, 'java'), 'INVALID_INPUT');
    await assertRejected(probe(123 as unknown as string, 25565, 'java'), 'INVALID_INPUT');
  });
  it('rejects hostnames resolving to private space', async () => {
    const p = createProber(fakeDns({ a: { 'evil.example.com': ['192.168.0.1'] } }));
    await assertRejected(p('evil.example.com', 25565, 'java'), 'TARGET_REJECTED');
    await assertRejected(p('evil.example.com', 25565, 'crossplay'), 'TARGET_REJECTED');
  });
  it('returns offline for ordinary DNS failure', async () => {
    const p = createProber(fakeDns({ a: { 'slow.example.com': Object.assign(new Error('t'), { code: 'ETIMEOUT' }) } }));
    for (const ed of ['java', 'bedrock', 'crossplay'] as const) {
      assert.deepEqual(await p('nx.example.com', ed === 'bedrock' ? 19132 : 25565, ed), {
        online: false, playersOnline: null, playersMax: null, latencyMs: null, version: null, motd: [], icon: null,
      });
    }
    assert.equal((await p('slow.example.com', 25565, 'java')).online, false);
  });
  it('bounds concurrency and queue length (BUSY)', async () => {
    const prev = process.env.MC_PROBE_MAX_CONCURRENCY;
    process.env.MC_PROBE_MAX_CONCURRENCY = '1';
    const releases: Array<() => void> = [];
    const hanging: DnsResolver = {
      resolve4: () => new Promise((_, rej) => releases.push(() => rej(Object.assign(new Error('x'), { code: 'ENOTFOUND' })))),
      resolveSrv: async () => [],
    };
    const p = createProber(hanging);
    try {
      const pending = Array.from({ length: 1 + 256 }, () => p('q.example.com', 19132, 'bedrock'));
      await assertRejected(p('q.example.com', 19132, 'bedrock'), 'BUSY');
      // drain: each release lets the next queued probe reach DNS
      while (releases.length || pending.length) {
        const r = releases.shift();
        if (r) r();
        await new Promise((res) => setImmediate(res));
        if (!releases.length) break;
      }
      const results = await Promise.all(pending);
      assert.ok(results.every((r) => r.online === false));
    } finally {
      if (prev === undefined) delete process.env.MC_PROBE_MAX_CONCURRENCY;
      else process.env.MC_PROBE_MAX_CONCURRENCY = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// Java SLP against a local fixture (connection opened by the test, as probe() does
// after validation; the exchange code path is the production one)
// ---------------------------------------------------------------------------

describe('Java SLP exchange (local fixture)', () => {
  const fixtures: Array<{ close: () => Promise<void> }> = [];
  after(async () => {
    for (const f of fixtures) await f.close();
  });
  const status = {
    version: { name: 'Paper 1.21.4', protocol: 769 },
    players: { max: 50, online: 7 },
    description: { text: '', extra: [{ text: 'Welcome ', color: 'gold' }, { text: '<b>', bold: true }] },
    favicon: dataUri(makePng()),
  };

  it('performs handshake, status and ping', async () => {
    const f = await javaFixture({ statusJson: JSON.stringify(status) });
    fixtures.push(f);
    const r = await javaStatusOverStream(f.connect(), { host: 'play.example.com', port: 25565 });
    assert.deepEqual(f.captured, { protocol: -1, host: 'play.example.com', port: 25565, nextState: 1 });
    assert.equal(r.status.playersOnline, 7);
    assert.equal(r.status.playersMax, 50);
    assert.equal(r.status.version, 'Paper 1.21.4');
    assert.deepEqual(r.status.motd, [{ text: 'Welcome ', color: '#ffaa00' }, { text: '<b>', bold: true }]);
    assert.equal(r.status.icon, status.favicon);
    assert.ok(r.latencyMs >= 10 && r.latencyMs < 1000, `latency ${r.latencyMs}`);
    assert.equal(renderMotd(r.status.motd), '<span style="color:#ffaa00">Welcome </span><span style="font-weight:bold">&lt;b&gt;</span>');
  });

  it('still succeeds when the server closes instead of answering ping, or answers wrongly', async () => {
    for (const pong of ['close', 'wrong'] as const) {
      const f = await javaFixture({ statusJson: JSON.stringify(status), pong });
      fixtures.push(f);
      const r = await javaStatusOverStream(f.connect(), { host: 'h.example.com', port: 25565 });
      assert.equal(r.status.playersOnline, 7);
      assert.ok(Number.isInteger(r.latencyMs));
    }
  });

  it('times out on a silent server', async () => {
    const f = await javaFixture({ silent: true });
    fixtures.push(f);
    await assert.rejects(javaStatusOverStream(f.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 150 }), ProtocolError);
  });

  it('rejects oversized frame lengths without buffering them', async () => {
    const f = await javaFixture({ rawStatus: encodeVarInt(5 * 1024 * 1024) });
    fixtures.push(f);
    await assert.rejects(javaStatusOverStream(f.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 2000 }), ProtocolError);
  });

  it('rejects malformed VarInts, wrong packet ids, bad string lengths and deep JSON', async () => {
    const deepJson = '{"description":' + '['.repeat(40) + ']'.repeat(40) + '}';
    const badStr = Buffer.concat([encodeVarInt(0x00), encodeVarInt(50), Buffer.from('{}')]);
    const raws = [
      Buffer.from('ffffffffff01', 'hex'),
      framePacket(0x05, encodeString('{}')),
      Buffer.concat([encodeVarInt(badStr.length), badStr]),
      framePacket(0x00, encodeString(deepJson)),
      framePacket(0x00, Buffer.concat([encodeVarInt(2), Buffer.from([0xc3, 0x28])])), // invalid UTF-8
      framePacket(0x00, encodeString('not json')),
    ];
    for (const raw of raws) {
      const f = await javaFixture({ rawStatus: raw });
      fixtures.push(f);
      await assert.rejects(javaStatusOverStream(f.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 2000 }), raw.toString('hex').slice(0, 20));
    }
  });

  it('accepts frames up to the cap (MOTD truncated) and rejects cap+1', async () => {
    const json = JSON.stringify({ description: 'x'.repeat(120 * 1024) });
    const ok = await javaFixture({ statusJson: json });
    fixtures.push(ok);
    const r = await javaStatusOverStream(ok.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 2000 });
    assert.equal(r.status.motd[0]!.text.length, 1024);
    const over = await javaFixture({ rawStatus: Buffer.concat([encodeVarInt(128 * 1024 + 1), Buffer.alloc(1000)]) });
    fixtures.push(over);
    await assert.rejects(javaStatusOverStream(over.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 2000 }), /bad frame length/);
  });

  it('fails on connection refused', async () => {
    const f = await javaFixture({});
    await f.close();
    await assert.rejects(javaStatusOverStream(f.connect(), { host: 'h.example.com', port: 25565, timeoutMs: 1000 }));
  });
});

// ---------------------------------------------------------------------------
// Bedrock against a local fixture
// ---------------------------------------------------------------------------

describe('Bedrock unconnected ping (local fixture)', () => {
  it('builds ping and parses pong', () => {
    const ping = buildUnconnectedPing(42n);
    assert.equal(ping.length, 33);
    assert.equal(ping[0], 0x01);
    assert.equal(ping.readBigInt64BE(1), 42n);
    assert.ok(ping.subarray(9, 25).equals(RAKNET_MAGIC));
    const parsed = parseUnconnectedPong(pongPacket(42n, MOTD_STR));
    assert.ok(parsed);
    assert.equal(parsed.time, 42n);
    assert.deepEqual(parsed.status, {
      edition: 'MCPE',
      version: '1.21.30',
      protocol: 712,
      playersOnline: 5,
      playersMax: 20,
      motd: [
        { text: 'Hello ', color: '#55ff55' },
        { text: 'Gold', color: '#ddd605' },
      ],
    });
  });
  it('rejects invalid pongs', () => {
    const good = pongPacket(1n, MOTD_STR);
    const wrongId = Buffer.from(good);
    wrongId[0] = 0x1d;
    const badLen = Buffer.from(good);
    badLen.writeUInt16BE(9999, 33);
    for (const b of [
      wrongId,
      badLen,
      pongPacket(1n, MOTD_STR, Buffer.alloc(16)),
      pongPacket(1n, 'HTTP/1.1 200 OK;a;b;c;d;e'),
      pongPacket(1n, 'MCPE;x'),
      Buffer.alloc(10),
      pongPacket(1n, 'MCPE;' + 'a'.repeat(3000) + ';1;1;1;1'),
    ]) {
      assert.equal(parseUnconnectedPong(b), null);
    }
    const huge = parseUnconnectedPong(pongPacket(1n, 'MCPE;m;1;v;99999999999;-1'));
    assert.equal(huge?.status.playersOnline, null);
    assert.equal(huge?.status.playersMax, null);
  });

  it('round-trips with a fixture server', async () => {
    const f = await bedrockFixture((ping) => (ping[0] === 0x01 ? pongPacket(ping.readBigInt64BE(1), MOTD_STR) : null));
    try {
      const r = await bedrockStatusOverSocket(await f.client(), { timeoutMs: 1000 });
      assert.equal(r.status.playersOnline, 5);
      assert.equal(r.status.version, '1.21.30');
      assert.ok(r.latencyMs >= 0 && r.latencyMs < 1000);
    } finally {
      await f.close();
    }
  });

  it('ignores pongs with wrong echo/magic, retries, then times out', async () => {
    const f = await bedrockFixture((ping) => pongPacket(ping.readBigInt64BE(1) ^ 1n, MOTD_STR));
    const g = await bedrockFixture((ping) => pongPacket(ping.readBigInt64BE(1), MOTD_STR, Buffer.alloc(16, 1)));
    try {
      await assert.rejects(bedrockStatusOverSocket(await f.client(), { timeoutMs: 400, attempts: 3 }), ProtocolError);
      assert.equal(f.pings, 3);
      await assert.rejects(bedrockStatusOverSocket(await g.client(), { timeoutMs: 300 }), ProtocolError);
    } finally {
      await f.close();
      await g.close();
    }
  });

  it('succeeds on a retry when the first ping is dropped', async () => {
    let n = 0;
    const f = await bedrockFixture((ping) => (++n === 1 ? null : pongPacket(ping.readBigInt64BE(1), MOTD_STR)));
    try {
      const r = await bedrockStatusOverSocket(await f.client(), { timeoutMs: 800, attempts: 3 });
      assert.equal(r.status.playersMax, 20);
      assert.equal(f.pings, 2);
    } finally {
      await f.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Fault-tolerance boundaries (in-memory streams, fake DNS, loopback UDP only)
// ---------------------------------------------------------------------------

/** In-memory Java server: `onWrite` sees each client write and may push replies onto the stream. */
function memoryStream(onWrite: (chunk: Buffer, stream: Duplex, n: number) => void): Duplex {
  let n = 0;
  const stream: Duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      onWrite(chunk, stream, n++);
      cb();
    },
  });
  return stream;
}

const STATUS_JSON = JSON.stringify({ players: { online: 4, max: 9 }, version: { name: 'v' } });
const statusFrame = () => framePacket(0x00, encodeString(STATUS_JSON));

describe('Java exchange fault tolerance (in-memory stream)', () => {
  it('reassembles byte-by-byte fragments, echoes ping and always destroys the stream', async () => {
    let echoed: Buffer | undefined;
    const s = memoryStream((chunk, stream, n) => {
      if (n === 0) for (const b of statusFrame()) stream.push(Buffer.from([b]));
      else {
        echoed = chunk;
        stream.push(chunk); // pong = same frame as ping
      }
    });
    const r = await javaStatusOverStream(s, { host: 'h.example.com', port: 25565 });
    assert.equal(r.status.playersOnline, 4);
    assert.equal(echoed?.length, 10); // len(1) + id(1) + 8-byte payload
    assert.ok(s.destroyed);
  });

  it('treats the ping as optional once status arrived (silence, error, stray packet, close)', async () => {
    const after: Array<(stream: Duplex) => void> = [
      () => {},
      (stream) => stream.destroy(new Error('reset')),
      (stream) => stream.push(framePacket(0x05, Buffer.alloc(3))),
      (stream) => stream.push(null),
    ];
    for (const act of after) {
      const s = memoryStream((_c, stream, n) => (n === 0 ? stream.push(statusFrame()) : act(stream)));
      const r = await javaStatusOverStream(s, { host: 'h.example.com', port: 25565, timeoutMs: 80 });
      assert.equal(r.status.playersMax, 9);
      assert.ok(Number.isInteger(r.latencyMs) && r.latencyMs >= 0);
      assert.ok(s.destroyed);
    }
  });

  it('rejects and destroys on errors before status', async () => {
    const cases: Array<[(stream: Duplex) => void, RegExp]> = [
      [(stream) => stream.destroy(new Error('reset')), /reset/],
      [(stream) => stream.push(encodeVarInt(0)), /bad frame length/],
      [(stream) => stream.push(encodeVarInt(-1)), /bad frame length/],
      [(stream) => stream.push(Buffer.from([0x01, 0x05])), /unexpected packet/],
      [() => {}, /timeout/],
    ];
    for (const [act, re] of cases) {
      const s = memoryStream((_c, stream, n) => n === 0 && act(stream));
      await assert.rejects(javaStatusOverStream(s, { host: 'h.example.com', port: 25565, timeoutMs: 60 }), re);
      assert.ok(s.destroyed);
    }
  });

  it('caps total bytes read per probe at exactly LIMITS.maxTotalBytes', async () => {
    const frame = statusFrame();
    for (const [extra, ok] of [[0, true], [1, false]] as const) {
      const chunk = Buffer.concat([frame, Buffer.alloc(LIMITS.maxTotalBytes - frame.length + extra)]);
      const s = memoryStream((_c, stream, n) => n === 0 && stream.push(chunk));
      const p = javaStatusOverStream(s, { host: 'h.example.com', port: 25565, timeoutMs: 500 });
      if (ok) assert.equal((await p).status.playersOnline, 4); // trailing junk after status is tolerated
      else await assert.rejects(p, /response too large/);
    }
  });

  it('rejects an over-long handshake host without leaving the stream open', async () => {
    const s = memoryStream(() => assert.fail('nothing must be written'));
    await assert.rejects(javaStatusOverStream(s, { host: 'a'.repeat(256), port: 25565 }), /bad host/);
    assert.ok(s.destroyed);
  });
});

describe('Bedrock exchange fault tolerance (loopback UDP)', () => {
  it('clamps attempts to 1..5 and closes the socket on timeout', async (t) => {
    for (const [attempts, pings] of [[0, 1], [99, 5]] as const) {
      const sock = dgram.createSocket('udp4');
      // Count sends, not packets delivered before the timer fires. No peer or DNS is needed.
      const send = t.mock.method(sock, 'send', () => {});
      const close = t.mock.method(sock, 'close');
      await assert.rejects(bedrockStatusOverSocket(sock, { timeoutMs: 60, attempts }), /timeout/);
      assert.equal(send.mock.callCount(), pings);
      assert.equal(close.mock.callCount(), 1);
    }
  });

  it('skips garbage datagrams and accepts the first matching pong', async () => {
    const f = await bedrockFixture((ping) => Buffer.concat([Buffer.from([0x1c]), ping]));
    const g = await bedrockFixture((ping) => pongPacket(ping.readBigInt64BE(1), MOTD_STR));
    try {
      await assert.rejects(bedrockStatusOverSocket(await f.client(), { timeoutMs: 150, attempts: 1 }), ProtocolError);
      const r = await bedrockStatusOverSocket(await g.client(), { timeoutMs: 500, attempts: 1 });
      assert.equal(r.status.edition, 'MCPE');
    } finally {
      await f.close();
      await g.close();
    }
  });
});

describe('probe() fault tolerance (fake DNS, no network contact)', () => {
  const OFFLINE = { online: false, playersOnline: null, playersMax: null, latencyMs: null, version: null, motd: [], icon: null };

  it('maps empty / failed A lookups to offline and malformed answers to rejection', async () => {
    const dns = fakeDns({ a: { 'empty.example.com': [], 'odd.example.com': [42 as unknown as string] } });
    const p = createProber(dns);
    assert.deepEqual(await p('empty.example.com', 19132, 'bedrock'), OFFLINE);
    await assertRejected(p('odd.example.com', 19132, 'bedrock'), 'TARGET_REJECTED');
  });

  it('SRV: picks lowest priority then highest weight; failed lookup falls back to A; "." is offline', async () => {
    const dns = fakeDns({
      srv: {
        '_minecraft._tcp.a.example.com': [
          { name: 'slow.example.net', port: 30001, priority: 5, weight: 100 },
          { name: 'light.example.net', port: 30002, priority: 1, weight: 1 },
          { name: 'heavy.example.net', port: 30003, priority: 1, weight: 9 },
        ],
        '_minecraft._tcp.b.example.com': new Error('SERVFAIL'),
        '_minecraft._tcp.c.example.com': [{ name: '.', port: 30004, priority: 0, weight: 0 }],
      },
      a: { 'heavy.example.net': ['8.8.8.8'], 'b.example.com': ['9.9.9.9'] },
    });
    assert.deepEqual(await resolveTarget('a.example.com', 25565, 'java', dns), { ip: '8.8.8.8', port: 30003, handshakeHost: 'a.example.com' });
    assert.equal((await resolveTarget('b.example.com', 25565, 'java', dns)).ip, '9.9.9.9');
    await assert.rejects(resolveTarget('c.example.com', 25565, 'java', dns), ProtocolError);
    assert.ok(!dns.calls.includes('A c.example.com'), 'null SRV target must not fall back to A');
    assert.deepEqual(await createProber(dns)('c.example.com', 25565, 'java'), OFFLINE);
  });

  it('releases the concurrency slot after in-slot rejections and offline results', async () => {
    const prev = process.env.MC_PROBE_MAX_CONCURRENCY;
    process.env.MC_PROBE_MAX_CONCURRENCY = '1';
    try {
      const p = createProber(fakeDns({
        srv: { '_minecraft._tcp.srv.example.com': [{ name: 'n.example.net', port: 6379, priority: 0, weight: 0 }] },
        a: { 'mixed.example.com': ['8.8.8.8', '10.0.0.1'] },
      }));
      for (let i = 0; i < 3; i++) {
        await assertRejected(p('srv.example.com', 25565, 'java'), 'TARGET_REJECTED');
        await assertRejected(p('mixed.example.com', 19132, 'crossplay'), 'TARGET_REJECTED');
        assert.deepEqual(await p('nx.example.com', 25565, 'crossplay'), OFFLINE);
      }
    } finally {
      if (prev === undefined) delete process.env.MC_PROBE_MAX_CONCURRENCY;
      else process.env.MC_PROBE_MAX_CONCURRENCY = prev;
    }
  });

  it('rejects invalid input before acquiring a slot or touching DNS', async () => {
    const dns = fakeDns({});
    const p = createProber(dns);
    for (const port of [0, 65536, '25565' as unknown as number]) await assertRejected(p('a.example.com', port, 'java'), 'INVALID_INPUT');
    await assertRejected(p('localhost', 25565, 'crossplay'), 'TARGET_REJECTED');
    assert.deepEqual(dns.calls, []);
  });
});
