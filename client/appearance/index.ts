import type { PluginClientContext } from "@getpaseo/plugin/client";

/**
 * V1 入口：配色主题（addTheme，亮/暗共 4 套）、桌面 CSS 修饰层（按骨架切换）、
 * 原生分组行与失败调用上浮（grouping=native 时）。
 * 范围与验收见 docs/v1-appearance.md。只改本目录与 client/look/ 下的文件。
 */
export function installAppearance(_client: PluginClientContext): () => void {
  return () => {};
}
