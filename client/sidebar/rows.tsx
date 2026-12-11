// Rows follow Paseo's hover pattern (reference/paseo/docs/hover.md): hover is tracked on a plain View with
// pointerenter/pointerleave, press lives on a separate inner Pressable, hover-revealed controls are always mounted
// and only change opacity, and nested controls stop their press from reaching the row.
// 视觉为方案 A「原版精修」（design.md 2026-12-04 第 13、15、16 条）：尺寸对齐 Paseo 原生侧边栏（标题 14 / 元信息 12、
// 圆角 8 的 hover 底），手机行更高、三点常显。
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Animated, Easing, Platform, Pressable, Text, View, type GestureResponderEvent } from "react-native";
import type { SidebarPreferences } from "../../shared/preferences";
import type { Block } from "../../shared/sidebar/settings";
import type { GroupNode, Item, ProjectTarget, Status } from "../../shared/sidebar/tree";
import { tileColors, type SidebarColors } from "../look/colors";
import { messages } from "../i18n";
import { measureAnchor, type PressState, type Rect } from "./floating-menu";
import { shortTime, statusColor, type Tile } from "./look";

export type GroupVisual = { kind: "tile"; tile: Tile } | { kind: "emoji"; emoji: string } | { kind: "dot"; color: string } | { kind: "icon"; name: string };

export interface GroupLabel {
  title: string;
  visual: GroupVisual;
  offline?: boolean;
}

export const INDENT = 14;
const STATUS_ICON = 12;
const STATUS_DOT = 4; // 折叠分组上的状态用小圆点，图标只用在工作区行的第二行
const TILE = 16;
const ROW_INSET = 6; // 行底色与侧边栏边缘的距离

const BLOCK_ICONS: Record<Block, string> = { pinned: "Pin", recent: "Clock", all: "ListTree" };

function Dot({ color, size }: { color: string; size: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

// 状态只用图标表示，颜色取 statusColor；文字只进无障碍标签。
const STATUS_ICONS: Record<Status, string> = {
  running: "LoaderCircle",
  needs_input: "MessageCircleQuestionMark",
  attention: "Eye",
  failed: "CircleX",
  done: "CircleCheck",
};

const SPIN_MS = 1000;
const SPIN_KEYFRAMES = { transform: ["rotate(0deg)", "rotate(360deg)"] };

// 网页 / 桌面：同 Paseo 的 status ring，用 Web Animations API 转，不经过 React 渲染；
// startTime 固定为 0，所有转圈同相位。react-native-web 没有原生驱动，RN Animated 在那里会随重渲染时转时停。
function useWebSpin(running: boolean) {
  const element = useRef<{ animate?: (keyframes: object, options: object) => { startTime: number | null; cancel(): void } } | null>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!running || typeof node?.animate !== "function") return;
    const animation = node.animate(SPIN_KEYFRAMES, { duration: SPIN_MS, easing: "linear", iterations: Number.POSITIVE_INFINITY });
    animation.startTime = 0;
    return () => animation.cancel();
  }, [running]);
  return element;
}

// iOS / Android：RN Animated 走原生驱动；插值节点只建一次，重渲染不会打断。
function useNativeSpin(running: boolean) {
  const spin = useRef(new Animated.Value(0)).current;
  const rotate = useMemo(() => spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }), [spin]);
  useEffect(() => {
    if (!running || Platform.OS === "web") return;
    const loop = Animated.loop(Animated.timing(spin, { toValue: 1, duration: SPIN_MS, easing: Easing.linear, useNativeDriver: true }));
    loop.start();
    return () => {
      loop.stop();
      spin.setValue(0);
    };
  }, [running, spin]);
  return rotate;
}

// 状态图标；运行中的匀速旋转。固定尺寸的容器保证图标大小稳定。
function StatusIcon({ status, theme }: { status: Status; theme: PluginTheme }) {
  const running = status === "running";
  const webSpin = useWebSpin(running);
  const rotate = useNativeSpin(running);
  const icon = <Icon name={STATUS_ICONS[status]} size={STATUS_ICON} color={statusColor(status, theme)} />;
  const box = { width: STATUS_ICON, height: STATUS_ICON, flexShrink: 0 } as const;
  if (Platform.OS === "web") {
    return (
      <View ref={webSpin as unknown as RefObject<View>} style={box}>
        {icon}
      </View>
    );
  }
  return <Animated.View style={[box, running ? { transform: [{ rotate }] } : null]}>{icon}</Animated.View>;
}

function ProjectTile({ tile, colors }: { tile: Tile; colors: SidebarColors }) {
  const { fill, text } = tileColors(tile.color, colors.dark);
  return (
    <View style={{ width: TILE, height: TILE, borderRadius: 4, backgroundColor: fill, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: text, fontSize: 10, lineHeight: TILE, fontWeight: "700", textAlign: "center" }}>{tile.letter}</Text>
    </View>
  );
}

