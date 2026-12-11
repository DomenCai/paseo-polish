import type { PluginClientContext } from "@getpaseo/plugin/client";
import { installAppearance } from "./client/appearance";
import { installGrouping } from "./client/grouping";
import { messages } from "./client/i18n";
import { connectPreferences } from "./client/preferences-store";
import { selectSettingsTab, type SettingsTab } from "./client/settings/tabs";
import { SettingsScreen } from "./client/settings/settings-screen";
import { createDescriptorStore } from "./client/sidebar/descriptors";
import { Sidebar } from "./client/sidebar/sidebar";

// 只做注册接线。外观在 client/appearance/，工作过程分组在 client/grouping/，侧边栏在 client/sidebar/。
export default function contribute(client: PluginClientContext) {
  // 侧边栏和设置页（项目预览）共用一个 store，每台主机只订阅一次。
  const store = createDescriptorStore();
  const openSettings = (tab: SettingsTab) => {
    selectSettingsTab(tab);
    client.openSettings("preferences");
  };
  const cleanups = [
    connectPreferences(client),
    client.addSettingsScreen({
      id: "preferences",
      title: "Polish",
      icon: "Palette",
      Component: (props) => <SettingsScreen {...props} store={store} />,
    }),
    client.addSidebarView({
      id: "atlas",
      title: messages.message("sidebar.viewTitle"),
      description: messages.message("sidebar.viewDescription"),
      Component: (props) => <Sidebar {...props} store={store} openSettings={openSettings} />,
    }),
    installAppearance(client),
    installGrouping(client),
    () => store.dispose(),
  ];
  return () => {
    for (const cleanup of cleanups.reverse()) cleanup();
  };
}
