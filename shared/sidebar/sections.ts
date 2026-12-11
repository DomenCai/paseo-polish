// 侧边栏从上到下的三块：置顶、最近、全部（树形）。
import type { Hidden } from "./settings";
import { applyFilters, buildTree, type Item, type Level, type TreeNode } from "./tree";

/** 最近块的时间窗口；today 从本地零点算，off 关闭最近块。 */
export const recentWindows = ["today", "12h", "24h", "48h", "72h", "off"] as const;
export type RecentWindow = (typeof recentWindows)[number];

const WINDOW_HOURS: Record<Exclude<RecentWindow, "today" | "off">, number> = { "12h": 12, "24h": 24, "48h": 48, "72h": 72 };

function windowStart(window: Exclude<RecentWindow, "off">, now: number): number {
  if (window !== "today") return now - WINDOW_HOURS[window] * 3_600_000;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.getTime();
}

const newestFirst = (a: Item, b: Item) => b.time - a.time || a.title.localeCompare(b.title);

export interface SectionsInput {
  items: readonly Item[];
  hidden: Hidden;
  /** 树形的分组层级，见 presetLevels。 */
  levels: readonly Level[];
  treeOptions?: Parameters<typeof buildTree>[2];
  now: number;
  recent: { window: RecentWindow; limit: number };
}

export interface Sections {
  /** Paseo 原生 pin 的工作区，不受过滤影响，按时间倒序。 */
  pinned: Item[];
  /** 过滤后、不含置顶、在窗口内的前 limit 条，按时间倒序。 */
  recent: Item[];
  /** 最近块的总条数，供「显示全部（M）」使用。 */
  recentTotal: number;
  /** 过滤后的全量；置顶和最近里的工作区照常出现。 */
  tree: TreeNode[];
}

export function sidebarSections({ items, hidden, levels, treeOptions, now, recent }: SectionsInput): Sections {
  const visible = applyFilters(items, hidden);
  const pinned = items.filter((item) => item.pinned).sort(newestFirst);
  let inWindow: Item[] = [];
  if (recent.window !== "off") {
    const start = windowStart(recent.window, now);
    inWindow = visible.filter((item) => !item.pinned && item.time >= start).sort(newestFirst);
  }
  return {
    pinned,
    recent: inWindow.slice(0, recent.limit),
    recentTotal: inWindow.length,
    tree: buildTree(visible, levels, {
      ...treeOptions,
      emptyProjects: applyFilters(treeOptions?.emptyProjects ?? [], hidden),
      offlineHosts: hidden.categories.length || hidden.projects.length ? [] : treeOptions?.offlineHosts?.filter((id) => !hidden.hosts.includes(id)),
    }),
  };
}
