import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DEFAULT_PREFERENCES, preferencesWatch, type Preferences } from "../shared/preferences";

// 组件外代码读取偏好的唯一入口。组件内编辑设置用 useSettings(preferences)。

type Listener = (next: Preferences, previous: Preferences) => void;

let current: Preferences = DEFAULT_PREFERENCES;
const listeners = new Set<Listener>();

export function getPreferences(): Preferences {
  return current;
}

export function subscribePreferences(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function connectPreferences(client: PluginClientContext): () => void {
  const stop = client.subscribe(preferencesWatch, {}, (next) => {
    const previous = current;
    current = next;
    for (const listener of listeners) listener(next, previous);
  });
  return () => {
    stop();
    current = DEFAULT_PREFERENCES;
  };
}