const stop = (event: GestureResponderEvent) => event.stopPropagation();

// 行尾：宽屏上操作按钮叠在时间 / 计数上，hover 时互换；窄屏并排显示。
function Trailing({
  compact,
  revealed,
  label,
  colors,
  kebab,
  onMenu,
  add,
  children,
}: {
  compact: boolean;
  revealed: boolean;
  label: string;
  colors: SidebarColors;
  kebab: RefObject<View | null>;
  onMenu: () => void;
  add?: { label: string; onPress: () => void };
  children: ReactNode;
}) {
  const visible = compact || revealed;
  const button = (icon: string, label: string, onPress: () => void, ref?: RefObject<View | null>) => (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={compact ? { top: 8, bottom: 8 } : 0}
      onPressIn={stop}
      onPress={(event) => {
        event.stopPropagation();
        onPress();
      }}
      style={(state) => ({
        width: compact ? 28 : 22,
        height: compact ? 28 : 22,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: (state as PressState).hovered || state.pressed ? colors.hoverFill : undefined,
      })}
    >
      <Icon name={icon} size={compact ? 16 : 14} color={colors.meta} />
    </Pressable>
  );
  const buttons = (
    <View
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      pointerEvents={visible ? "auto" : "none"}
      style={{
        flexDirection: "row",
        gap: 2,
        opacity: visible ? 1 : 0,
        ...(compact ? { marginVertical: -4 } : { position: "absolute", right: -4, top: -1 }),
      }}
    >
      {add ? button("Plus", add.label, add.onPress) : null}
      {button("EllipsisVertical", label, onMenu, kebab)}
    </View>
  );
  if (compact)
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {children}
        {buttons}
      </View>
    );
  return (
    <View style={{ position: "relative", minWidth: add ? 42 : 18, height: 20, alignItems: "flex-end", justifyContent: "center" }}>
      <View style={{ opacity: revealed ? 0 : 1 }}>{children}</View>
      {buttons}
    </View>
  );
}

