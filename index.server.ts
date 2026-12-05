import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { homeDirectoryRpc } from "./shared/home";
import { preferences, preferencesWatch, type Preferences } from "./shared/preferences";
import { library } from "./shared/sidebar/settings";
import { childTimelinePage } from "./shared/subagent-timeline";
import { readChildPage } from "./server/subagent-timeline";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);

  // 处理器必须同步返回：返回 promise 会在它结束时关闭订阅。
  server.handle(preferencesWatch, (_input, { push, signal }) => {
    const send = (state: Awaited<ReturnType<typeof settings.read>>) => {
      if (state.status === "ready") void push(state.values as Preferences);
    };
    const stop = settings.subscribe(send);
    signal.addEventListener("abort", stop, { once: true });
    void settings.read().then(send);
  });

  // 侧边栏的分类、规则和手动分类，存在主机上、所有设备共用。
  server.registerSettings(library);

  server.handle(homeDirectoryRpc, () => ({ home: homedir() }));
  server.handle(childTimelinePage, (input, { paseo }) =>
    readChildPage(input, paseo.agents.ref(input.parentAgentId).address.serverId));

  return () => {};
}
