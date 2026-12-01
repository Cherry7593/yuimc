export type BadgeStyle = 'pill' | 'card';
export type BadgeTheme = 'light' | 'dark';

// URLs go into three different markup languages. Percent-encode path delimiters (including
// Markdown parentheses); only the HTML attribute uses entity-encoded query separators.
export function badgeEmbed(base: string, slug: string, style: BadgeStyle, theme: BadgeTheme) {
  const id = encodeURIComponent(slug).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const link = new URL(`/server/${id}`, base).href;
  const url = new URL(`/badge/${id}.svg`, base);
  url.search = new URLSearchParams({ style, theme }).toString();
  const image = url.href;
  const alt = 'YuiMC 服务器状态';
  return { link, image,
    markdown: `[![${alt}](${image})](${link})`,
    html: `<a href="${link}"><img src="${image.replaceAll('&', '&amp;')}" alt="${alt}"></a>`,
    bbcode: `[url=${link}][img]${image}[/img][/url]`,
  };
}