// 块标题：小号灰字带图标，点击折叠；折叠时或 hover 时显示箭头，折叠时显示数量。
export function BlockHeader({
  block,
  title,
  count,
  collapsed,
  first,
  compact,
  colors,
  onToggle,
}: {
  block: Block;
  title: string;
  count: number;
  collapsed: boolean;
  first: boolean;
  compact: boolean;
  colors: SidebarColors;
  onToggle: (block: Block) => void;
}) {
  const { t } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  return (
    <View style={{ position: "relative", marginTop: first ? 2 : 12 }} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        accessibilityLabel={t("sidebar.toggleBlock", { action: t(collapsed ? "sidebar.expand" : "sidebar.collapse"), title })}
        onPress={() => onToggle(block)}
        style={{
          minHeight: compact ? 36 : 26,
          marginHorizontal: ROW_INSET,
          paddingHorizontal: 8,
          borderRadius: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Icon name={BLOCK_ICONS[block]} size={12} color={colors.meta} />
        <Text style={{ color: colors.meta, fontSize: compact ? 13 : 12, fontWeight: "600", letterSpacing: 0.2 }}>{title}</Text>
        <View style={{ opacity: collapsed || hovered ? 1 : 0 }}>
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.faint} />
        </View>
        <View style={{ flex: 1 }} />
        {collapsed ? <Text style={{ color: colors.faint, fontSize: 11, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
      </Pressable>
    </View>
  );
}

// 「显示全部（M）」之类的弱化文字按钮，和行同一套圆角 hover。
export function QuietButton({ label, indent, compact, colors, onPress }: { label: string; indent: number; compact: boolean; colors: SidebarColors; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={(state) => ({
        minHeight: compact ? 40 : 28,
        marginHorizontal: ROW_INSET,
        paddingLeft: 8 + indent,
        borderRadius: 8,
        justifyContent: "center",
        backgroundColor: (state as PressState).hovered || state.pressed ? colors.hoverFill : undefined,
      })}
    >
      <Text style={{ color: colors.meta, fontSize: compact ? 13 : 12 }}>{label}</Text>
    </Pressable>
  );
}

function GroupVisualView({ visual, colors }: { visual: GroupVisual; colors: SidebarColors }) {
  switch (visual.kind) {
    case "tile":
      return <ProjectTile tile={visual.tile} colors={colors} />;
    case "emoji":
      return <Text style={{ width: TILE, fontSize: 12, lineHeight: TILE, textAlign: "center" }}>{visual.emoji}</Text>;
    case "dot":
      return (
        <View style={{ width: TILE, alignItems: "center" }}>
          <Dot color={visual.color} size={7} />
        </View>
      );
    case "icon":
      return <Icon name={visual.name} size={14} color={colors.meta} />;
  }
}

export const GroupRow = memo(function GroupRow({
  node,
  label,
  collapsed,
  holdsActive,
  menuOpen,
  compact,
  theme,
  colors,
  now,
  statusIcons,
  onToggle,
  onMenu,
  onAdd,
}: {
  node: GroupNode;
  label: GroupLabel;
  collapsed: boolean;
  // A collapsed group holding the open workspace is marked so it can be found.
  holdsActive: boolean;
  menuOpen: boolean;
  compact: boolean;
  theme: PluginTheme;
  colors: SidebarColors;
  now: number;
  // 显示状态图标的状态，来自 host 偏好 sidebar.statusIcons。
  statusIcons: readonly Status[];
  onToggle: (id: string) => void;
  // 只有项目分组有菜单。
  onMenu?: (node: GroupNode, anchor: Rect, createOnly?: boolean) => void;
  onAdd?: (target: ProjectTarget) => void;
}) {
  const { t } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  const kebab = useRef<View>(null);
  // 展开时组内的行各自带状态图标，只在折叠时汇总成一个小圆点。
  const status = collapsed && node.status && statusIcons.includes(node.status) ? node.status : null;
  const empty = node.children.length === 0;
  const targets = node.targets;
  const add = onAdd && targets?.length ? () => {
    if (targets.length === 1) onAdd(targets[0]);
    else if (onMenu) measureAnchor(kebab.current, (rect) => onMenu(node, rect, true));
  } : undefined;
  const canCreate = empty && !!add;
  const marked = holdsActive && collapsed;
  const openMenu = onMenu ? () => measureAnchor(kebab.current, (rect) => onMenu(node, rect)) : undefined;
  const summary = (
    <Text style={{ color: colors.faint, fontSize: 11, lineHeight: 20, fontVariant: ["tabular-nums"] }}>
      {/* 二选一：收起时显示最新时间，展开时显示个数。 */}
      {collapsed ? shortTime(node.time, now) : node.count}
    </Text>
  );
  return (
    <View style={{ position: "relative", marginTop: node.depth === 0 ? 2 : 0 }} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          empty
            ? t(canCreate ? "sidebar.row.newWorkspace" : openMenu ? "sidebar.row.actions" : "sidebar.row.emptyGroup", { title: label.title })
            : t("sidebar.row.group", {
                action: t(collapsed ? "sidebar.expand" : "sidebar.collapse"),
                title: label.title,
                count: node.count,
              }) + (marked ? t("sidebar.row.holdsActive") : "")
        }
        disabled={empty && !openMenu && !canCreate}
        onPress={empty ? add ?? openMenu : () => onToggle(node.id)}
        onLongPress={openMenu}
        style={{
          minHeight: compact ? 44 : 30,
          marginHorizontal: ROW_INSET,
          paddingLeft: 4 + node.depth * INDENT,
          paddingRight: 8,
          borderRadius: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: marked ? colors.selectedFill : hovered || menuOpen ? colors.hoverFill : undefined,
        }}
      >
        <View style={{ width: 14, alignItems: "center" }}>
          {empty ? null : <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14} color={colors.faint} />}
        </View>
        <GroupVisualView visual={label.visual} colors={colors} />
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: label.offline ? colors.meta : colors.title,
            fontSize: compact ? 15 : 13,
            lineHeight: 20,
            fontWeight: node.depth === 0 ? "600" : "500",
          }}
        >
          {label.title}
        </Text>
        {label.offline ? <Text style={{ color: colors.faint, fontSize: 11 }}>{t("sidebar.view.offline")}</Text> : null}
        {status ? <Dot color={statusColor(status, theme)} size={STATUS_DOT} /> : null}
        <View style={{ flex: 1 }} />
        {openMenu ? (
          <Trailing
            compact={compact} revealed={hovered || menuOpen} label={t("sidebar.row.actions", { title: label.title })}
            colors={colors} kebab={kebab} onMenu={openMenu}
            add={add ? { label: t("sidebar.row.newWorkspace", { title: label.title }), onPress: add } : undefined}
          >
            {summary}
          </Trailing>
        ) : (
          summary
        )}
      </Pressable>
    </View>
  );
});

function Separator({ colors }: { colors: SidebarColors }) {
  return <Text style={{ color: colors.faint, fontSize: 12 }}>·</Text>;
}

