// 侧边栏的三个悬浮菜单：顶部显示菜单、工作区菜单、项目分组菜单（design.md 2026-12-04 第 5、6、14 条）。
// 项目分类选择器作为工作区菜单和分组菜单的二级。
import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useTranslation, type PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import type { ProjectInfo } from "../../shared/sidebar/assemble";
import { presets, type Hidden, type ViewSettings } from "../../shared/sidebar/settings";
import { filterCounts, UNCATEGORIZED, type GroupNode, type Item } from "../../shared/sidebar/tree";
import { messages, type Translate } from "../i18n";
import { FloatingMenu, type MenuEntry, type Rect, type RootEntry } from "./floating-menu";
import type { Atlas } from "./use-atlas";

interface MenuBase {
  theme: PluginTheme;
  compact: boolean;
  anchor: Rect;
  atlas: Atlas;
  openSettings: () => void;
  onClose: () => void;
}

function describeClassification(t: Translate, project: ProjectInfo, atlas: Atlas): string {
  const { classification } = project;
  if (classification.via === "manual") return t("sidebar.picker.viaManual");
  if (classification.via === "rule") {
    const index = atlas.library.rules.findIndex((rule) => rule.id === classification.ruleId);
    return t("sidebar.picker.viaRule", { index: index + 1 });
  }
  return t("sidebar.picker.viaNone");
}

// 设置或清除项目的手动分类，作为二级菜单。
function useCategorySubmenu(atlas: Atlas, projectKey: string, label: string, openSettings: () => void): RootEntry | null {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const project = atlas.projects.get(projectKey);
  if (!project) return null;
  const settings = atlas.librarySettings;
  const manual = atlas.library.manual[project.key];
  const current = atlas.library.categories.find((category) => category.id === project.classification.categoryId);
  const choose = async (categoryId: string | null) => {
    if (settings.status !== "ready") return;
    const next = { ...settings.values.manual };
    if (categoryId) next[project.key] = categoryId;
    else delete next[project.key];
    const saved = await settings.save({ ...settings.values, manual: next }, settings.revision);
    if (!saved) toast.error(t("sidebar.picker.saveFailed"));
  };
  const entries: MenuEntry[] = [
    {
      type: "note",
      key: "via",
      text: describeClassification(t, project, atlas) + (project.facts.remote ? `\n${project.facts.remote}` : ""),
    },
  ];
  if (atlas.library.categories.length === 0) {
    entries.push({ type: "item", key: "settings", label: t("sidebar.picker.addInSettings"), onSelect: openSettings });
  } else {
    entries.push({ type: "item", key: "rules", label: t("sidebar.picker.followRules"), checked: !manual, onSelect: () => void choose(null) });
    entries.push({ type: "separator", key: "separator" });
    for (const category of atlas.library.categories) {
      entries.push({
        type: "item",
        key: category.id,
        label: `${category.emoji ? `${category.emoji} ` : ""}${category.name}`,
        checked: manual === category.id,
        onSelect: () => void choose(category.id),
      });
    }
  }
  return { type: "submenu", key: "category", label, icon: "Tag", value: current?.name ?? t("sidebar.uncategorized"), entries };
}

