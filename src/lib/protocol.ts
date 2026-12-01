/**
 * Minecraft server status probing (Java Edition SLP + Bedrock RakNet unconnected ping)
 * with SSRF hardening. Pure Node, no dependencies.
 *
 * Public API
 * ----------
 *   probe(address, port, edition): Promise<ProbeResult>
 *     - Ordinary network failures (DNS NXDOMAIN, timeout, refused, garbage reply, ...)
 *       resolve to an OFFLINE result. They never throw.
 *     - Dangerous / disallowed targets throw `ProbeRejectedError` with a generic message
 *       (never includes the address, resolved IP or port).
 *   renderMotd(runs): string  – HTML-escaped rendering of MOTD runs.
 *
 * Security policy (all enforced inside probe(); there is no option to disable it):
 *   - Only public unicast IPv4 targets. IPv6 literals and IPv6-only hosts are rejected.
 *     Loopback, RFC1918, CGNAT, link-local, documentation, benchmarking, multicast,
 *     reserved and broadcast ranges are rejected (see BLOCKED_IPV4_RANGES).
 *   - Hostnames are validated (IDNA -> ASCII, label syntax, >= 2 labels) and local-only
 *     suffixes (localhost, .local, .internal, .lan, .home.arpa, .arpa, ...) are rejected.
 *   - DNS: A records are resolved with a dedicated c-ares Resolver (no /etc/hosts, no
 *     search domains). If ANY returned address is non-public the target is rejected.
 *     The connection is then pinned to the validated IP literal (no second lookup, so
 *     no DNS-rebinding TOCTOU window).
 *   - Java SRV (`_minecraft._tcp.<host>`) is only consulted when the port is the
 *     default 25565; the SRV target and SRV port go through exactly the same checks.
 *   - Ports: only the standard ports are allowed by default:
 *       Java 25565/tcp, Bedrock 19132/udp.
 *     Operators may add trusted ports via env `MC_PROBE_EXTRA_PORTS`
 *     (comma separated, ranges allowed, e.g. "25566,25570-25580"). Ports < 1024 are
 *     always ignored. The list applies to both editions.
 *   - Fixed protocols only: Java SLP handshake(next state=status) + status request +
 *     ping; Bedrock unconnected ping. Nothing caller-controlled is sent besides the
 *     validated hostname/port inside the Java handshake.
 *   - Limits: DNS/connect/overall timeouts, max frame size, max total bytes read,
 *     VarInt length, JSON nesting depth, chat-component node count/depth, MOTD length,
 *     PNG size/dimensions, global probe concurrency (env `MC_PROBE_MAX_CONCURRENCY`,
 *     default 16) with bounded queue (excess throws ProbeRejectedError code BUSY).
 *
 * Edition 'crossplay': probes Java on `port` and Bedrock on the default 19132 in
 * parallel (Geyser-style); returns the Java result if online, otherwise Bedrock's.
 */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { promises as dnsPromises } from 'node:dns';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import { domainToASCII } from 'node:url';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Edition = 'java' | 'bedrock' | 'crossplay';

export interface MotdRun {
  text: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
}

export interface ProbeResult {
  online: boolean;
  playersOnline: number | null;
  playersMax: number | null;
  latencyMs: number | null;
  version: string | null;
  motd: MotdRun[];
  icon: string | null;
}

export type ProbeRejectCode = 'TARGET_REJECTED' | 'INVALID_INPUT' | 'BUSY';

/** Thrown for refused targets. Message is intentionally generic (no address details). */
export class ProbeRejectedError extends Error {
  readonly code: ProbeRejectCode;
  constructor(code: ProbeRejectCode) {
    super(
      code === 'BUSY'
        ? 'Probe capacity exceeded'
        : code === 'INVALID_INPUT'
          ? 'Invalid probe request'
          : 'Probe target not allowed',
    );
    this.name = 'ProbeRejectedError';
    this.code = code;
  }
}

