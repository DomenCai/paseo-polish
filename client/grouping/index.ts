import type { PluginClientContext } from "@getpaseo/plugin/client";

/**
 * V2 入口：插件分组引擎（grouping=plugin 时启用）。自建时间线副本、组头/思考/轮次折叠行、
 * 三层展开与展开状态记忆。范围、算法与风险见 docs/v2-grouping.md。只改本目录下的文件。
 */
export function installGrouping(_client: PluginClientContext): () => void {
  return () => {};
}
