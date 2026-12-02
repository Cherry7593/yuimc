/** Bedrock Edition RakNet Unconnected Ping/Pong over an already-connected, caller-validated UDP socket. */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import type dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';
import type { Run as MotdRun } from '../model.ts';
import { LIMITS, ProtocolError, playerCount } from './common.ts';
import { parseLegacyMotd, plainText } from './motd.ts';

export const RAKNET_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
const CLIENT_GUID = randomBytes(8);

export function buildUnconnectedPing(time: bigint): Buffer {
  const b = Buffer.alloc(1 + 8 + 16 + 8);
  b[0] = 0x01;
  b.writeBigInt64BE(time, 1);
  RAKNET_MAGIC.copy(b, 9);
  CLIENT_GUID.copy(b, 25);
  return b;
}

export interface BedrockStatus {
  edition: 'MCPE' | 'MCEE';
  version: string | null;
  protocol: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  motd: MotdRun[];
}

const pongInt = (s: string | undefined) => (s !== undefined && /^\d{1,9}$/.test(s) ? Number(s) : null);

/** Parses an Unconnected Pong. Returns null if it is not a valid pong. */
export function parseUnconnectedPong(msg: Buffer): { time: bigint; status: BedrockStatus } | null {
  if (msg.length < 35 || msg.length > LIMITS.maxBedrockDatagram || msg[0] !== 0x1c) return null;
  const time = msg.readBigInt64BE(1);
  if (!msg.subarray(17, 33).equals(RAKNET_MAGIC)) return null;
  const strLen = msg.readUInt16BE(33);
  if (35 + strLen !== msg.length) return null;
  const parts = msg.subarray(35).toString('utf8').split(';');
  const edition = parts[0];
  if (parts.length < 6 || (edition !== 'MCPE' && edition !== 'MCEE')) return null;
  const version = plainText(parts[3] ?? '');
  return {
    time,
    status: {
      edition,
      version: version || null,
      protocol: pongInt(parts[2]),
      playersOnline: playerCount(pongInt(parts[4])),
      playersMax: playerCount(pongInt(parts[5])),
      motd: parseLegacyMotd(parts[1] ?? '', 'bedrock'),
    },
  };
}

/** Closes a UDP socket, ignoring "already closed". */
export function closeQuietly(socket: dgram.Socket): void {
  try {
    socket.close();
  } catch {
    /* already closed */
  }
}

export interface BedrockExchangeOptions {
  timeoutMs?: number;
  attempts?: number;
}

/**
 * Sends Unconnected Pings on an already *connected* UDP socket (so the kernel only
 * delivers datagrams from that peer) and waits for a matching pong. Retries
 * `attempts` times spread over the timeout. Takes ownership of `socket` (always closed).
 */
export function bedrockStatusOverSocket(
  socket: dgram.Socket,
  opts: BedrockExchangeOptions = {},
): Promise<{ status: BedrockStatus; latencyMs: number }> {
  const timeoutMs = opts.timeoutMs ?? LIMITS.bedrockTimeoutMs;
  const attempts = Math.max(1, Math.min(5, opts.attempts ?? LIMITS.bedrockAttempts));
  return new Promise((resolve, reject) => {
    const sent = new Map<bigint, number>();
    let settled = false;
    let sentCount = 0;
    const timers: NodeJS.Timeout[] = [];

    const finish = (err: Error | null, value?: { status: BedrockStatus; latencyMs: number }) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      socket.removeAllListeners('message');
      socket.on('error', () => {});
      closeQuietly(socket);
      if (err) reject(err);
      else resolve(value!);
    };

    const sendPing = () => {
      if (settled) return;
      const time = randomBytes(8).readBigInt64BE(0) & 0x7fffffffffffffffn;
      sent.set(time, performance.now());
      sentCount++;
      socket.send(buildUnconnectedPing(time), (err) => {
        if (err && sentCount >= attempts) finish(new ProtocolError('send failed'));
      });
    };

    socket.on('message', (msg: Buffer) => {
      const pong = parseUnconnectedPong(msg);
      if (!pong) return;
      const at = sent.get(pong.time);
      if (at === undefined) return; // not an answer to our ping
      finish(null, { status: pong.status, latencyMs: Math.max(0, Math.round(performance.now() - at)) });
    });
    socket.on('error', (err) => finish(err));

    const spacing = Math.floor(timeoutMs / (attempts + 1));
    sendPing();
    for (let i = 1; i < attempts; i++) timers.push(setTimeout(sendPing, spacing * i));
    timers.push(setTimeout(() => finish(new ProtocolError('timeout')), timeoutMs));
  });
}
