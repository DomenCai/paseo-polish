// Filters workspaces and projects and arranges them in sidebar groups.
import type { Hidden, Preset } from "./settings";

export const statuses = ["needs_input", "failed", "running", "attention", "done"] as const;
export type Status = (typeof statuses)[number];
export type Level = "category" | "host" | "project";
type GroupMembership = Pick<Item, "hostId" | "projectKey" | "categoryId">;
export type EmptyProject = GroupMembership & { projectId: string };

export type ProjectTarget = Pick<Item, "hostId" | "projectId">;

export const UNCATEGORIZED = "__none__";

export interface Item {
  // `${hostId}:${workspaceId}`
  key: string;
  hostId: string;
  workspaceId: string;
  // Paseo's own project ID on this host, for opening the project.
  projectId: string;
  projectKey: string;
  // UNCATEGORIZED when no category applies.
  categoryId: string;
  title: string;
  branch: string | null;
  directory: string;
  projectName: string;
  hostLabel: string;
  status: Status;
  // Milliseconds since the epoch; 0 when unknown.
  time: number;
  pinned: boolean;
  dirty: boolean | null;
  ahead: number | null;
  behind: number | null;
  worktree: boolean;
}

export const presetLevels: Record<Preset, readonly Level[]> = {
  "host-project": ["host", "project"],
  "category-project": ["category", "project"],
  project: ["project"],
  host: ["host"],
  flat: [],
};

// Most urgent first.
const STATUS_RANK: Record<Status, number> = { failed: 0, needs_input: 1, running: 2, attention: 3, done: 4 };
export function moreUrgent(a: Status | null, b: Status): Status {
  return a === null || STATUS_RANK[b] < STATUS_RANK[a] ? b : a;
}

export function latestTime(...values: (string | null | undefined)[]): number {
  let best = 0;
  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > best) best = parsed;
  }
  return best;
}

// ---- Filtering ----

// 隐藏了任一维度上的值，工作区就不显示。
function predicate(hidden: Hidden, skip?: keyof Hidden): (item: GroupMembership) => boolean {
  const categories = skip === "categories" ? null : new Set(hidden.categories);
  const hosts = skip === "hosts" ? null : new Set(hidden.hosts);
  const projects = skip === "projects" ? null : new Set(hidden.projects);
  return (item) =>
    !categories?.has(item.categoryId) && !hosts?.has(item.hostId) && !projects?.has(item.projectKey);
}

export function applyFilters<T extends GroupMembership>(items: readonly T[], hidden: Hidden): T[] {
  return items.filter(predicate(hidden));
}

export interface FilterCounts {
  categories: Map<string, number>;
  hosts: Map<string, number>;
  projects: Map<string, number>;
}

// 每个选项勾上（不隐藏）时会显示多少工作区：本维度不计隐藏，其他维度的隐藏照常生效，和分面搜索的计数一样。
export function filterCounts(items: readonly Item[], hidden: Hidden): FilterCounts {
  const count = (dimension: keyof Hidden, key: (item: Item) => string) => {
    const counts = new Map<string, number>();
    for (const item of items.filter(predicate(hidden, dimension))) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
    return counts;
  };
  return {
    categories: count("categories", (item) => item.categoryId),
    hosts: count("hosts", (item) => item.hostId),
    projects: count("projects", (item) => item.projectKey),
  };
}

// ---- Tree ----

export interface GroupNode {
  kind: "group";
  level: Level;
  // The group's value at its level: a category ID, host ID or project key.
  value: string;
  // Unique within the tree; used for collapsed state.
  id: string;
  // This group's value and its ancestors' values, by level.
  scope: Partial<Record<Level, string>>;
  depth: number;
  time: number;
  count: number;
  // The most urgent status among its workspaces.
  status: Status | null;
  children: TreeNode[];
  // 当前行过滤后保留的实际项目，包括没有工作区的项目。
  targets?: readonly ProjectTarget[];
}

export interface ItemNode {
  kind: "item";
  item: Item;
  depth: number;
}

export type TreeNode = GroupNode | ItemNode;

function valueAt(item: GroupMembership, level: Level): string {
  return level === "category" ? item.categoryId : level === "host" ? item.hostId : item.projectKey;
}

export function compareItems(a: Item, b: Item): number {
  return Number(b.pinned) - Number(a.pinned) || b.time - a.time || a.title.localeCompare(b.title);
}

