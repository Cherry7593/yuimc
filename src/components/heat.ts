/**
 * 24 小时作息热力条的纯几何（ActivityHeat.astro 客户端脚本与单测共用）：
 * 手指在色块条上的横坐标 → 第几个小时格（夹在 0..count-1，条外左右两侧分别算首尾格）。
 */
export function heatIndexAt(clientX: number, box: { left: number; width: number }, count = 24): number {
  if (!(box.width > 0) || count <= 0) return -1;
  const f = (clientX - box.left) / box.width;
  return Math.max(0, Math.min(count - 1, Math.floor(f * count)));
}