/** Internal: ordinary failure, mapped to an offline result. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

// ---------------------------------------------------------------------------
// Constants / limits
// ---------------------------------------------------------------------------

export const DEFAULT_JAVA_PORT = 25565;
export const DEFAULT_BEDROCK_PORT = 19132;

export const LIMITS = Object.freeze({
  dnsTimeoutMs: 2500,
  javaTimeoutMs: 5000,
  bedrockTimeoutMs: 3000,
  bedrockAttempts: 3,
  /** Max single SLP frame (packet length VarInt value). */
  maxFrameBytes: 128 * 1024,
  /** Max total bytes accepted from a Java server per probe. */
  maxTotalBytes: 128 * 1024 + 64,
  maxHandshakeHost: 255,
  maxJsonDepth: 32,
  maxComponentDepth: 16,
  maxComponentNodes: 512,
  maxMotdChars: 1024,
  maxMotdRuns: 256,
  maxVersionChars: 128,
  maxPlayers: 10_000_000,
  maxIconBytes: 64 * 1024,
  iconDimension: 64,
  maxBedrockDatagram: 2048,
  maxQueue: 256,
});

// ---------------------------------------------------------------------------
// VarInt / packet codec (Java Edition)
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
// JSON helpers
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Text sanitising / colours / MOTD
// ---------------------------------------------------------------------------

// C0/C1 controls (except \n), DEL, bidi overrides/isolates, zero-width & BOM.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function sanitizeText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(UNSAFE_CHARS, '');
}

export const NAMED_COLORS: Readonly<Record<string, string>> = Object.freeze({
  black: '#000000',
  dark_blue: '#0000aa',
  dark_green: '#00aa00',
  dark_aqua: '#00aaaa',
  dark_red: '#aa0000',
  dark_purple: '#aa00aa',
  gold: '#ffaa00',
  gray: '#aaaaaa',
  dark_gray: '#555555',
  blue: '#5555ff',
  green: '#55ff55',
  aqua: '#55ffff',
  red: '#ff5555',
  light_purple: '#ff55ff',
  yellow: '#ffff55',
  white: '#ffffff',
});

const LEGACY_COLORS: Readonly<Record<string, string>> = Object.freeze({
  '0': '#000000',
  '1': '#0000aa',
  '2': '#00aa00',
  '3': '#00aaaa',
  '4': '#aa0000',
  '5': '#aa00aa',
  '6': '#ffaa00',
  '7': '#aaaaaa',
  '8': '#555555',
  '9': '#5555ff',
  a: '#55ff55',
  b: '#55ffff',
  c: '#ff5555',
  d: '#ff55ff',
  e: '#ffff55',
  f: '#ffffff',
});

/** Bedrock-only colour codes (note: §m/§n are colours on Bedrock, not formatting). */
const BEDROCK_EXTRA_COLORS: Readonly<Record<string, string>> = Object.freeze({
  g: '#ddd605',
  h: '#e3d4d1',
  i: '#cecaca',
  j: '#443a3b',
  m: '#971607',
  n: '#b4684d',
  p: '#deb12d',
  q: '#47a036',
  s: '#2cbaa8',
  t: '#21497b',
  u: '#9a5cc6',
  v: '#eb7114',
});

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export function parseColor(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const lower = input.toLowerCase();
  if (HEX_COLOR.test(lower)) return lower;
  return NAMED_COLORS[lower];
}

interface Style {
  color?: string;
  bold: boolean;
  italic: boolean;
}

const EMPTY_STYLE: Style = Object.freeze({ bold: false, italic: false }) as Style;

class RunBuilder {
  runs: MotdRun[] = [];
  chars = 0;

  get full(): boolean {
    return this.chars >= LIMITS.maxMotdChars;
  }

  push(text: string, style: Style): void {
    if (!text || this.full) return;
    let clean = sanitizeText(text);
    if (!clean) return;
    const room = LIMITS.maxMotdChars - this.chars;
    if (clean.length > room) clean = clean.slice(0, room);
    this.chars += clean.length;
    const last = this.runs[this.runs.length - 1];
    if (
      last &&
      last.color === style.color &&
      !!last.bold === style.bold &&
      !!last.italic === style.italic
    ) {
      last.text += clean;
      return;
    }
    if (this.runs.length >= LIMITS.maxMotdRuns) {
      // Too many style changes: append unstyled to the last run.
      if (last) last.text += clean;
      return;
    }
    const run: MotdRun = { text: clean };
    if (style.color) run.color = style.color;
    if (style.bold) run.bold = true;
    if (style.italic) run.italic = true;
    this.runs.push(run);
  }
}

type Dialect = 'java' | 'bedrock';