interface TreeOptions {
  emptyProjects?: readonly EmptyProject[];
  offlineHosts?: readonly string[];
  groupOrder?: Partial<Record<"host" | "category", readonly string[]>>;
}

export function buildTree(items: readonly Item[], levels: readonly Level[], options: TreeOptions = {}): TreeNode[] {
  const rank = (order: readonly string[] = []) => new Map(order.map((value, index) => [value, index]));
  const fixed = { host: rank(options.groupOrder?.host), category: rank(options.groupOrder?.category) };
  function build(
    workspaces: readonly Item[],
    projects: readonly EmptyProject[],
    depth: number,
    parentId: string,
    parentScope: Partial<Record<Level, string>>,
  ): TreeNode[] {
    const level = levels[depth];
    if (!level) return [...workspaces].sort(compareItems).map((item) => ({ kind: "item", item, depth }));

    const buckets = new Map<string, { items: Item[]; projects: EmptyProject[] }>();
    const bucket = (value: string) => {
      let result = buckets.get(value);
      if (!result) buckets.set(value, result = { items: [], projects: [] });
      return result;
    };
    for (const item of workspaces) bucket(valueAt(item, level)).items.push(item);
    for (const project of projects) bucket(valueAt(project, level)).projects.push(project);
    if (level === "host" && depth === 0) for (const hostId of options.offlineHosts ?? []) bucket(hostId);

    const groups: GroupNode[] = [];
    for (const [value, members] of buckets) {
      const id = `${parentId}/${level}:${value}`;
      let time = 0;
      let status: Status | null = null;
      for (const member of members.items) {
        if (member.time > time) time = member.time;
        status = moreUrgent(status, member.status);
      }
      const scope = { ...parentScope, [level]: value };
      const targets = new Map<string, ProjectTarget>();
      if (level === "project") {
        const add = ({ hostId, projectId }: ProjectTarget) => targets.set(JSON.stringify([hostId, projectId]), { hostId, projectId });
        members.items.forEach(add);
        members.projects.forEach(add);
      }
      groups.push({
        kind: "group", level, value, id, scope, depth, time, count: members.items.length, status,
        children: build(members.items, members.projects, depth + 1, id, scope),
        ...(level === "project" ? { targets: [...targets.values()] } : {}),
      });
    }
    if (level === "project") return groups.sort((a, b) => b.time - a.time || a.value.localeCompare(b.value));
    const order = fixed[level];
    return groups.sort((a, b) => (order.get(a.value) ?? order.size) - (order.get(b.value) ?? order.size) || a.value.localeCompare(b.value));
  }
  return build(items, levels.includes("project") ? options.emptyProjects ?? [] : [], 0, "", {});
}

// IDs of the groups that hold the workspace with this key, at any depth.
export function groupsHolding(nodes: readonly TreeNode[], key: string | null): Set<string> {
  const found = new Set<string>();
  if (!key) return found;
  const visit = (node: TreeNode): boolean => {
    if (node.kind === "item") return node.item.key === key;
    const holds = node.children.some(visit);
    if (holds) found.add(node.id);
    return holds;
  };
  nodes.forEach(visit);
  return found;
}

/** 工作区多于上限的分组，在列出的工作区后面接一行「显示全部 / 收起」。 */
export interface MoreRow {
  kind: "more";
  groupId: string;
  depth: number;
  total: number;
  expanded: boolean;
}

export type TreeRow = TreeNode | MoreRow;

// 要画的行：分组，然后是未折叠分组的子项。直接装工作区的分组超过 limit 个时只列前 limit 个，
// 除非它在 expanded 里；两种情况都在后面接一行 MoreRow。
export function flatten(
  nodes: readonly TreeNode[],
  collapsed: ReadonlySet<string>,
  expanded: ReadonlySet<string>,
  limit: number,
  out: TreeRow[] = [],
): TreeRow[] {
  for (const node of nodes) {
    out.push(node);
    if (node.kind !== "group" || collapsed.has(node.id)) continue;
    const children = node.children;
    if (children[0]?.kind !== "item" || children.length <= limit) {
      flatten(children, collapsed, expanded, limit, out);
      continue;
    }
    const open = expanded.has(node.id);
    flatten(open ? children : children.slice(0, limit), collapsed, expanded, limit, out);
    out.push({ kind: "more", groupId: node.id, depth: node.depth + 1, total: children.length, expanded: open });
  }
  return out;
}
