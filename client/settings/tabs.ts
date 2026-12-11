import { useSyncExternalStore } from "react";

export const tabLabels = {
  appearance: "settings.appearance",
  sidebar: "sidebar.settings.title",
  categories: "sidebar.settings.categories.title",
} as const;
export type SettingsTab = keyof typeof tabLabels;

// 设置页和侧边栏的快捷入口共享当前标签；只在本次客户端会话内保留。
let selected: SettingsTab = "appearance";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => selected;

export function selectSettingsTab(tab: SettingsTab) {
  if (selected === tab) return;
  selected = tab;
  for (const listener of listeners) listener();
}

export function useSettingsTab() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