/** Applies legacy `§` formatting codes inside `text`, starting from `base` style. */
function appendLegacy(builder: RunBuilder, text: string, base: Style, dialect: Dialect): void {
  let style: Style = { ...base };
  let segment = '';
  const flush = () => {
    if (segment) builder.push(segment, style);
    segment = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\u00a7') {
      segment += ch;
      continue;
    }
    if (i + 1 >= text.length) break; // dangling §
    const code = text.charAt(i + 1).toLowerCase();
    i++;
    // BungeeCord hex: §x§R§R§G§G§B§B
    if (dialect === 'java' && code === 'x') {
      const m = /^(?:\u00a7[0-9a-fA-F]){6}/.exec(text.slice(i + 1, i + 13));
      if (m) {
        flush();
        const hex = m[0].replace(/\u00a7/g, '').toLowerCase();
        style = { color: `#${hex}`, bold: false, italic: false };
        i += 12;
      }
      continue;
    }
    const color =
      (dialect === 'bedrock' ? BEDROCK_EXTRA_COLORS[code] : undefined) ?? LEGACY_COLORS[code];
    if (color) {
      flush();
      style = { color, bold: false, italic: false };
    } else if (code === 'l') {
      flush();
      style = { ...style, bold: true };
    } else if (code === 'o') {
      flush();
      style = { ...style, italic: true };
    } else if (code === 'r') {
      flush();
      style = { ...base };
    }
    // §k §m §n (java) and unknown codes: consumed, no visible style in our model.
  }
  flush();
}

export function parseLegacyMotd(text: string, dialect: Dialect = 'java'): MotdRun[] {
  const b = new RunBuilder();
  appendLegacy(b, text, EMPTY_STYLE, dialect);
  return b.runs;
}

/** Parses a Java chat component (string / object / array) into flat MOTD runs. */
export function parseChatComponent(component: unknown): MotdRun[] {
  const b = new RunBuilder();
  let nodes = 0;

  const walk = (node: unknown, parent: Style, depth: number): void => {
    if (b.full || depth > LIMITS.maxComponentDepth || ++nodes > LIMITS.maxComponentNodes) return;
    if (typeof node === 'string') {
      appendLegacy(b, node, parent, 'java');
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      appendLegacy(b, String(node), parent, 'java');
      return;
    }
    if (Array.isArray(node)) {
      if (node.length === 0) return;
      // First element is the parent; the rest inherit its style.
      const head = node[0];
      walk(head, parent, depth + 1);
      const headStyle = isRecord(head) ? styleOf(head, parent) : parent;
      for (let i = 1; i < node.length; i++) walk(node[i], headStyle, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    const style = styleOf(node, parent);
    let text: unknown = node.text;
    if (text === undefined && typeof node.translate === 'string') {
      text = typeof node.fallback === 'string' ? node.fallback : node.translate;
    }
    if (typeof text === 'string' || typeof text === 'number' || typeof text === 'boolean') {
      appendLegacy(b, String(text), style, 'java');
    }
    if (Array.isArray(node.extra)) {
      for (const child of node.extra) walk(child, style, depth + 1);
    }
  };

  walk(component, EMPTY_STYLE, 0);
  return b.runs;
}

function styleOf(node: Record<string, unknown>, parent: Style): Style {
  const color = node.color === 'reset' ? undefined : (parseColor(node.color) ?? parent.color);
  return {
    color,
    bold: typeof node.bold === 'boolean' ? node.bold : parent.bold,
    italic: typeof node.italic === 'boolean' ? node.italic : parent.italic,
  };
}

/** Strips legacy formatting codes and unsafe characters; trims and caps length. */
export function plainText(s: string, max = LIMITS.maxVersionChars): string {
  return sanitizeText(s.replace(/\u00a7./gs, '').replace(/\u00a7$/, ''))
    .replace(/\n/g, ' ')
    .trim()
    .slice(0, max);
}

const HTML_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
});

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c] ?? '');
}

/**
 * Renders MOTD runs to an HTML fragment. Safe for untrusted input (e.g. runs loaded from
 * a database): text is escaped, colours must be `#rrggbb`, only boolean styles applied.
 * Newlines become `<br>`.
 */