// 单个工作区的操作，手机和桌面相同。
export function WorkspaceMenu({ item, onOpen, ...base }: MenuBase & { item: Item; onOpen: (item: Item) => void }) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const category = useCategorySubmenu(base.atlas, item.projectKey, t("sidebar.menu.setCategory"), base.openSettings);
  const api = () => getPaseoClient(item.hostId);
  const report = (action: string) => (error: unknown) =>
    toast.error(t("sidebar.menu.failure", { action, error: error instanceof Error ? error.message : String(error) }));

  const entries: RootEntry[] = [
    { type: "item", key: "open", icon: "SquareArrowUpRight", label: t("sidebar.menu.open"), onSelect: () => onOpen(item) },
    {
      type: "item",
      key: "pin",
      icon: item.pinned ? "PinOff" : "Pin",
      label: t(item.pinned ? "sidebar.menu.unpin" : "sidebar.menu.pin"),
      onSelect: () => void api().workspaces.ref(item.workspaceId).setPinned(!item.pinned).catch(report(t("sidebar.menu.pinFailed"))),
    },
    {
      type: "item",
      key: "path",
      icon: "Copy",
      label: t("sidebar.menu.copyPath"),
      onSelect: () => void copyText(item.directory).catch(report(t("sidebar.menu.copyFailed"))),
    },
  ];
  const branch = item.branch;
  if (branch) {
    entries.push({
      type: "item",
      key: "branch",
      icon: "GitBranch",
      label: t("sidebar.menu.copyBranch"),
      onSelect: () => void copyText(branch).catch(report(t("sidebar.menu.copyFailed"))),
    });
  }
  if (category) entries.push(category);
  entries.push({ type: "separator", key: "separator" });
  // 归档要点两次：第一次只把这一行换成「确认归档」。
  entries.push(
    confirming
      ? {
          type: "item",
          key: "confirm-archive",
          icon: "Archive",
          danger: true,
          label: t("sidebar.menu.confirmArchive"),
          onSelect: () => {
            const failed = report(t("sidebar.menu.archiveFailed"));
            // daemon 拒绝归档时写在结果里，不抛错。
            void api().workspaces.archive(item.workspaceId).then((result) => {
              if (result.error || !result.archivedAt) failed(new Error(result.error ?? t("sidebar.menu.notArchived")));
            }, failed);
          },
        }
      : { type: "item", key: "archive", icon: "Archive", label: t("sidebar.menu.archive"), keepOpen: true, onSelect: () => setConfirming(true) },
  );
  return <FloatingMenu {...base} label={t("sidebar.row.actions", { title: item.title })} entries={entries} />;
}

// 项目分组：在这个项目里新建工作区、设置分类。
export function GroupMenu({
  node,
  title,
  openProject,
  ...base
}: MenuBase & { node: GroupNode; title: string; openProject: PluginSidebarViewProps["navigation"]["openProject"] }) {
  const { t } = useTranslation(messages);
  const category = useCategorySubmenu(base.atlas, node.value, t("sidebar.menu.setGroupCategory"), base.openSettings);
  const entries: RootEntry[] = [];
  // 按机器分组时在这台机器上新建，否则在这个项目最近用过的机器上。
  const host = node.scope.host;
  let target: Item | undefined;
  for (const item of base.atlas.items) {
    if (item.projectKey !== node.value || (host && item.hostId !== host)) continue;
    if (!target || item.time > target.time) target = item;
  }
  const ref = target ? base.atlas.projectRefs.get(`${target.hostId}:${target.projectId}`) : undefined;
  if (target && ref) {
    entries.push({ type: "item", key: "new", icon: "Plus", label: t("sidebar.newWorkspaceOn", { host: target.hostLabel }), onSelect: () => openProject(ref) });
  }
  if (category) entries.push(category);
  return <FloatingMenu {...base} label={t("sidebar.row.actions", { title })} entries={entries} />;
}

interface FilterOption {
  value: string;
  label: string;
  detail?: string;
}

