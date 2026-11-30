import type { PluginClientContext } from "@getpaseo/plugin/client";
import { installAppearance } from "./client/appearance";
import { installGrouping } from "./client/grouping";
import { connectPreferences } from "./client/preferences-store";
import { SettingsScreen } from "./client/settings/settings-screen";

// 只做注册接线。V1 写 client/appearance/，V2 写 client/grouping/，并行开发时都不改本文件。
export default function contribute(client: PluginClientContext) {
  const cleanups = [
    connectPreferences(client),
    client.addSettingsScreen({
      id: "preferences",
      title: "Polish",
      icon: "Palette",
      Component: SettingsScreen,
    }),
    installAppearance(client),
    installGrouping(client),
  ];
  return () => {
    for (const cleanup of cleanups.reverse()) cleanup();
  };
}
