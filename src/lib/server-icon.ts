import { createHash } from 'node:crypto';
import { LIMITS } from './probe/common.ts';
import { SLUG_RE } from './validation.ts';

export function iconHash(dataUrl: string): string {
  return createHash('sha256').update(dataUrl).digest('hex').slice(0, 10);
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG = Buffer.from('ffd8ff', 'hex');
function matchesSignature(type: string, bytes: Buffer) {
  switch (type) {
    case 'png': return bytes.subarray(0, 8).equals(PNG);
    case 'jpeg': return bytes.subarray(0, 3).equals(JPEG);
    case 'gif': return ['GIF87a','GIF89a'].includes(bytes.toString('latin1', 0, 6));
    case 'webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    default: return false;
  }
}

type Icon = { bytes: Buffer<ArrayBuffer>; mime: string; hash: string };
const cache = new Map<string, { input: string; icon: Icon | null }>();
const maxLength = 'data:image/webp;base64,'.length + 4 * Math.ceil(LIMITS.maxIconBytes / 3);

export function serverIcon(slug: string, input: unknown): Icon | null {
  if (!SLUG_RE.test(slug) || typeof input !== 'string' || !input || input.length > maxLength) return null;
  const hash = iconHash(input);
  const key = `${slug}:${hash}`;
  const hit = cache.get(key);
  if (hit?.input === input) return hit.icon;

  const match = /^data:image\/(png|webp|jpeg|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(input);
  let icon: Icon | null = null;
  if (match) {
    const [, type, b64] = match as [string, string, string];
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length <= LIMITS.maxIconBytes && bytes.toString('base64') === b64 && matchesSignature(type, bytes)) {
      icon = { bytes, mime: `image/${type}`, hash };
    }
  }
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(key, { input, icon });
  return icon;
}

export function serverIconUrl(slug: string, input: unknown): string | null {
  const icon = serverIcon(slug, input);
  return icon ? `/icon/${encodeURIComponent(slug)}?v=${icon.hash}` : null;
}
