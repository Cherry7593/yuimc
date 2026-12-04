/** 投稿单框与服务端共用同一套地址语法；公网目标与端口策略仍由服务端校验。 */
export function normalizeAddress(raw: string): string {
  return raw.trim()
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[：﹕]/g, ':').replace(/[。．｡]/g, '.')
    .replace(/ *: */g, ':');
}

export function splitAddress(raw: string): { host: string; port?: number } {
  const s = normalizeAddress(raw);
  const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s) ?? /^([^:\s]+):(\d{1,5})$/.exec(s);
  return match?.[2] ? { host: match[1], port: Number(match[2]) } : { host: match?.[1] ?? s };
}
