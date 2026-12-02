/** Server favicon: strict structural PNG validation and canonical data-URI output. Pure. */

import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';
import { LIMITS } from './common.ts';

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
