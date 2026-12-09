import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getPreferences, subscribePreferences } from "../preferences-store";
import { createCssLayer } from "./css-layer";
import { registerThemes } from "./themes";

/**
 * 外观入口：配色主题（四套，常驻注册）与桌面 CSS 修饰层（按排版风格与开关更新）。
 */
export function installAppearance(client: PluginClientContext): () => void {
  const removeThemes = registerThemes(client);
  const cssLayer = createCssLayer(client.i18n);

  const applyPreferences = (prefs = getPreferences()) => {
    cssLayer.sync(prefs);
  };

  applyPreferences();
  const unsubscribe = subscribePreferences((next) => applyPreferences(next));

  return () => {
    unsubscribe();
    cssLayer.dispose();
    removeThemes();
  };
}
