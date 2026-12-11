import { useSettings, useTranslation, type PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, ScrollView, Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { DEFAULT_PREFERENCES, preferences } from "../../shared/preferences";
import { sidebarSections } from "../../shared/sidebar/sections";
import { view, type Block, type Category, type ViewSettings } from "../../shared/sidebar/settings";
import { flatten, groupsHolding, presetLevels, UNCATEGORIZED, type GroupNode, type Item, type ProjectTarget, type TreeNode, type TreeRow } from "../../shared/sidebar/tree";
import { messages, type Translate } from "../i18n";
import { sidebarColors, type SidebarColors } from "../look/colors";
import type { DescriptorStore } from "./descriptors";
import { measureAnchor, type PressState, type Rect } from "./floating-menu";
import { CATEGORY_HEX, projectTile } from "./look";
import { GroupMenu, TopMenu, WorkspaceMenu } from "./menus";
import { ProjectDeleteDialog } from "./project-delete-dialog";
import { BlockHeader, GroupRow, INDENT, QuietButton, WorkspaceRow, type GroupLabel } from "./rows";
import { useAtlas, type Atlas } from "./use-atlas";

const DEFAULT_VIEW: ViewSettings = view.schema.parse({});
const SCROLL_SETTLE_MS = 700;
// Below the schema's limit of 2000, keeping the most recently collapsed groups.
const MAX_COLLAPSED = 1500;

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

// Device preferences: applied at once, saved shortly after.
function useViewPreferences(): [ViewSettings, (change: (current: ViewSettings) => ViewSettings) => void] {
  const settings = useSettings(view);
  const [local, setLocal] = useState<ViewSettings | null>(null);
  const saved = settings.status === "ready" ? settings.values : null;
  const current = local ?? saved ?? DEFAULT_VIEW;
  const revision = settings.status === "ready" ? settings.revision : null;
  // Read at save time: a save changes the revision, which must not trigger another save.
  const latest = useRef({ save: settings.save, revision });
  latest.current = { save: settings.save, revision };
  const written = useRef<ViewSettings | null>(null);
  const ready = revision !== null;
  useEffect(() => {
    if (!local || !ready || local === written.current) return;
    const timer = setTimeout(() => {
      const { save, revision: base } = latest.current;
      if (base === null) return;
      written.current = local;
      void save(local, base);
    }, 300);
    return () => clearTimeout(timer);
  }, [local, ready]);
  // Before the saved preferences load, a change would build on defaults and overwrite them, so it waits.
  const update = useCallback(
    (change: (value: ViewSettings) => ViewSettings) =>
      setLocal((previous) => {
        const base = previous ?? saved;
        return base ? change(base) : previous;
      }),
    [saved],
  );
  return [current, update];
}

// While the pointer rests on the list or it scrolls, rows keep their places; they re-sort once it leaves or stops.
function useFrozenOrder(items: readonly Item[]) {
  const [frozen, setFrozen] = useState(false);
  const hovering = useRef(false);
  const scrolling = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const times = useRef<Map<string, number> | null>(null);
  const refresh = useCallback(() => setFrozen(hovering.current || scrolling.current), []);
  useEffect(() => () => clearTimeout(settle.current), []);
  if (frozen && !times.current) times.current = new Map(items.map((item) => [item.key, item.time]));
  if (!frozen) times.current = null;
  const snapshot = times.current;
  const sorted = useMemo(
    () => (snapshot ? items.map((item) => ({ ...item, time: snapshot.get(item.key) ?? item.time })) : items),
    [items, snapshot],
  );
  return {
    items: sorted,
    hoverIn: useCallback(() => {
      hovering.current = true;
      refresh();
    }, [refresh]),
    hoverOut: useCallback(() => {
      hovering.current = false;
      refresh();
    }, [refresh]),
    onScroll: useCallback(() => {
      if (!scrolling.current) {
        scrolling.current = true;
        refresh();
      }
      clearTimeout(settle.current);
      settle.current = setTimeout(() => {
        scrolling.current = false;
        refresh();
      }, SCROLL_SETTLE_MS);
    }, [refresh]),
  };
}

function groupLabel(node: GroupNode, atlas: Atlas, categories: ReadonlyMap<string, Category>, colors: SidebarColors, t: Translate): GroupLabel {
  if (node.level === "category") {
    const category = categories.get(node.value);
    if (!category) return { title: t("sidebar.uncategorized"), visual: { kind: "dot", color: colors.faint } };
    return {
      title: category.name,
      visual: category.emoji ? { kind: "emoji", emoji: category.emoji } : { kind: "dot", color: CATEGORY_HEX[category.color] },
    };
  }
  if (node.level === "host") {
    const host = atlas.hostMap.get(node.value);
    const offline = host ? !host.online : false;
    return { title: host?.label ?? node.value, visual: { kind: "icon", name: offline ? "MonitorOff" : "Monitor" }, offline };
  }
  const project = atlas.projects.get(node.value);
  const name = project?.name ?? node.value;
  const category = project?.categoryId ? categories.get(project.categoryId) : undefined;
  return { title: name, visual: { kind: "tile", tile: projectTile(name, node.value, category) } };
}

// 顶部的图标按钮。自己的 hover 只改自己的样式，可以直接用 Pressable 的 hovered（hover.md）。
function HeaderButton({
  icon,
  label,
  active,
  disabled,
  compact,
  colors,
  buttonRef,
  onPress,
}: {
  icon: string;
  label: string;
  active?: boolean;
  disabled?: boolean;
  compact: boolean;
  colors: SidebarColors;
  buttonRef?: RefObject<View | null>;
  onPress: () => void;
}) {
  const size = compact ? 36 : 26;
  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled, expanded: active }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={(state) => ({
        width: size,
        height: size,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : 1,
        backgroundColor: active || state.pressed || (state as PressState).hovered ? colors.hoverFill : undefined,
      })}
    >
      {(state) => (
        <Icon name={icon} size={compact ? 18 : 15} color={active || (state as PressState).hovered ? colors.title : colors.meta} />
      )}
    </Pressable>
  );
}

