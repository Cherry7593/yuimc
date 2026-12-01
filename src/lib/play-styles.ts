/** Shared directory taxonomy. A chip matches its label or any alias contained in a raw tag. */
export const TAG_CHIPS = [
  { id: '纯净生存', keys: ['纯净', '原版生存', 'vanilla'] },
  { id: '生电红石', keys: ['生电', '红石', 'redstone', '技术'] },
  { id: 'RPG', keys: ['rpg', '角色扮演'] },
  { id: '互通服', keys: ['互通', 'crossplay', 'geyser'] },
  { id: '整合包', keys: ['整合包', '模组', 'mod'] },
  { id: '空岛', keys: ['空岛', 'skyblock'] },
  { id: '小游戏', keys: ['小游戏', 'minigame', '起床', 'bedwars', '跑酷', 'pvp'] },
  { id: '养老建筑', keys: ['养老', '建筑', 'creative'] },
];

export function chipsOf(tags: string[], edition: string): string[] {
  const lower = tags.map(t => t.toLowerCase());
  return TAG_CHIPS.filter(c => (c.id === '互通服' && edition === 'crossplay') ||
    lower.some(t => t === c.id.toLowerCase() || c.keys.some(k => t.includes(k.toLowerCase()))))
    .map(c => c.id);
}
