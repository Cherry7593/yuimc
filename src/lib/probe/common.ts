/** Errors, hard limits and tiny guards shared by every probe module. Pure, no I/O. */

import { DEFAULT_PORTS } from '../model.ts';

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

export const DEFAULT_JAVA_PORT = DEFAULT_PORTS.java;
export const DEFAULT_BEDROCK_PORT = DEFAULT_PORTS.bedrock;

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

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A non-negative integer player count within LIMITS.maxPlayers, else null. */
export function playerCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= LIMITS.maxPlayers ? v : null;
}