export function renderMotd(runs: readonly MotdRun[] | null | undefined): string {
  if (!Array.isArray(runs)) return '';
  let html = '';
  for (const run of runs.slice(0, LIMITS.maxMotdRuns)) {
    if (!isRecord(run) || typeof run.text !== 'string' || run.text === '') continue;
    const body = escapeHtml(sanitizeText(run.text)).replace(/\n/g, '<br>');
    const css: string[] = [];
    if (typeof run.color === 'string' && HEX_COLOR.test(run.color)) css.push(`color:${run.color.toLowerCase()}`);
    if (run.bold === true) css.push('font-weight:bold');
    if (run.italic === true) css.push('font-style:italic');
    html += css.length ? `<span style="${css.join(';')}">${body}</span>` : body;
  }
  return html;
}

// ---------------------------------------------------------------------------
// PNG favicon validation
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VALID_PNG_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/** Validates a PNG buffer structurally (signature, IHDR, chunk CRCs, IDAT, IEND). */
export function isValidPng(png: Buffer): boolean {
  if (png.length < 8 + 25 + 12 || png.length > LIMITS.maxIconBytes) return false;
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let off = 8;
  let first = true;
  let sawIdat = false;
  let chunks = 0;
  while (off + 12 <= png.length) {
    if (++chunks > 256) return false;
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8);
    const typeStr = type.toString('latin1');
    if (!/^[A-Za-z]{4}$/.test(typeStr)) return false;
    const end = off + 12 + len;
    if (len > 0x7fffffff || end > png.length) return false;
    const data = png.subarray(off + 8, off + 8 + len);
    const crc = png.readUInt32BE(off + 8 + len);
    if (zlib.crc32(data, zlib.crc32(type)) !== crc) return false;
    if (first) {
      if (typeStr !== 'IHDR' || len !== 13) return false;
      const w = data.readUInt32BE(0);
      const h = data.readUInt32BE(4);
      const depth = data[8]!;
      const colorType = data[9]!;
      if (w !== LIMITS.iconDimension || h !== LIMITS.iconDimension) return false;
      if (!VALID_PNG_DEPTHS[colorType]?.includes(depth)) return false;
      if (data[10] !== 0 || data[11] !== 0 || data[12]! > 1) return false;
      first = false;
    } else if (typeStr === 'IHDR') {
      return false;
    }
    if (typeStr === 'IDAT') sawIdat = true;
    if (typeStr === 'IEND') return sawIdat && len === 0 && end === png.length;
    off = end;
  }
  return false;
}

/**
 * Accepts `data:image/png;base64,...` (whitespace in base64 tolerated), verifies it is a
 * real PNG and returns a canonical data URI, or null.
 */
export function sanitizeFavicon(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const prefix = 'data:image/png;base64,';
  if (!input.startsWith(prefix)) return null;
  const b64 = input.slice(prefix.length).replace(/[\r\n\t ]/g, '');
  if (b64.length === 0 || b64.length > Math.ceil(LIMITS.maxIconBytes / 3) * 4) return null;
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const png = Buffer.from(b64, 'base64');
  if (!isValidPng(png)) return null;
  return prefix + png.toString('base64');
}

// ---------------------------------------------------------------------------
// Java status JSON
// ---------------------------------------------------------------------------

export interface JavaStatus {
  version: string | null;
  protocol: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  motd: MotdRun[];
  icon: string | null;
}

function playerCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= LIMITS.maxPlayers ? v : null;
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
// Java SLP exchange over an already-opened stream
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

// ---------------------------------------------------------------------------
// Bedrock (RakNet unconnected ping / pong)
// ---------------------------------------------------------------------------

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

