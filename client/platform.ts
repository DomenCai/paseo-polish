/** 与 Paseo 的 compact 布局使用同一个分界。 */
export const COMPACT_WIDTH = 600;

/** Paseo 桌面和浏览器都被 SDK 标成 web，桌面壳另外提供这个标记。 */
export function isPaseoDesktop(): boolean {
  return Boolean((globalThis as { window?: { paseoDesktop?: object } }).window?.paseoDesktop);
}
