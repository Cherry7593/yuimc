/**
 * Target validation (SSRF guard): host normalisation, public-IPv4 allowlist, port policy,
 * Java SRV following and DNS resolution to a single pinned IP. Never opens connections.
 */

import { promises as dnsPromises } from 'node:dns';
import { domainToASCII } from 'node:url';
import type { Edition } from '../model.ts';
import { DEFAULT_JAVA_PORT, LIMITS, ProbeRejectedError, ProtocolError } from './common.ts';

// ---------------------------------------------------------------------------
// IPv4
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
  const start = ipv4ToInt(base);
  return [start, start + 2 ** (32 - bits) - 1] as const;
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

// ---------------------------------------------------------------------------
// Hostnames
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

// Applied to every edition and every SRV destination; no host or environment exceptions.
// Lower bound is 1000 (not 1025) so domestic MC high-defense SRV proxies in 1000–1024 work while 1–999 stay blocked.
const BLOCKED_PORTS = new Set([1080, 1433, 1521, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 9200, 9300, 11211, 27017]);

export function isAllowedPort(port: number, _edition?: Edition): boolean {
  return Number.isInteger(port) && port >= 1000 && port <= 65535 && !BLOCKED_PORTS.has(port);
}

/** Throws INVALID_INPUT unless `port` is an integer in 1..65535 (policy is checked separately). */
export function assertPortShape(port: unknown): asserts port is number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProbeRejectedError('INVALID_INPUT');
  }
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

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

/** One fresh c-ares Resolver per query (no /etc/hosts, no search domains), cancelled on timeout. */
function boundedQuery<T>(query: (r: InstanceType<typeof dnsPromises.Resolver>) => Promise<T>): Promise<T> {
  const r = new dnsPromises.Resolver({ timeout: 1200, tries: 2 });
  return withTimeout(query(r), LIMITS.dnsTimeoutMs, () => r.cancel());
}

export function systemDnsResolver(): DnsResolver {
  return {
    resolve4: async (host) => boundedQuery((r) => r.resolve4(host)),
    resolveSrv: async (name) => boundedQuery((r) => r.resolveSrv(name)),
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
  assertPortShape(port);
  if (!isAllowedPort(port)) throw new ProbeRejectedError('TARGET_REJECTED');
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
      if (!isAllowedPort(rec.port)) throw new ProbeRejectedError('TARGET_REJECTED');
      const ip = await resolvePublicIPv4(normalizeHost(rec.name), dns);
      return { ip, port: rec.port, handshakeHost };
    }
  }

  const ip = await resolvePublicIPv4(host, dns);
  return { ip, port, handshakeHost };
}