/** Parses an Unconnected Pong. Returns null if it is not a valid pong. */
export function parseUnconnectedPong(msg: Buffer): { time: bigint; status: BedrockStatus } | null {
  if (msg.length < 35 || msg.length > LIMITS.maxBedrockDatagram || msg[0] !== 0x1c) return null;
  const time = msg.readBigInt64BE(1);
  if (!msg.subarray(17, 33).equals(RAKNET_MAGIC)) return null;
  const strLen = msg.readUInt16BE(33);
  if (35 + strLen !== msg.length) return null;
  const str = msg.subarray(35).toString('utf8');
  const parts = str.split(';');
  const edition = parts[0];
  if (parts.length < 6 || (edition !== 'MCPE' && edition !== 'MCEE')) return null;
  const int = (s: string | undefined) => (s !== undefined && /^\d{1,9}$/.test(s) ? Number(s) : null);
  const count = (s: string | undefined) => {
    const n = int(s);
    return n !== null && n <= LIMITS.maxPlayers ? n : null;
  };
  const version = plainText(parts[3] ?? '');
  return {
    time,
    status: {
      edition,
      version: version || null,
      protocol: int(parts[2]),
      playersOnline: count(parts[4]),
      playersMax: count(parts[5]),
      motd: parseLegacyMotd(parts[1] ?? '', 'bedrock'),
    },
  };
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
      try {
        socket.close();
      } catch {
        /* already closed */
      }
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

// ---------------------------------------------------------------------------
// Target validation (SSRF guard)
// ---------------------------------------------------------------------------

const IPV4_STRICT = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

/** IANA special-purpose / non-globally-routable IPv4 ranges. */
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (incl. cloud metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.31.196.0', 24], // AS112-v4
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
  ['192.168.0.0', 16], // private
  ['192.175.48.0', 24], // direct delegation AS112
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

const BLOCKED_IPV4_INT = BLOCKED_IPV4_RANGES.map(([base, bits]) => {
  const size = 2 ** (32 - bits);
  const start = ipv4ToInt(base);
  return [start, start + size - 1] as const;
});

export function isStrictIPv4(s: string): boolean {
  return IPV4_STRICT.test(s);
}

/** True only for a strictly formatted, globally routable unicast IPv4 address. */
export function isPublicIPv4(ip: string): boolean {
  if (!isStrictIPv4(ip)) return false;
  const n = ipv4ToInt(ip);
  return !BLOCKED_IPV4_INT.some(([lo, hi]) => n >= lo && n <= hi);
}

const BLOCKED_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'home.arpa',
  'arpa',
  'onion',
];

export type NormalizedHost = { kind: 'ipv4'; ip: string } | { kind: 'name'; name: string };

/** Validates and normalises a user supplied host. Throws ProbeRejectedError. */
export function normalizeHost(input: unknown): NormalizedHost {
  if (typeof input !== 'string') throw new ProbeRejectedError('INVALID_INPUT');
  const raw = input.trim();
  if (raw.length === 0 || raw.length > 253) throw new ProbeRejectedError('INVALID_INPUT');
  // IPv6 (literal or bracketed) and host:port forms are not supported.
  if (/[:[\]]/.test(raw)) throw new ProbeRejectedError('TARGET_REJECTED');
  if (/^[\d.]+$/.test(raw)) {
    if (!isStrictIPv4(raw)) throw new ProbeRejectedError('TARGET_REJECTED');
    return { kind: 'ipv4', ip: raw };
  }
  // Alternative numeric IPv4 notations (hex/octal/short forms).
  if (/^(0x[0-9a-f]*|\d+)(\.(0x[0-9a-f]*|\d+)){0,3}\.?$/i.test(raw)) {
    throw new ProbeRejectedError('TARGET_REJECTED');
  }
  let name = domainToASCII(raw.toLowerCase());
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (!name || name.length > 253) throw new ProbeRejectedError('INVALID_INPUT');
  const labels = name.split('.');
  if (labels.length < 2) throw new ProbeRejectedError('TARGET_REJECTED');
  for (const label of labels) {
    if (!/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)) throw new ProbeRejectedError('INVALID_INPUT');
  }
  if (/^\d+$/.test(labels[labels.length - 1] ?? '')) throw new ProbeRejectedError('TARGET_REJECTED');
  if (BLOCKED_SUFFIXES.some((s) => name === s || name.endsWith(`.${s}`))) {
    throw new ProbeRejectedError('TARGET_REJECTED');
  }
  return { kind: 'name', name };
}

/** Parses `MC_PROBE_EXTRA_PORTS` ("25566,25570-25580"). Ports < 1024 are ignored. */
export function parseExtraPorts(spec: string | undefined): Set<number> {
  const out = new Set<number>();
  if (!spec) return out;
  for (const part of spec.split(',')) {
    const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(part);
    if (!m) continue;
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    if (lo > hi || hi > 65535 || hi - lo > 4096) continue;
    for (let p = Math.max(lo, 1024); p <= hi; p++) out.add(p);
  }
  return out;
}

