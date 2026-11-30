import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getPreferences, subscribePreferences } from "../preferences-store";
import { createCssLayer } from "./css-layer";
import { createFailedToolCallController } from "./failed-tool-call";
import { registerThemes } from "./themes";

/**
 * V1 入口：配色主题（亮/暗共 4 套，常驻注册）、桌面 CSS 修饰层（按骨架与开关更新）、
 * 原生分组下的失败调用上浮（仅 grouping=native && surfaceFailures 时启用）。
 */
export function installAppearance(client: PluginClientContext): () => void {
  const removeThemes = registerThemes(client);
  const cssLayer = createCssLayer();
  const failedToolCalls = createFailedToolCallController(client);

  const applyPreferences = (prefs = getPreferences()) => {
    cssLayer.sync(prefs);
    failedToolCalls.sync(prefs);
  };

  applyPreferences();
  const unsubscribe = subscribePreferences((next) => applyPreferences(next));

  return () => {
    unsubscribe();
    failedToolCalls.dispose();
    cssLayer.dispose();
    removeThemes();
  };
}