// 直接装工作区的分组展开后最多先列几个，其余点「显示全部」。
const GROUP_LIMIT = 5;

type MenuState =
  | { kind: "top"; anchor: Rect }
  | { kind: "workspace"; item: Item; anchor: Rect }
  | { kind: "group"; id: string; anchor: Rect; createOnly?: boolean };

// 树里所有可折叠分组的 ID，包括折叠组内部的层级。
function groupIds(nodes: readonly TreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind !== "group" || node.children.length === 0) continue;
    out.push(node.id);
    groupIds(node.children, out);
  }
  return out;
}

export function Sidebar({
  theme,
  layout,
  active,
  navigation,
  store,
  openSettings,
}: PluginSidebarViewProps & { store: DescriptorStore; openSettings: (tab: "sidebar" | "categories") => void }) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const [prefs, updatePrefs] = useViewPreferences();
  const levels = presetLevels[prefs.preset];
  const atlas = useAtlas(store, prefs.showAllProjects && levels.includes("project"));
  const toast = useToast();
  const now = useNow();
  const colors = useMemo(() => sidebarColors(theme), [theme]);
  const hostPreferences = useSettings(preferences);
  const display = hostPreferences.status === "ready" ? hostPreferences.values.sidebar : DEFAULT_PREFERENCES.sidebar;
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<(ProjectTarget & { projectName: string; hostLabel: string }) | null>(null);
  const menuButton = useRef<View>(null);
  const order = useFrozenOrder(atlas.items);

  const hidden = prefs.hidden;
  const multiHost = atlas.hosts.length > 1;
  const categories = useMemo(() => new Map(atlas.library.categories.map((category) => [category.id, category])), [atlas.library.categories]);
  const treeOptions = useMemo(() => ({
    emptyProjects: atlas.emptyProjects,
    offlineHosts: atlas.hosts.filter((host) => !host.online).map((host) => host.id),
    groupOrder: {
      host: atlas.hosts.map((host) => host.id),
      category: [...categories.keys(), UNCATEGORIZED],
    },
  }), [atlas.emptyProjects, atlas.hosts, categories]);

  const sections = useMemo(
    () =>
      sidebarSections({
        items: order.items,
        hidden,
        levels,
        treeOptions,
        now,
        recent: { window: display.recentWindow, limit: recentExpanded ? Number.POSITIVE_INFINITY : display.recentLimit },
      }),
    [order.items, hidden, levels, treeOptions, now, display.recentWindow, display.recentLimit, recentExpanded],
  );

  const tree = sections.tree;

  const collapsed = useMemo(() => new Set(prefs.collapsed), [prefs.collapsed]);
  // 展开了「显示全部」的分组；只在本次会话里记住。
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroupLimit = useCallback(
    (id: string) =>
      setExpandedGroups((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const rows = useMemo(() => flatten(tree, collapsed, expandedGroups, GROUP_LIMIT), [tree, collapsed, expandedGroups]);
  const foldable = useMemo(() => groupIds(tree), [tree]);
  const allFolded = foldable.length > 0 && foldable.every((id) => collapsed.has(id));

  const toggleGroup = useCallback(
    (id: string) =>
      updatePrefs((current) => ({
        ...current,
        collapsed: current.collapsed.includes(id) ? current.collapsed.filter((entry) => entry !== id) : [...current.collapsed, id].slice(-MAX_COLLAPSED),
      })),
    [updatePrefs],
  );
  // 全部展开 / 收起只作用于树形里的分组；不在当前树里的折叠记录原样保留。
  const toggleAll = () =>
    updatePrefs((current) => {
      const ids = new Set(foldable);
      const rest = current.collapsed.filter((id) => !ids.has(id));
      const folded = foldable.every((id) => current.collapsed.includes(id));
      return { ...current, collapsed: folded ? rest : [...rest, ...foldable].slice(-MAX_COLLAPSED) };
    });
  const toggleBlock = useCallback(
    (block: Block) =>
      updatePrefs((current) => ({
        ...current,
        collapsedBlocks: current.collapsedBlocks.includes(block) ? current.collapsedBlocks.filter((entry) => entry !== block) : [...current.collapsedBlocks, block],
      })),
    [updatePrefs],
  );
  const clearFilters = () => updatePrefs((current) => ({ ...current, hidden: { categories: [], hosts: [], projects: [] } }));

  const open = useCallback(
    (item: Item) => {
      const ref = atlas.refs.get(item.key);
      if (ref) navigation.openWorkspace(ref);
      else toast.show(t("sidebar.syncing"));
    },
    [atlas.refs, navigation, toast, t],
  );
  const onWorkspaceMenu = useCallback((item: Item, anchor: Rect) => setMenu({ kind: "workspace", item, anchor }), []);
  const onGroupMenu = useCallback(
    (node: GroupNode, anchor: Rect, createOnly = false) => setMenu({ kind: "group", id: node.id, anchor, createOnly }),
    [],
  );
  const onAddWorkspace = useCallback((target: ProjectTarget) => {
    const ref = atlas.projectRefs.get(`${target.hostId}:${target.projectId}`);
    if (ref) navigation.openProject(ref);
    else toast.show(t("sidebar.syncing"));
  }, [atlas.projectRefs, navigation, t, toast]);
  const openTopMenu = () => measureAnchor(menuButton.current, (anchor) => setMenu({ kind: "top", anchor }));
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeDeleteDialog = useCallback(() => setDeleteTarget(null), []);

  const activeKey = active.workspace ? `${active.workspace.hostId}:${active.workspace.id}` : null;
  const activeGroups = useMemo(() => groupsHolding(tree, activeKey), [tree, activeKey]);
  const menuKey = menu?.kind === "workspace" ? menu.item.key : menu?.kind === "group" ? menu.id : null;

  const menuGroup = menu?.kind === "group" ? rows.find((row): row is GroupNode => row.kind === "group" && row.id === menu.id) : undefined;

  useEffect(() => {
    if (menu?.kind === "group" && !menuGroup) setMenu(null);
  }, [menu, menuGroup]);

  const workspaceRow = (item: Item, depth: number, showHost: boolean, showProject: boolean, key = item.key) => (
    <WorkspaceRow
      key={key}
      item={item}
      depth={depth}
      showHost={showHost}
      showProject={showProject}
      tile={showProject ? projectTile(item.projectName, item.projectKey, categories.get(item.categoryId)) : null}
      fields={display.fields}
      statusIcons={display.statusIcons}
      active={item.key === activeKey}
      menuOpen={menuKey === item.key}
      compact={compact}
      theme={theme}
      colors={colors}
      now={now}
      onOpen={open}
      onMenu={onWorkspaceMenu}
    />
  );

  // 树形里已由分组体现的机器、项目名不再写在行上。
  const treeShowsHost = multiHost && !levels.includes("host");
  const treeShowsProject = !levels.includes("project");
  const renderTreeRow = (row: TreeRow) =>
    row.kind === "more" ? (
      <QuietButton
        key={`${row.groupId}/more`}
        label={row.expanded ? t("sidebar.showLess") : t("sidebar.showAll", { count: row.total })}
        indent={row.depth * INDENT}
        compact={compact}
        colors={colors}
        onPress={() => toggleGroupLimit(row.groupId)}
      />
    ) : row.kind === "group" ? (
      <GroupRow
        key={row.id}
        node={row}
        label={groupLabel(row, atlas, categories, colors, t)}
        collapsed={collapsed.has(row.id)}
        holdsActive={activeGroups.has(row.id)}
        menuOpen={menuKey === row.id}
        compact={compact}
        theme={theme}
        colors={colors}
        now={now}
        statusIcons={display.statusIcons}
        onToggle={toggleGroup}
        onMenu={row.level === "project" ? onGroupMenu : undefined}
        onAdd={row.level === "project" && row.scope.host ? onAddWorkspace : undefined}
      />
    ) : (
      workspaceRow(row.item, row.depth, treeShowsHost, treeShowsProject)
    );

  const visibleBlocks: Block[] = [];
  if (sections.pinned.length > 0) visibleBlocks.push("pinned");
  if (sections.recentTotal > 0) visibleBlocks.push("recent");
  if (tree.length > 0) visibleBlocks.push("all");
  const blockCount: Record<Block, number> = {
    pinned: sections.pinned.length,
    recent: sections.recentTotal,
    all: tree.reduce((sum, node) => sum + (node.kind === "group" ? node.count : 1), 0),
  };
  const block = (id: Block, content: ReactNode) => {
    const folded = prefs.collapsedBlocks.includes(id);
    return (
      <View key={id}>
        <BlockHeader
          block={id}
          title={t(`sidebar.blocks.${id}`)}
          count={blockCount[id]}
          collapsed={folded}
          first={visibleBlocks[0] === id}
          compact={compact}
          colors={colors}
          onToggle={toggleBlock}
        />
        {folded ? null : content}
      </View>
    );
  };

  const nothing = sections.pinned.length === 0 && tree.length === 0;
  const empty = !nothing ? null : atlas.items.length === 0 ? (atlas.loading ? t("sidebar.loading") : t("sidebar.noWorkspaces")) : t("sidebar.noMatches");
  const anyHidden = hidden.categories.length + hidden.hosts.length + hidden.projects.length > 0;
  const menuBase = { theme, compact, atlas, openSettings, onClose: closeMenu };

  // 不设背景色：透出宿主侧边栏自己的颜色（主题里 sidebar 与画布 surface0 不同色）。
  return (
    <View style={{ flex: 1 }}>
      <View style={{ height: compact ? 48 : 40, paddingLeft: 14, paddingRight: 8, flexDirection: "row", alignItems: "center", gap: 2 }}>
        <Text numberOfLines={1} style={{ flex: 1, color: colors.title, fontSize: compact ? 15 : 13, fontWeight: "600" }}>
          {t("sidebar.header")}
        </Text>
        <HeaderButton
          icon={allFolded ? "ChevronsUpDown" : "ChevronsDownUp"}
          label={t(allFolded ? "sidebar.expandAll" : "sidebar.collapseAll")}
          disabled={foldable.length === 0}
          compact={compact}
          colors={colors}
          onPress={toggleAll}
        />
        <HeaderButton
          icon="SlidersHorizontal"
          label={t("sidebar.view.menu")}
          active={menu?.kind === "top"}
          compact={compact}
          colors={colors}
          buttonRef={menuButton}
          onPress={openTopMenu}
        />
      </View>
      {/* A plain View tracks hover: rows inside are Pressables, which would fight a Pressable's hover state. */}
      <View style={{ flex: 1, position: "relative" }} onPointerEnter={order.hoverIn} onPointerLeave={order.hoverOut}>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: 24 }}
          onScroll={order.onScroll as (event: NativeSyntheticEvent<NativeScrollEvent>) => void}
          scrollEventThrottle={100}
          keyboardShouldPersistTaps="handled"
        >
          {levels.includes("category") && atlas.library.categories.length === 0 && atlas.librarySettings.status === "ready" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => openSettings("categories")}
              style={(state) => ({
                marginHorizontal: 12,
                marginVertical: 6,
                padding: 10,
                borderRadius: 8,
                backgroundColor: state.pressed || (state as PressState).hovered ? colors.selectedFill : colors.hoverFill,
              })}
            >
              <Text style={{ color: colors.meta, fontSize: 12, lineHeight: 17 }}>{t("sidebar.noCategories")}</Text>
            </Pressable>
          ) : null}
          {empty ? (
            <View style={{ paddingHorizontal: 8, paddingVertical: 12, gap: 4 }}>
              <Text style={{ color: colors.meta, fontSize: 13, paddingHorizontal: 14 }}>{empty}</Text>
              {atlas.items.length > 0 && anyHidden ? (
                <QuietButton label={t("sidebar.clearFilters")} indent={0} compact={compact} colors={colors} onPress={clearFilters} />
              ) : null}
            </View>
          ) : (
            <>
              {sections.pinned.length > 0 ? block("pinned", sections.pinned.map((item) => workspaceRow(item, 0, multiHost, true))) : null}
              {sections.recentTotal > 0
                ? block(
                    "recent",
                    <>
                      {sections.recent.map((item) => workspaceRow(item, 0, multiHost, true))}
                      {sections.recentTotal > display.recentLimit ? (
                        <QuietButton
                          label={recentExpanded ? t("sidebar.showLess") : t("sidebar.showAll", { count: sections.recentTotal })}
                          indent={24}
                          compact={compact}
                          colors={colors}
                          onPress={() => setRecentExpanded((expanded) => !expanded)}
                        />
                      ) : null}
                    </>,
                  )
                : null}
              {tree.length > 0 ? block("all", rows.map(renderTreeRow)) : null}
            </>
          )}
        </ScrollView>
      </View>

      {menu?.kind === "top" ? <TopMenu {...menuBase} anchor={menu.anchor} prefs={prefs} updatePrefs={updatePrefs} /> : null}
      {menu?.kind === "workspace" ? (
        <WorkspaceMenu
          key={menu.item.key}
          {...menuBase}
          anchor={menu.anchor}
          // 菜单开着时工作区可能变了（如置顶），取最新的。
          item={atlas.items.find((item) => item.key === menu.item.key) ?? menu.item}
          onOpen={open}
        />
      ) : null}
      {menu?.kind === "group" && menuGroup ? (
        <GroupMenu key={menuGroup.id} {...menuBase} anchor={menu.anchor} node={menuGroup} createOnly={menu.createOnly} onCreate={onAddWorkspace} onDeleteCommandCopied={setDeleteTarget} />
      ) : null}
      {deleteTarget ? (
        <ProjectDeleteDialog theme={theme} colors={colors} target={deleteTarget} items={atlas.items} openTerminal={navigation.openTerminal} onClose={closeDeleteDialog} />
      ) : null}
    </View>
  );
}