export function isAllowedPort(port: number, edition: 'java' | 'bedrock'): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (edition === 'java' && port === DEFAULT_JAVA_PORT) return true;
  if (edition === 'bedrock' && port === DEFAULT_BEDROCK_PORT) return true;
  return parseExtraPorts(process.env.MC_PROBE_EXTRA_PORTS).has(port);
}

export interface SrvRecordLike {
  name: string;
  port: number;
  priority: number;
  weight: number;
}

/** DNS dependency surface (injectable for tests; results are always validated). */
export interface DnsResolver {
  resolve4(host: string): Promise<string[]>;
  resolveSrv(name: string): Promise<SrvRecordLike[]>;
}

export interface PinnedTarget {
  /** Validated public IPv4 to connect to (never re-resolved). */
  ip: string;
  port: number;
  /** Host string for the Java handshake. */
  handshakeHost: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      t = setTimeout(() => {
        onTimeout?.();
        reject(new ProtocolError('dns timeout'));
      }, ms);
    }),
  ]).finally(() => clearTimeout(t));
}

export function systemDnsResolver(): DnsResolver {
  return {
    async resolve4(host) {
      const r = new dnsPromises.Resolver({ timeout: 1200, tries: 2 });
      return withTimeout(r.resolve4(host), LIMITS.dnsTimeoutMs, () => r.cancel());
    },
    async resolveSrv(name) {
      const r = new dnsPromises.Resolver({ timeout: 1200, tries: 2 });
      return withTimeout(r.resolveSrv(name), LIMITS.dnsTimeoutMs, () => r.cancel());
    },
  };
}

async function resolvePublicIPv4(host: NormalizedHost, dns: DnsResolver): Promise<string> {
  if (host.kind === 'ipv4') {
    if (!isPublicIPv4(host.ip)) throw new ProbeRejectedError('TARGET_REJECTED');
    return host.ip;
  }
  const addrs = await dns.resolve4(host.name); // DNS errors -> offline
  if (!Array.isArray(addrs) || addrs.length === 0) throw new ProtocolError('no address');
  // Reject if ANY record is non-public, so a mixed answer cannot smuggle internal IPs.
  for (const a of addrs) {
    if (typeof a !== 'string' || !isPublicIPv4(a)) throw new ProbeRejectedError('TARGET_REJECTED');
  }
  return addrs[0]!;
}

/**
 * Validates host + port, follows (Java) SRV, resolves and validates A records and
 * returns a pinned target. Throws ProbeRejectedError for disallowed targets; other
 * errors mean "unreachable" (offline).
 */
export async function resolveTarget(
  address: unknown,
  port: unknown,
  edition: 'java' | 'bedrock',
  dns: DnsResolver,
): Promise<PinnedTarget> {
  const host = normalizeHost(address);
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProbeRejectedError('INVALID_INPUT');
  }
  if (!isAllowedPort(port, edition)) throw new ProbeRejectedError('TARGET_REJECTED');
  const handshakeHost = host.kind === 'ipv4' ? host.ip : host.name;

  if (edition === 'java' && host.kind === 'name' && port === DEFAULT_JAVA_PORT) {
    let records: SrvRecordLike[] = [];
    try {
      records = await dns.resolveSrv(`_minecraft._tcp.${host.name}`);
    } catch {
      records = []; // no SRV / lookup failure: fall back to A record (vanilla behaviour)
    }
    if (Array.isArray(records) && records.length > 0) {
      const rec = [...records].sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0];
      if (!rec || typeof rec.name !== 'string' || rec.name === '' || rec.name === '.') {
        throw new ProtocolError('service unavailable');
      }
      // One editor-reviewed nonstandard SRV in the public seed. This exception
      // cannot be used to probe arbitrary hosts on the same port.
      const knownExhibition = host.name === 'demo.sjmc.club' && rec.name.toLowerCase().replace(/\.$/, '') === 'nic.sjmc.club' && rec.port === 20211;
      if (!knownExhibition && !isAllowedPort(rec.port, 'java')) throw new ProbeRejectedError('TARGET_REJECTED');
      const target = normalizeHost(rec.name);
      const ip = await resolvePublicIPv4(target, dns);
      return { ip, port: rec.port, handshakeHost };
    }
  }

  const ip = await resolvePublicIPv4(host, dns);
  return { ip, port, handshakeHost };
}

