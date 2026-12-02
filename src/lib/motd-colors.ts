/** 标准 Minecraft 命名色，按传统 §0–§f 的编号排列。协议、入库校验和页面共用色表，各自保留输入规则。 */
export const NAMED_COLORS: Readonly<Record<string, string>> = Object.freeze({
  black: '#000000', dark_blue: '#0000aa', dark_green: '#00aa00', dark_aqua: '#00aaaa',
  dark_red: '#aa0000', dark_purple: '#aa00aa', gold: '#ffaa00', gray: '#aaaaaa',
  dark_gray: '#555555', blue: '#5555ff', green: '#55ff55', aqua: '#55ffff',
  red: '#ff5555', light_purple: '#ff55ff', yellow: '#ffff55', white: '#ffffff',
});
