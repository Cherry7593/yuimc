/**
 * Minecraft server status probing (Java Edition SLP + Bedrock RakNet unconnected ping)
 * with SSRF hardening. Pure Node, no dependencies.
 *
 * This file is the public entry point and owns probe orchestration: input checks,
 * the global concurrency limiter, edition dispatch, and opening sockets to pinned IPs.
 * Everything else lives in `./probe/`:
 *   common.ts  – errors, LIMITS, default ports
 *   target.ts  – SSRF guard: host/IPv4/port policy, SRV, DNS -> pinned target
 *   java.ts    – SLP codec, status JSON, exchange over a stream
 *   bedrock.ts – RakNet ping/pong, exchange over a connected UDP socket
 *   motd.ts    – MOTD parsing and safe HTML rendering
 *   favicon.ts – PNG favicon validation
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
 *   - Direct and SRV destinations use the same non-overridable port policy:
 *     1025–65535, excluding common infrastructure and management ports.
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

import dgram from 'node:dgram';
import net from 'node:net';
import type { Edition, Run as MotdRun, ProbeReading as ProbeResult } from './model.ts';
import { bedrockStatusOverSocket, closeQuietly } from './probe/bedrock.ts';
import { DEFAULT_BEDROCK_PORT, LIMITS, ProbeRejectedError } from './probe/common.ts';
import { javaStatusOverStream } from './probe/java.ts';
import {
  assertPortShape,
  normalizeHost,
  resolveTarget,
  systemDnsResolver,
  type DnsResolver,
  type PinnedTarget,
} from './probe/target.ts';

export type { Edition, MotdRun, ProbeResult };
// 保留既有模块入口；内部的套接字清理、端口断言等不作为公共导出。
export { DEFAULT_BEDROCK_PORT, DEFAULT_JAVA_PORT, LIMITS, ProbeRejectedError, ProtocolError, type ProbeRejectCode } from './probe/common.ts';
export * from './probe/motd.ts';
export * from './probe/favicon.ts';
export * from './probe/java.ts';
export {
  RAKNET_MAGIC, bedrockStatusOverSocket, buildUnconnectedPing, parseUnconnectedPong,
  type BedrockExchangeOptions, type BedrockStatus,
} from './probe/bedrock.ts';
export {
  isAllowedPort, isPublicIPv4, isStrictIPv4, normalizeHost, resolveTarget, systemDnsResolver,
  type DnsResolver, type NormalizedHost, type PinnedTarget, type SrvRecordLike,
} from './probe/target.ts';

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
// Connections to pinned targets
// ---------------------------------------------------------------------------

export function offlineResult(): ProbeResult {
  return { online: false, playersOnline: null, playersMax: null, latencyMs: null, version: null, motd: [], icon: null };
}

type StatusFields = Pick<ProbeResult, 'playersOnline' | 'playersMax' | 'version' | 'motd'>;

function onlineResult(status: StatusFields, latencyMs: number, icon: string | null): ProbeResult {
  const { playersOnline, playersMax, version, motd } = status;
  return { online: true, playersOnline, playersMax, latencyMs, version, motd, icon };
}

async function probeJava(target: PinnedTarget): Promise<ProbeResult> {
  const socket = net.connect({ host: target.ip, port: target.port, family: 4, noDelay: true });
  const { status, latencyMs } = await javaStatusOverStream(socket, {
    host: target.handshakeHost,
    port: target.port,
  });
  return onlineResult(status, latencyMs, status.icon);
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
    closeQuietly(socket);
    throw err;
  }
  const { status, latencyMs } = await bedrockStatusOverSocket(socket);
  return onlineResult(status, latencyMs, null);
}

// ---------------------------------------------------------------------------
// probe()
// ---------------------------------------------------------------------------

/** Rethrows ProbeRejectedError; maps every other failure to `fallback()`. */
async function rejectionsOnly<T>(fn: () => Promise<T>, fallback: () => T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ProbeRejectedError) throw err;
    return fallback();
  }
}

type SingleEdition = 'java' | 'bedrock';
const CONNECTORS: Readonly<Record<SingleEdition, (target: PinnedTarget) => Promise<ProbeResult>>> = {
  java: probeJava,
  bedrock: probeBedrock,
};

export type ProbeFn = (address: string, port: number, edition: Edition) => Promise<ProbeResult>;

/**
 * Builds a probe function with an injectable DNS resolver (tests only need this; the
 * IP/port/host validation and pinned connection logic are identical and not optional).
 */
export function createProber(dns: DnsResolver = systemDnsResolver()): ProbeFn {
  /** Unreachable (non-rejected) resolution -> null, so the edition reads as offline. */
  const resolveOrNull = (address: string, port: number, edition: SingleEdition) =>
    rejectionsOnly<PinnedTarget | null>(() => resolveTarget(address, port, edition, dns), () => null);
  const connect = (edition: SingleEdition, target: PinnedTarget | null) =>
    target ? rejectionsOnly(() => CONNECTORS[edition](target), offlineResult) : Promise.resolve(offlineResult());

  return async (address, port, edition) => {
    if (edition !== 'java' && edition !== 'bedrock' && edition !== 'crossplay') {
      throw new ProbeRejectedError('INVALID_INPUT');
    }
    // Validate synchronously-checkable input before taking a slot.
    normalizeHost(address);
    assertPortShape(port);
    await acquireSlot();
    try {
      if (edition !== 'crossplay') return await connect(edition, await resolveOrNull(address, port, edition));
      // crossplay: Java on `port`, Bedrock on the default port. Both must validate before any connection.
      const [jt, bt] = await Promise.all([
        resolveOrNull(address, port, 'java'),
        resolveOrNull(address, DEFAULT_BEDROCK_PORT, 'bedrock'),
      ]);
      const [jr, br] = await Promise.all([connect('java', jt), connect('bedrock', bt)]);
      return jr.online ? jr : br;
    } finally {
      releaseSlot();
    }
  };
}

let cachedDefault: ProbeFn | null = null;

/** Probe a Minecraft server. See module docs for the security policy. */
export const probe: ProbeFn = (address, port, edition) => {
  cachedDefault ??= createProber();
  return cachedDefault(address, port, edition);
};