// ---------------------------------------------------------------------------
// Concurrency limiter
// ---------------------------------------------------------------------------

function maxConcurrency(): number {
  const n = Number(process.env.MC_PROBE_MAX_CONCURRENCY);
  return Number.isInteger(n) && n >= 1 && n <= 256 ? n : 16;
}

let active = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (active < maxConcurrency()) {
    active++;
    return;
  }
  if (waiters.length >= LIMITS.maxQueue) throw new ProbeRejectedError('BUSY');
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) next(); // hand the slot over directly
  else active--;
}

// ---------------------------------------------------------------------------
// probe()
// ---------------------------------------------------------------------------

export function offlineResult(): ProbeResult {
  return { online: false, playersOnline: null, playersMax: null, latencyMs: null, version: null, motd: [], icon: null };
}

async function probeJava(target: PinnedTarget): Promise<ProbeResult> {
  const socket = net.connect({ host: target.ip, port: target.port, family: 4, noDelay: true });
  const { status, latencyMs } = await javaStatusOverStream(socket, {
    host: target.handshakeHost,
    port: target.port,
  });
  return {
    online: true,
    playersOnline: status.playersOnline,
    playersMax: status.playersMax,
    latencyMs,
    version: status.version,
    motd: status.motd,
    icon: status.icon,
  };
}

async function probeBedrock(target: PinnedTarget): Promise<ProbeResult> {
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(target.port, target.ip, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
  } catch (err) {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
  const { status, latencyMs } = await bedrockStatusOverSocket(socket);
  return {
    online: true,
    playersOnline: status.playersOnline,
    playersMax: status.playersMax,
    latencyMs,
    version: status.version,
    motd: status.motd,
    icon: null,
  };
}

/** Rethrows rejections, maps every other failure to offline. */
async function guarded(fn: () => Promise<ProbeResult>): Promise<ProbeResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ProbeRejectedError) throw err;
    return offlineResult();
  }
}

export type ProbeFn = (address: string, port: number, edition: Edition) => Promise<ProbeResult>;

/**
 * Builds a probe function with an injectable DNS resolver (tests only need this; the
 * IP/port/host validation and pinned connection logic are identical and not optional).
 */
export function createProber(dns: DnsResolver = systemDnsResolver()): ProbeFn {
  return async (address, port, edition) => {
    if (edition !== 'java' && edition !== 'bedrock' && edition !== 'crossplay') {
      throw new ProbeRejectedError('INVALID_INPUT');
    }
    // Validate synchronously-checkable input before taking a slot.
    normalizeHost(address);
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ProbeRejectedError('INVALID_INPUT');
    }
    await acquireSlot();
    try {
      if (edition === 'java') {
        const target = await guardedResolve(address, port, 'java', dns);
        return target ? await guarded(() => probeJava(target)) : offlineResult();
      }
      if (edition === 'bedrock') {
        const target = await guardedResolve(address, port, 'bedrock', dns);
        return target ? await guarded(() => probeBedrock(target)) : offlineResult();
      }
      // crossplay: Java on `port`, Bedrock on the default port. Both must validate.
      const [jt, bt] = await Promise.all([
        guardedResolve(address, port, 'java', dns),
        guardedResolve(address, DEFAULT_BEDROCK_PORT, 'bedrock', dns),
      ]);
      const [jr, br] = await Promise.all([
        jt ? guarded(() => probeJava(jt)) : Promise.resolve(offlineResult()),
        bt ? guarded(() => probeBedrock(bt)) : Promise.resolve(offlineResult()),
      ]);
      return jr.online ? jr : br;
    } finally {
      releaseSlot();
    }
  };
}

async function guardedResolve(
  address: string,
  port: number,
  edition: 'java' | 'bedrock',
  dns: DnsResolver,
): Promise<PinnedTarget | null> {
  try {
    return await resolveTarget(address, port, edition, dns);
  } catch (err) {
    if (err instanceof ProbeRejectedError) throw err;
    return null;
  }
}

/** Probe a Minecraft server. See module docs for the security policy. */
export const probe: ProbeFn = (address, port, edition) => defaultProber(address, port, edition);

let cachedDefault: ProbeFn | null = null;
function defaultProber(address: string, port: number, edition: Edition): Promise<ProbeResult> {
  cachedDefault ??= createProber();
  return cachedDefault(address, port, edition);
}