// 顶部的显示菜单：分组方式、三个维度的过滤、更多设置。
export function TopMenu({
  prefs,
  updatePrefs,
  ...base
}: MenuBase & { prefs: ViewSettings; updatePrefs: (change: (current: ViewSettings) => ViewSettings) => void }) {
  const { t } = useTranslation(messages);
  const { atlas, openSettings } = base;
  const hidden = prefs.hidden;
  const counts = useMemo(() => filterCounts(atlas.items, hidden), [atlas.items, hidden]);

  const setHidden = (dimension: keyof Hidden, values: string[]) =>
    updatePrefs((current) => ({ ...current, hidden: { ...current.hidden, [dimension]: values } }));

  // 过滤存「隐藏了哪些」：勾上表示显示。
  const filter = (dimension: keyof Hidden, label: string, options: FilterOption[]): RootEntry => {
    const hiddenSet = new Set(hidden[dimension]);
    const anyHidden = options.some((option) => hiddenSet.has(option.value));
    const entries: MenuEntry[] = [
      {
        type: "item",
        key: "all",
        label: t(anyHidden ? "sidebar.view.selectAll" : "sidebar.view.deselectAll"),
        keepOpen: true,
        onSelect: () => setHidden(dimension, anyHidden ? [] : options.map((option) => option.value)),
      },
      { type: "separator", key: "separator" },
      ...options.map(
        (option): MenuEntry => ({
          type: "item",
          key: option.value,
          label: option.label,
          detail: [option.detail, String(counts[dimension].get(option.value) ?? 0)].filter(Boolean).join(" · "),
          checked: !hiddenSet.has(option.value),
          keepOpen: true,
          onSelect: () =>
            setHidden(
              dimension,
              hiddenSet.has(option.value) ? hidden[dimension].filter((value) => value !== option.value) : [...hidden[dimension], option.value],
            ),
        }),
      ),
    ];
    return { type: "submenu", key: dimension, label, entries };
  };

  const categories: RootEntry =
    atlas.library.categories.length === 0
      ? {
          type: "submenu",
          key: "categories",
          label: t("sidebar.view.categories"),
          entries: [{ type: "item", key: "settings", label: t("sidebar.picker.addInSettings"), onSelect: openSettings }],
        }
      : filter("categories", t("sidebar.view.categories"), [
          ...atlas.library.categories.map((category) => ({
            value: category.id,
            label: `${category.emoji ? `${category.emoji} ` : ""}${category.name}`,
          })),
          { value: UNCATEGORIZED, label: t("sidebar.uncategorized") },
        ]);

  const projects = [...atlas.projects.values()].sort((a, b) => a.name.localeCompare(b.name));
  // 不同机器上可能有同名项目（没有共同 remote 的仓库按机器分开），同名的在行尾标出所在机器。
  const nameCounts = new Map<string, number>();
  for (const project of projects) nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1);
  const projectHosts = new Map<string, Set<string>>();
  for (const item of atlas.items) {
    const hosts = projectHosts.get(item.projectKey) ?? new Set<string>();
    hosts.add(item.hostLabel);
    projectHosts.set(item.projectKey, hosts);
  }
  const projectDetail = (key: string, name: string) =>
    (nameCounts.get(name) ?? 0) > 1 ? [...(projectHosts.get(key) ?? [])].join(" / ") || undefined : undefined;

  const entries: RootEntry[] = [
    {
      type: "submenu",
      key: "preset",
      label: t("sidebar.view.grouping"),
      value: t(`sidebar.preset.${prefs.preset}`),
      entries: presets.map((preset) => ({
        type: "item",
        key: preset,
        label: t(`sidebar.preset.${preset}`),
        checked: preset === prefs.preset,
        onSelect: () => updatePrefs((current) => ({ ...current, preset })),
      })),
    },
    { type: "separator", key: "separator-filters" },
    categories,
    filter(
      "hosts",
      t("sidebar.view.hosts"),
      atlas.hosts.map((host) => ({ value: host.id, label: host.label, detail: host.online ? undefined : t("sidebar.view.offline") })),
    ),
    filter(
      "projects",
      t("sidebar.view.projects"),
      projects.map((project) => ({ value: project.key, label: project.name, detail: projectDetail(project.key, project.name) })),
    ),
    { type: "separator", key: "separator-settings" },
    { type: "item", key: "settings", label: t("sidebar.view.moreSettings"), onSelect: openSettings },
  ];
  return <FloatingMenu {...base} label={t("sidebar.view.menu")} entries={entries} />;
}