export const WorkspaceRow = memo(function WorkspaceRow({
  item,
  depth,
  showHost,
  showProject,
  tile,
  fields,
  statusIcons,
  active,
  menuOpen,
  compact,
  theme,
  colors,
  now,
  onOpen,
  onMenu,
}: {
  item: Item;
  depth: number;
  // 所在位置是否需要显示机器、项目名：树形里已由分组体现的为 false。最终还要看 fields 开关。
  showHost: boolean;
  showProject: boolean;
  // 项目首字母色块；项目已由分组体现时为 null。
  tile: Tile | null;
  fields: SidebarPreferences["fields"];
  statusIcons: readonly Status[];
  active: boolean;
  menuOpen: boolean;
  compact: boolean;
  theme: PluginTheme;
  colors: SidebarColors;
  now: number;
  onOpen: (item: Item) => void;
  onMenu: (item: Item, anchor: Rect) => void;
}) {
  const { t } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  const kebab = useRef<View>(null);
  const openMenu = () => measureAnchor(kebab.current, (rect) => onMenu(item, rect));
  const statusLabel = t(`sidebar.status.${item.status}`);
  const metaSize = compact ? 13 : 12;
  const metaLine = compact ? 18 : 16;
  const metaText = { color: colors.meta, fontSize: metaSize, lineHeight: metaLine, flexShrink: 1 } as const;

  // 第二行：状态图标 + 项目 · 机器 · 分支 · 路径，按 fields 开关取舍。图标放这里，避免被长标题挤掉。
  const meta: ReactNode[] = [];
  const showStatus = statusIcons.includes(item.status);
  if (showProject && fields.project) {
    meta.push(
      <Text key="project" numberOfLines={1} style={metaText}>
        {item.projectName}
      </Text>,
    );
  }
  if (showHost && fields.host) {
    meta.push(
      <Text key="host" numberOfLines={1} style={metaText}>
        {item.hostLabel}
      </Text>,
    );
  }
  if (fields.branch && (item.branch || item.dirty || item.ahead || item.behind)) {
    // `*` marks uncommitted changes, as shell prompts do.
    const parts = [`${item.branch ?? ""}${item.dirty ? "*" : ""}`];
    if (item.ahead) parts.push(`↑${item.ahead}`);
    if (item.behind) parts.push(`↓${item.behind}`);
    meta.push(
      <View key="branch" style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0 }}>
        <Icon name={item.worktree ? "FolderGit2" : "GitBranch"} size={compact ? 12 : 11} color={colors.meta} />
        <Text numberOfLines={1} style={metaText}>
          {parts.filter(Boolean).join(" ")}
        </Text>
      </View>,
    );
  }
  if (fields.path) {
    meta.push(
      <Text key="path" numberOfLines={1} ellipsizeMode="head" style={metaText}>
        {item.directory}
      </Text>,
    );
  }

  const time = fields.time ? shortTime(item.time, now) : "";
  return (
    <View style={{ position: "relative" }} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.row.open", { title: item.title, status: statusLabel })}
        accessibilityState={{ selected: active }}
        onPress={() => onOpen(item)}
        onLongPress={openMenu}
        style={{
          minHeight: compact ? 52 : 36,
          marginHorizontal: ROW_INSET,
          paddingLeft: 8 + depth * INDENT,
          paddingRight: 8,
          paddingVertical: compact ? 8 : 6,
          borderRadius: 8,
          justifyContent: "center",
          gap: compact ? 2 : 1,
          backgroundColor: active ? colors.selectedFill : hovered || menuOpen ? colors.hoverFill : undefined,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {tile ? <ProjectTile tile={tile} colors={colors} /> : null}
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              color: active || hovered ? theme.colors.foreground : colors.title,
              fontSize: compact ? 15 : 14,
              lineHeight: compact ? 22 : 20,
              fontWeight: active ? "500" : "400",
            }}
          >
            {item.title}
          </Text>
          <View style={{ flex: 1 }} />
          {/* Touch layouts have no hover, so the button is always shown there; long press works too. */}
          <Trailing compact={compact} revealed={hovered || menuOpen} label={t("sidebar.row.actions", { title: item.title })} colors={colors} kebab={kebab} onMenu={openMenu}>
            <Text style={{ color: colors.meta, fontSize: compact ? 12 : 11, lineHeight: 20, fontVariant: ["tabular-nums"] }}>{time}</Text>
          </Trailing>
        </View>
        {meta.length > 0 || showStatus ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingLeft: tile ? TILE + 8 : 0, overflow: "hidden" }}>
            {showStatus ? <StatusIcon status={item.status} theme={theme} /> : null}
            {meta.flatMap((part, index) => (index === 0 ? [part] : [<Separator key={`separator-${index}`} colors={colors} />, part]))}
          </View>
        ) : null}
      </Pressable>
    </View>
  );
});
