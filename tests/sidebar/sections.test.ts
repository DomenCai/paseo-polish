import { describe, expect, it } from "vitest";
import { sidebarSections, type SectionsInput } from "../../shared/sidebar/sections";
import { applyFilters, filterCounts, type Item, type TreeNode } from "../../shared/sidebar/tree";
import { item } from "./item";

const HOUR = 3_600_000;
// 本地时间构造，保证「当天」的边界与运行环境的时区无关。
const now = new Date(2026, 11, 4, 9, 30).getTime();
const midnight = new Date(2026, 11, 4, 0, 0).getTime();
const noneHidden = { categories: [], hosts: [], projects: [] };

function sections(items: Item[], overrides: Partial<SectionsInput> = {}) {
  return sidebarSections({ items, hidden: noneHidden, levels: [], now, recent: { window: "24h", limit: 5 }, ...overrides });
}

const keys = (list: readonly Item[]) => list.map((entry) => entry.key);
const treeKeys = (nodes: readonly TreeNode[]): string[] =>
  nodes.flatMap((node) => (node.kind === "item" ? [node.item.key] : treeKeys(node.children)));

describe("sidebar sections", () => {
  const items = [
    item("h1:old-pin", { pinned: true, time: now - 100 * HOUR }),
    item("h1:new-pin", { pinned: true, time: now - HOUR }),
    item("h1:a", { time: now - 2 * HOUR }),
    item("h2:b", { time: now - 30 * 60_000 }),
    item("h2:stale", { time: now - 30 * HOUR }),
  ];

  it("splits pinned, recent and the full tree", () => {
    const result = sections(items);
    expect(keys(result.pinned)).toEqual(["h1:new-pin", "h1:old-pin"]);
    // 最近不含置顶，也不含窗口外的。
    expect(keys(result.recent)).toEqual(["h2:b", "h1:a"]);
    expect(result.recentTotal).toBe(2);
    // 树形是全量：置顶和最近里的工作区照常出现。
    expect(treeKeys(result.tree).sort()).toEqual(keys(items).sort());
  });

  it("keeps pinned workspaces out of the filters while recent and the tree follow them", () => {
    const result = sections(items, { hidden: { ...noneHidden, hosts: ["h1"] } });
    expect(keys(result.pinned)).toEqual(["h1:new-pin", "h1:old-pin"]);
    expect(keys(result.recent)).toEqual(["h2:b"]);
    expect(treeKeys(result.tree).sort()).toEqual(["h2:b", "h2:stale"]);
  });

  it("includes the window's start and leaves out what is older or has no time", () => {
    const edge = [item("h:in", { time: now - 12 * HOUR }), item("h:out", { time: now - 12 * HOUR - 1 }), item("h:unknown", { time: 0 })];
    expect(keys(sections(edge, { recent: { window: "12h", limit: 5 } }).recent)).toEqual(["h:in"]);
    expect(keys(sections(edge, { recent: { window: "48h", limit: 5 } }).recent)).toEqual(["h:in", "h:out"]);
  });

  it("starts today at local midnight", () => {
    const edge = [item("h:after", { time: midnight }), item("h:before", { time: midnight - 1 })];
    expect(keys(sections(edge, { recent: { window: "today", limit: 5 } }).recent)).toEqual(["h:after"]);
  });

  it("is empty when the window is off", () => {
    const result = sections(items, { recent: { window: "off", limit: 5 } });
    expect(result.recent).toEqual([]);
    expect(result.recentTotal).toBe(0);
  });

  it("returns the first N recent workspaces and the total", () => {
    const many = Array.from({ length: 7 }, (_, index) => item(`h:${index}`, { time: now - index * 60_000 }));
    const result = sections(many, { recent: { window: "24h", limit: 3 } });
    expect(keys(result.recent)).toEqual(["h:0", "h:1", "h:2"]);
    expect(result.recentTotal).toBe(7);
    expect(sections(many, { recent: { window: "24h", limit: Number.POSITIVE_INFINITY } }).recent).toHaveLength(7);
  });

  it("合并项目只收集该行可见目标，保留同机器的不同项目和空项目", () => {
    const items = [item("a:one"), item("a:two"), item("a:three", { projectId: "fork" }), item("hidden:four")];
    const opts = {
      levels: ["project"] as const,
      hidden: { ...noneHidden, hosts: ["hidden"] },
      treeOptions: { emptyProjects: ["b", "hidden"].map((hostId) => ({
        hostId, projectId: "empty", projectKey: items[0].projectKey, categoryId: items[0].categoryId,
      })) },
    };
    const a = [{ hostId: "a", projectId: "p" }, { hostId: "a", projectId: "fork" }];
    const b = [{ hostId: "b", projectId: "empty" }];
    expect(sections(items, opts).tree).toMatchObject([{ count: 3, targets: [...a, ...b] }]);
    expect(sections(items, { ...opts, levels: ["host", "project"] }).tree).toMatchObject([
      { value: "a", children: [{ targets: a }] }, { value: "b", children: [{ targets: b }] },
    ]);
  });

  it("shows an empty project under its configured category and respects the project and machine filters", () => {
    const blank = { hostId: "h1", projectId: "new", projectKey: "empty", categoryId: "work" };
    const opts = {
      levels: ["category", "project"] as const,
      treeOptions: { emptyProjects: [blank], groupOrder: { category: ["work", "personal"] } },
    };
    const active = item("h2:active", { projectKey: "ongoing", categoryId: "personal", time: now });
    const shown = sections([active], opts);
    expect(shown.tree).toMatchObject([
      { value: "work", count: 0, children: [{ value: "empty", count: 0, targets: [{ hostId: "h1", projectId: "new" }] }] },
      { value: "personal", children: [{ value: "ongoing", count: 1 }] },
    ]);
    expect(keys(shown.recent)).toEqual(["h2:active"]);
    expect(sections([active], { ...opts, hidden: { ...noneHidden, hosts: ["h1"] } }).tree).toMatchObject([{ value: "personal" }]);
    expect(sections([active], { ...opts, hidden: { ...noneHidden, projects: ["empty"] } }).tree).toMatchObject([{ value: "personal" }]);
    expect(sections([active], { ...opts, levels: ["host"] }).tree).toMatchObject([{ value: "h2" }]);
  });
});

