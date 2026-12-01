/**
 * Minimal, safe owner-description formatting. Produces a token tree that Astro renders as text
 * (escaped), so no HTML from the description ever reaches the page.
 * Supported: blank-line paragraphs, single line breaks, "- " / "* " / "1. " lists,
 * "#"/"##"/"###" headings, **bold** and `code`. Links and raw HTML stay plain text.
 */

export type Inline = { t: 'text' | 'b' | 'code'; v: string };
export type Block =
  | { type: 'p'; lines: Inline[][] }
  | { type: 'h'; inl: Inline[] }
  | { type: 'ul' | 'ol'; items: Inline[][] };

export function inline(src: string): Inline[] {
  const out: Inline[] = [];
  const re = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let last = 0;
  for (const m of src.matchAll(re)) {
    if (m.index! > last) out.push({ t: 'text', v: src.slice(last, m.index) });
    out.push(m[1] !== undefined ? { t: 'b', v: m[1] } : { t: 'code', v: m[2]! });
    last = m.index! + m[0].length;
  }
  if (last < src.length) out.push({ t: 'text', v: src.slice(last) });
  return out;
}

export function blocks(text: string | null | undefined, maxChars = 6000): Block[] {
  if (!text) return [];
  const src = String(text).replace(/\r\n?/g, '\n').slice(0, maxChars).trim();
  if (!src) return [];
  const out: Block[] = [];
  for (const chunk of src.split(/\n{2,}/)) {
    const lines = chunk.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
    if (!lines.length) continue;
    let para: string[] = [];
    let list: { type: 'ul' | 'ol'; items: string[] } | null = null;
    const flushPara = () => {
      if (para.length) out.push({ type: 'p', lines: para.map(inline) });
      para = [];
    };
    const flushList = () => {
      if (list) out.push({ type: list.type, items: list.items.map(inline) });
      list = null;
    };
    for (const line of lines) {
      const t = line.trim();
      const h = /^#{1,3}\s+(.+)$/.exec(t);
      const ul = /^[-*•]\s+(.+)$/.exec(t);
      const ol = /^\d{1,2}[.)、]\s*(.+)$/.exec(t);
      if (h) {
        flushPara();
        flushList();
        out.push({ type: 'h', inl: inline(h[1]!) });
      } else if (ul || ol) {
        flushPara();
        const type = ul ? 'ul' : 'ol';
        if (!list || list.type !== type) {
          flushList();
          list = { type, items: [] };
        }
        list.items.push((ul ?? ol)![1]!);
      } else {
        flushList();
        para.push(t);
      }
    }
    flushPara();
    flushList();
  }
  return out;
}
