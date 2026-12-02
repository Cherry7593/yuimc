/**
 * Java Edition Server List Ping: VarInt/packet codec, bounded status-JSON parsing and the
 * Handshake -> Status -> Ping exchange over an already-opened, caller-validated stream.
 */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import type { Run as MotdRun } from '../model.ts';
import { LIMITS, ProtocolError, isRecord, playerCount } from './common.ts';
import { sanitizeFavicon } from './favicon.ts';
import { parseChatComponent, plainText } from './motd.ts';

// ---------------------------------------------------------------------------
// VarInt / packet codec
// ---------------------------------------------------------------------------

export function encodeVarInt(value: number): Buffer {
  if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw new RangeError('VarInt out of range');
  }
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

/**
 * Decodes a VarInt at `offset`. Returns null if more bytes are needed.
 * Throws ProtocolError if the VarInt exceeds 5 bytes.
 */
export function decodeVarInt(buf: Uint8Array, offset = 0): { value: number; size: number } | null {
  let result = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buf.length) return null;
    const b = buf[offset + i]!;
    if (i === 4 && (b & 0xf0) !== 0) throw new ProtocolError('VarInt too big');
    result |= (b & 0x7f) << (7 * i);
    if ((b & 0x80) === 0) return { value: result | 0, size: i + 1 };
  }
  throw new ProtocolError('VarInt too big');
}

export function encodeString(s: string): Buffer {
  const bytes = Buffer.from(s, 'utf8');
  return Buffer.concat([encodeVarInt(bytes.length), bytes]);
}

/** Wraps a packet body (id + payload) with its VarInt length prefix. */
export function framePacket(packetId: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([encodeVarInt(packetId), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

export function buildHandshake(host: string, port: number, protocolVersion = -1): Buffer {
  if (host.length === 0 || host.length > LIMITS.maxHandshakeHost) throw new ProtocolError('bad host');
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  return framePacket(
    0x00,
    Buffer.concat([encodeVarInt(protocolVersion), encodeString(host), portBuf, encodeVarInt(1)]),
  );
}

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Reads a protocol String that must exactly fill `frame` after `offset`. */
function readStringExact(frame: Buffer, offset: number): string {
  const len = decodeVarInt(frame, offset);
  if (!len) throw new ProtocolError('truncated string');
  const start = offset + len.size;
  if (len.value < 0 || start + len.value !== frame.length) throw new ProtocolError('bad string length');
  try {
    return fatalUtf8.decode(frame.subarray(start));
  } catch {
    throw new ProtocolError('invalid utf8');
  }
}

// ---------------------------------------------------------------------------
// Status JSON
// ---------------------------------------------------------------------------

/** Returns the maximum nesting depth of a JSON text (string-aware). */
export function jsonDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 0x5c) esc = true;
      else if (c === 0x22) inStr = false;
      continue;
    }
    if (c === 0x22) inStr = true;
    else if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth > max) max = depth;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return max;
}

export function safeJsonParse(text: string, maxDepth = LIMITS.maxJsonDepth): unknown {
  if (jsonDepth(text) > maxDepth) throw new ProtocolError('JSON too deep');
  try {
    return JSON.parse(text);
  } catch {
    throw new ProtocolError('invalid JSON');
  }
}

export interface JavaStatus {
  version: string | null;
  protocol: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  motd: MotdRun[];
  icon: string | null;
}

export function parseJavaStatus(json: string): JavaStatus {
  const data = safeJsonParse(json);
  if (!isRecord(data)) throw new ProtocolError('status is not an object');
  const version = isRecord(data.version) ? data.version : {};
  const players = isRecord(data.players) ? data.players : {};
  const versionName = typeof version.name === 'string' ? plainText(version.name) : '';
  return {
    version: versionName || null,
    protocol: typeof version.protocol === 'number' && Number.isInteger(version.protocol) ? version.protocol : null,
    playersOnline: playerCount(players.online),
    playersMax: playerCount(players.max),
    motd: data.description === undefined ? [] : parseChatComponent(data.description),
    icon: sanitizeFavicon(data.favicon),
  };
}

// ---------------------------------------------------------------------------
// SLP exchange over an already-opened stream
// ---------------------------------------------------------------------------

export interface JavaExchangeOptions {
  /** Hostname sent in the handshake (already validated by the caller). */
  host: string;
  /** Port sent in the handshake. */
  port: number;
  timeoutMs?: number;
}

/**
 * Runs Handshake -> Status Request -> Status Response -> Ping -> Pong on `stream`.
 * Takes ownership of `stream` (always destroyed). Opening the connection (and thus
 * target validation) is the caller's responsibility; probe() only ever passes sockets
 * connected to a validated, pinned public IPv4.
 * Rejects with ProtocolError (or a stream error) on any failure.
 */
export function javaStatusOverStream(
  stream: Duplex,
  opts: JavaExchangeOptions,
): Promise<{ status: JavaStatus; latencyMs: number }> {
  const timeoutMs = opts.timeoutMs ?? LIMITS.javaTimeoutMs;
  return new Promise((resolve, reject) => {
    let buf: Buffer = Buffer.alloc(0);
    let total = 0;
    let settled = false;
    let status: JavaStatus | null = null;
    let statusRtt = 0;
    let pingPayload: Buffer | null = null;
    let pingStart = 0;
    const started = performance.now();

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
      stream.on('error', () => {}); // swallow late errors
      stream.destroy();
    };
    const succeed = (latency: number) => {
      if (settled || !status) return;
      settled = true;
      cleanup();
      resolve({ status, latencyMs: Math.max(0, Math.round(latency)) });
    };
    const fail = (err: Error) => {
      if (settled) return;
      if (status) return succeed(statusRtt); // status already obtained: ping is optional
      settled = true;
      cleanup();
      reject(err);
    };

    const handleFrame = (frame: Buffer) => {
      const id = decodeVarInt(frame, 0);
      if (!id) throw new ProtocolError('empty frame');
      if (!status) {
        if (id.value !== 0x00) throw new ProtocolError('unexpected packet');
        const json = readStringExact(frame, id.size);
        status = parseJavaStatus(json);
        statusRtt = performance.now() - started;
        pingPayload = randomBytes(8);
        pingStart = performance.now();
        stream.write(framePacket(0x01, pingPayload));
        return;
      }
      if (id.value === 0x01 && pingPayload && frame.length - id.size === 8) {
        const echoed = frame.subarray(id.size);
        succeed(echoed.equals(pingPayload) ? performance.now() - pingStart : statusRtt);
        return;
      }
      throw new ProtocolError('unexpected packet');
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > LIMITS.maxTotalBytes) return fail(new ProtocolError('response too large'));
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        while (!settled && buf.length) {
          const len = decodeVarInt(buf, 0);
          if (!len) return;
          if (len.value <= 0 || len.value > LIMITS.maxFrameBytes) throw new ProtocolError('bad frame length');
          if (buf.length < len.size + len.value) return;
          const frame = buf.subarray(len.size, len.size + len.value);
          buf = buf.subarray(len.size + len.value);
          handleFrame(frame);
        }
      } catch (err) {
        fail(err instanceof Error ? err : new ProtocolError('protocol error'));
      }
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new ProtocolError('connection closed'));
    const timer = setTimeout(() => fail(new ProtocolError('timeout')), timeoutMs);

    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('close', onClose);
    try {
      stream.write(Buffer.concat([buildHandshake(opts.host, opts.port), framePacket(0x00)]));
    } catch (err) {
      fail(err instanceof Error ? err : new ProtocolError('write failed'));
    }
  });
}
