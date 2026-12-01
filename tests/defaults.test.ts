import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../src/lib/db.ts';
import { DEFAULT_PORTS, PROBE_INTERVAL_MS } from '../src/lib/model.ts';
import { DEFAULT_BEDROCK_PORT, DEFAULT_JAVA_PORT } from '../src/lib/protocol.ts';
import { validateProbeInput } from '../src/lib/validation.ts';
import { joinAddress } from '../src/components/format.ts';
import { STEP } from '../src/components/chart.ts';

test('省略端口时，协议、校验和复制地址使用同一个端口', () => {
  const address = 'play.example.com';
  assert.equal(DEFAULT_JAVA_PORT, 25565);
  assert.equal(DEFAULT_BEDROCK_PORT, 19132);
  assert.deepEqual(DEFAULT_PORTS, { java: DEFAULT_JAVA_PORT, crossplay: DEFAULT_JAVA_PORT, bedrock: DEFAULT_BEDROCK_PORT });
  for (const [edition, port] of Object.entries(DEFAULT_PORTS)) {
    assert.deepEqual(validateProbeInput({ address, edition }), { ok: true, value: { address, edition, port, challenge: false } });
    assert.equal(joinAddress(address, port, edition), address);
    assert.equal(joinAddress(address, port + 1, edition), `${address}:${port + 1}`);
  }
});

test('SQLite 省略端和端口时保存 Java 默认入口', () => {
  process.env.DB_PATH = ':memory:';
  const d = db();
  try {
    const row = d.prepare("INSERT INTO servers(slug,name,address) VALUES ('one','甲','play.example.com') RETURNING edition,port").get();
    assert.deepEqual({ ...row }, { edition: 'java', port: DEFAULT_PORTS.java });
  } finally { d.close(); }
});

test('图表按五分钟一次的探测周期判断采样间隔', () => {
  assert.equal(PROBE_INTERVAL_MS, 300_000);
  assert.equal(STEP, PROBE_INTERVAL_MS);
});