describe("hidden filters", () => {
  const items = [
    item("h1:a", { projectKey: "p1", categoryId: "work" }),
    item("h1:b", { projectKey: "p2", categoryId: "fun" }),
    item("h2:c", { projectKey: "p1", categoryId: "work" }),
    item("h2:d", { projectKey: "p3", categoryId: "fun" }),
  ];

  it("shows everything when nothing is hidden, so new values start visible", () => {
    expect(keys(applyFilters(items, noneHidden))).toEqual(keys(items));
  });

  it("hides a workspace whose category, machine or project is hidden", () => {
    expect(keys(applyFilters(items, { ...noneHidden, categories: ["fun"] }))).toEqual(["h1:a", "h2:c"]);
    expect(keys(applyFilters(items, { ...noneHidden, hosts: ["h2"], projects: ["p2"] }))).toEqual(["h1:a"]);
  });

  it("counts each option as if it were shown, with the other dimensions' hiding applied", () => {
    const counts = filterCounts(items, { ...noneHidden, hosts: ["h2"], categories: ["fun"] });
    // 机器维度不计自己的隐藏：h2 被隐藏，但勾回来会显示 1 个（fun 仍隐藏）。
    expect(counts.hosts.get("h1")).toBe(1);
    expect(counts.hosts.get("h2")).toBe(1);
    // 分类维度只受机器隐藏影响。
    expect(counts.categories.get("work")).toBe(1);
    expect(counts.categories.get("fun")).toBe(1);
    expect(counts.projects.get("p1")).toBe(1);
    expect(counts.projects.has("p3")).toBe(false);
  });
});
