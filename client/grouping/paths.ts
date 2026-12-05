import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useAgent, usePaseo, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { homeDirectoryRpc } from "../../shared/home";
import { providerSubagentIds } from "../../shared/subagent-timeline";

/**
 * 工作行与调用详情里的路径显示（对照 better-paseo）：
 * - 文件路径：在 workspace 目录内显示相对路径，否则 home 下显示 ~/…，其余原样；
 * - 命令等自由文本：只把 home 前缀换成 ~（相对化会改变命令含义）；
 * - 命令与搜索的输出：纯显示，去掉 workspace 前缀变成相对路径，再把 home 换成 ~。
 * 只改显示，复制和打开文件仍用原始绝对路径。只处理 POSIX 路径。
 */
export interface PathDisplay {
  path(path: string): string;
  text(text: string): string;
  output(text: string): string;
}

const IDENTITY: PathDisplay = { path: (path) => path, text: (text) => text, output: (text) => text };

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** path 在 root 之下的部分；相同时为 ""，不在其下为 null。 */
function below(path: string, root: string): string | null {
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

export function displayPath(path: string, workspace: string | undefined, home: string | undefined): string {
  if (!path.startsWith("/")) return path;
  if (workspace) {
    const rest = below(path, workspace);
    if (rest !== null) return rest || ".";
  }
  if (home) {
    const rest = below(path, home);
    if (rest !== null) return rest ? `~/${rest}` : "~";
  }
  return path;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 去掉文本里出现的「workspace/」前缀，路径变成相对 workspace 的写法。 */
export function relativizeIn(text: string, workspace: string | undefined): string {
  if (!workspace || workspace === "/") return text;
  return text.replace(new RegExp(`${escapeRegExp(workspace)}/`, "g"), "");
}

/** 把文本里出现的 home 前缀换成 ~；要求前缀后面是 / 或路径之外的字符，避免 /Users/ab 误伤 /Users/abc。 */
export function shortenHomeIn(text: string, home: string | undefined): string {
  if (!home || home === "/") return text;
  return text.replace(new RegExp(`${escapeRegExp(home)}(?=$|[^\\w.-])`, "g"), "~");
}

// home 目录按宿主缓存：同一宿主只请求一次，所有行共享
interface HomeStore {
  home: string | undefined;
  loading: boolean;
  listeners: Set<() => void>;
}
const homeStores = new WeakMap<object, HomeStore>();
const noopSubscribe = () => () => {};
const noHome = () => undefined;

function useHomeDirectory(enabled: boolean): string | undefined {
  const host = usePaseo();
  const read = useRpc(homeDirectoryRpc);
  const store = useMemo(() => {
    if (!enabled) return null;
    let current = homeStores.get(host);
    if (!current) {
      current = { home: undefined, loading: false, listeners: new Set() };
      homeStores.set(host, current);
    }
    return current;
  }, [enabled, host]);
  const home = useSyncExternalStore(
    store
      ? (listener) => {
          store.listeners.add(listener);
          return () => store.listeners.delete(listener);
        }
      : noopSubscribe,
    store ? () => store.home : noHome,
    store ? () => store.home : noHome,
  );
  useEffect(() => {
    if (!store || store.home !== undefined || store.loading) return;
    store.loading = true;
    void read({})
      .then(({ home: value }) => {
        store.home = trimSlash(value);
        for (const listener of store.listeners) listener();
      })
      .catch((error: unknown) => console.warn("[polish] could not read home directory", error))
      .finally(() => {
        store.loading = false;
      });
  }, [store, read]);
  return home;
}

/** 某个 agent 的路径显示规则；关闭时原样显示。 */
export function usePathDisplay(agentId: string, enabled: boolean): PathDisplay {
  const workspaceId = useAgent(providerSubagentIds(agentId)?.parentAgentId ?? agentId, (agent) => agent.workspaceId) ?? "";
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory) ?? undefined;
  const home = useHomeDirectory(enabled);
  return useMemo(() => {
    if (!enabled) return IDENTITY;
    const workspace = directory ? trimSlash(directory) : undefined;
    return {
      path: (path) => displayPath(path, workspace, home),
      text: (text) => shortenHomeIn(text, home),
      output: (text) => shortenHomeIn(relativizeIn(text, workspace), home),
    };
  }, [enabled, directory, home]);
}
