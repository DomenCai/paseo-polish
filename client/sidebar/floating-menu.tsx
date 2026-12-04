// 按锚点定位的悬浮菜单，顶部菜单、工作区菜单、分组菜单共用（design.md 2026-12-04 第 5、7、14 条）。
// 插件 SDK 没有下拉 / popover 组件，这里照 Paseo 原生菜单（reference/paseo/docs/menus.md）自绘：
// - 浮层放在透明 react-native Modal 里，measureInWindow 与 Modal 共用窗口坐标；点外部、Esc（web）、返回键（Android）关闭。
// - 根浮层默认在锚点下方、右缘对齐锚点，放不下时翻到上方 / 左对齐，再不行就贴边并在框内滚动。
// - 宽屏：二级菜单向右级联（放不下向左），压住父浮层 5px 以消除两层之间的空隙；指针停留约 90ms 打开、离开约 260ms 关闭。
// - 窄屏：二级在同一个浮层里换页，顶部一行返回。
// 只支持一级子菜单；hover 规则同 rows.tsx 顶部注释。
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal, Platform, Pressable, ScrollView, Text, View, useWindowDimensions, type PressableStateCallbackType } from "react-native";
import { sidebarColors, type SidebarColors } from "../look/colors";
import { messages } from "../i18n";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** RN 的类型里没有 web 才有的 hovered。 */
export type PressState = PressableStateCallbackType & { hovered?: boolean };

export type MenuEntry =
  | {
      type: "item";
      key: string;
      label: string;
      /** Lucide 图标名，画在行首。 */
      icon?: string;
      /** 行尾的灰字，如数量。 */
      detail?: string;
      /** undefined 表示不是可选项；true 时行尾打勾。 */
      checked?: boolean;
      danger?: boolean;
      /** 选中后不关闭菜单（复选、二次确认）。 */
      keepOpen?: boolean;
      onSelect: () => void;
    }
  | { type: "separator"; key: string }
  | { type: "note"; key: string; text: string };

export type RootEntry =
  | MenuEntry
  | {
      type: "submenu";
      key: string;
      label: string;
      icon?: string;
      /** 行尾的当前值。 */
      value?: string;
      entries: MenuEntry[];
    };

type Submenu = Extract<RootEntry, { type: "submenu" }>;
type Item = Extract<MenuEntry, { type: "item" }>;

const EDGE = 8; // 浮层与视口边缘的最小距离
const GAP = 4; // 根浮层与锚点的距离
const OVERLAP = 5; // 二级浮层压住父浮层的宽度
const PAGE_PADDING = 4;
const MAX_HEIGHT = 440;
const OPEN_DELAY_MS = 90;
const CLOSE_DELAY_MS = 260;
// iOS 上 Modal 还在拆除时拉起原生界面可能卡死，选中后的动作等它拆完再执行（同原生 IOS_TEARDOWN_GRACE_MS）。
const IOS_GRACE_MS = 250;
const ORIENTATIONS = ["portrait", "portrait-upside-down", "landscape-left", "landscape-right"] as const;

/** 量出元素在窗口里的位置，作为浮层的锚点。 */
export function measureAnchor(view: View | null, done: (rect: Rect) => void): void {
  view?.measureInWindow((x, y, width, height) => done({ x, y, width, height }));
}

interface Placement {
  left: number;
  top: number;
  maxHeight: number;
}

function placeRoot(anchor: Rect, width: number, height: number | null, viewport: { width: number; height: number }): Placement {
  let left = anchor.x + anchor.width - width;
  if (left < EDGE) left = anchor.x;
  left = Math.max(EDGE, Math.min(left, viewport.width - EDGE - width));
  const below = viewport.height - EDGE - (anchor.y + anchor.height + GAP);
  const above = anchor.y - GAP - EDGE;
  const total = height ?? 0;
  if (total <= below || below >= above) return { left, top: anchor.y + anchor.height + GAP, maxHeight: Math.min(MAX_HEIGHT, below) };
  const maxHeight = Math.min(MAX_HEIGHT, above);
  return { left, top: anchor.y - GAP - Math.min(total, maxHeight), maxHeight };
}

function placeSub(row: Rect, parent: Placement & { width: number }, width: number, height: number | null, viewport: { width: number; height: number }): Placement {
  let left = parent.left + parent.width - OVERLAP;
  if (left + width > viewport.width - EDGE) left = parent.left - width + OVERLAP;
  left = Math.max(EDGE, left);
  const maxHeight = Math.min(MAX_HEIGHT, viewport.height - 2 * EDGE);
  // 第一项和触发行对齐。
  const top = row.y - PAGE_PADDING - 1;
  return { left, top: Math.max(EDGE, Math.min(top, viewport.height - EDGE - Math.min(height ?? 0, maxHeight))), maxHeight };
}

function Surface({
  colors,
  placement,
  width,
  measured,
  onHeight,
  onPointerEnter,
  onPointerLeave,
  children,
}: {
  colors: SidebarColors;
  placement: Placement;
  width: number;
  measured: boolean;
  onHeight: (height: number) => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  children: ReactNode;
}) {
  return (
    // 阴影画在外层；圆角裁剪放内层，iOS 上 overflow: hidden 会吃掉阴影。
    <View
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={{
        position: "absolute",
        left: placement.left,
        top: placement.top,
        width,
        // 量出高度前先不显示，免得在错误的位置闪一下。
        opacity: measured ? 1 : 0,
        borderRadius: 10,
        backgroundColor: colors.menuSurface,
        shadowColor: colors.menuShadow,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 1,
        shadowRadius: 20,
        elevation: 12,
      }}
    >
      <View style={{ borderRadius: 10, borderWidth: 1, borderColor: colors.menuBorder, overflow: "hidden" }}>
        <ScrollView style={{ maxHeight: Math.max(0, placement.maxHeight - 2) }} bounces={false} showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
          <View style={{ paddingVertical: PAGE_PADDING }} onLayout={(event) => onHeight(event.nativeEvent.layout.height + 2)}>
            {children}
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

interface RowLook {
  theme: PluginTheme;
  colors: SidebarColors;
  compact: boolean;
}

function rowBox({ compact }: RowLook) {
  return {
    minHeight: compact ? 44 : 28,
    marginHorizontal: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 8,
  };
}

function labelStyle({ compact }: RowLook, color: string) {
  return { flex: 1, color, fontSize: compact ? 15 : 13, lineHeight: compact ? 20 : 18 };
}

function ItemRow({ look, entry, onSelect }: { look: RowLook; entry: Item; onSelect: (entry: Item) => void }) {
  const { theme, colors, compact } = look;
  const color = entry.danger ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole={entry.checked === undefined ? "menuitem" : "checkbox"}
      accessibilityState={entry.checked === undefined ? undefined : { checked: entry.checked }}
      accessibilityLabel={entry.detail ? `${entry.label}, ${entry.detail}` : entry.label}
      onPress={() => onSelect(entry)}
      style={(state) => [rowBox(look), { backgroundColor: state.pressed || (state as PressState).hovered ? colors.menuHover : undefined }]}
    >
      {entry.icon ? <Icon name={entry.icon} size={compact ? 16 : 14} color={entry.danger ? color : colors.meta} /> : null}
      <Text numberOfLines={1} style={labelStyle(look, color)}>
        {entry.label}
      </Text>
      {entry.detail ? <Text style={{ color: colors.meta, fontSize: compact ? 13 : 12, fontVariant: ["tabular-nums"] }}>{entry.detail}</Text> : null}
      {entry.checked !== undefined ? (
        <View style={{ width: 16, alignItems: "center" }}>{entry.checked ? <Icon name="Check" size={14} color={theme.colors.foreground} /> : null}</View>
      ) : null}
    </Pressable>
  );
}

function SubmenuRow({
  look,
  entry,
  open,
  onHoverIn,
  onHoverOut,
  onPress,
}: {
  look: RowLook;
  entry: Submenu;
  open: boolean;
  onHoverIn: (key: string, row: View | null) => void;
  onHoverOut: () => void;
  onPress: (key: string, row: View | null) => void;
}) {
  const { theme, colors, compact } = look;
  const ref = useRef<View>(null);
  const [hovered, setHovered] = useState(false);
  return (
    <View
      ref={ref}
      style={{ position: "relative" }}
      onPointerEnter={() => {
        setHovered(true);
        onHoverIn(entry.key, ref.current);
      }}
      onPointerLeave={() => {
        setHovered(false);
        onHoverOut();
      }}
    >
      <Pressable
        accessibilityRole="menuitem"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={[entry.label, entry.value].filter(Boolean).join(", ")}
        onPress={() => onPress(entry.key, ref.current)}
        style={({ pressed }) => [rowBox(look), { backgroundColor: open || hovered || pressed ? colors.menuHover : undefined }]}
      >
        {entry.icon ? <Icon name={entry.icon} size={compact ? 16 : 14} color={colors.meta} /> : null}
        <Text numberOfLines={1} style={labelStyle(look, theme.colors.foreground)}>
          {entry.label}
        </Text>
        {entry.value ? (
          <Text numberOfLines={1} style={{ maxWidth: 120, color: colors.meta, fontSize: compact ? 14 : 13 }}>
            {entry.value}
          </Text>
        ) : null}
        <Icon name="ChevronRight" size={14} color={colors.meta} />
      </Pressable>
    </View>
  );
}

function BackRow({ look, title, onPress }: { look: RowLook; title: string; onPress: () => void }) {
  const { t } = useTranslation(messages);
  const { theme, colors, compact } = look;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.menu.back")}
        onPress={onPress}
        style={({ pressed }) => [rowBox(look), { backgroundColor: pressed ? colors.menuHover : undefined }]}
      >
        <Icon name="ChevronLeft" size={compact ? 18 : 14} color={colors.meta} />
        <Text numberOfLines={1} style={[labelStyle(look, theme.colors.foreground), { fontWeight: "600" }]}>
          {title}
        </Text>
      </Pressable>
      <View style={{ height: 1, marginVertical: 4, backgroundColor: colors.menuDivider }} />
    </>
  );
}

function Leaf({ look, entry, onSelect }: { look: RowLook; entry: MenuEntry; onSelect: (entry: Item) => void }) {
  if (entry.type === "separator") return <View style={{ height: 1, marginVertical: 4, backgroundColor: look.colors.menuDivider }} />;
  if (entry.type === "note")
    return (
      <Text style={{ paddingHorizontal: 12, paddingVertical: 6, color: look.colors.meta, fontSize: look.compact ? 13 : 12, lineHeight: look.compact ? 18 : 16 }}>
        {entry.text}
      </Text>
    );
  return <ItemRow look={look} entry={entry} onSelect={onSelect} />;
}

/** 打开时挂载、关闭时卸载；条目每次渲染重新给出，打开着的二级按 key 跟随最新内容。 */
export function FloatingMenu({
  theme,
  compact,
  anchor,
  entries,
  width = 232,
  label,
  onClose,
}: {
  theme: PluginTheme;
  compact: boolean;
  anchor: Rect;
  entries: RootEntry[];
  width?: number;
  /** 读屏读出的菜单名。 */
  label: string;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const viewport = useWindowDimensions();
  const look: RowLook = { theme, colors: sidebarColors(theme), compact };
  const [rootHeight, setRootHeight] = useState<number | null>(null);
  // 宽屏：打开着的二级及其触发行位置。
  const [sub, setSub] = useState<{ key: string; row: Rect; height: number | null } | null>(null);
  // 窄屏：当前显示的二级页。
  const [page, setPage] = useState<string | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(openTimer.current);
      clearTimeout(closeTimer.current);
    },
    [],
  );

  const menuWidth = Math.min(compact ? Math.max(width, 280) : width, viewport.width - 2 * EDGE);
  const root = placeRoot(anchor, menuWidth, rootHeight, viewport);
  const submenus = entries.filter((entry): entry is Submenu => entry.type === "submenu");
  const pageEntry = compact ? submenus.find((entry) => entry.key === page) : undefined;
  const flyout = !compact && sub ? submenus.find((entry) => entry.key === sub.key) : undefined;

  const openSub = (key: string, row: View | null) => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    measureAnchor(row, (rect) => setSub((current) => (current?.key === key ? current : { key, row: rect, height: null })));
  };
  const scheduleClose = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setSub(null), CLOSE_DELAY_MS);
  };
  const hoverIn = (key: string, row: View | null) => {
    clearTimeout(closeTimer.current);
    clearTimeout(openTimer.current);
    if (sub?.key !== key) openTimer.current = setTimeout(() => openSub(key, row), OPEN_DELAY_MS);
  };
  const hoverOut = () => {
    clearTimeout(openTimer.current);
    scheduleClose();
  };

  const select = (entry: Item) => {
    if (entry.keepOpen) return entry.onSelect();
    onClose();
    if (Platform.OS === "ios") setTimeout(entry.onSelect, IOS_GRACE_MS);
    else entry.onSelect();
  };
  // Esc（web）和返回键（Android）：在二级页先回到一级。
  const back = () => (pageEntry ? setPage(null) : onClose());

  let content: ReactNode;
  if (pageEntry) {
    content = (
      <>
        <BackRow look={look} title={pageEntry.label} onPress={() => setPage(null)} />
        {pageEntry.entries.map((entry) => (
          <Leaf key={entry.key} look={look} entry={entry} onSelect={select} />
        ))}
      </>
    );
  } else {
    content = entries.map((entry) =>
      entry.type === "submenu" ? (
        <SubmenuRow
          key={entry.key}
          look={look}
          entry={entry}
          open={flyout?.key === entry.key}
          onHoverIn={compact ? () => undefined : hoverIn}
          onHoverOut={compact ? () => undefined : hoverOut}
          onPress={compact ? (key) => setPage(key) : openSub}
        />
      ) : (
        <Leaf key={entry.key} look={look} entry={entry} onSelect={select} />
      ),
    );
  }

  const android = Platform.OS === "android";
  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent={android}
      navigationBarTranslucent={android}
      supportedOrientations={[...ORIENTATIONS]}
      onRequestClose={back}
    >
      <View accessibilityLabel={label} style={{ position: "absolute", left: 0, top: 0, width: viewport.width, height: viewport.height }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebar.menu.close")}
          onPress={onClose}
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
        />
        <Surface colors={look.colors} placement={root} width={menuWidth} measured={rootHeight !== null} onHeight={setRootHeight}>
          {content}
        </Surface>
        {flyout && sub ? (
          <Surface
            key={sub.key}
            colors={look.colors}
            placement={placeSub(sub.row, { ...root, width: menuWidth }, menuWidth, sub.height, viewport)}
            width={menuWidth}
            measured={sub.height !== null}
            onHeight={(height) => setSub((current) => (current && current.key === sub.key ? { ...current, height } : current))}
            onPointerEnter={() => clearTimeout(closeTimer.current)}
            onPointerLeave={scheduleClose}
          >
            {flyout.entries.map((entry) => (
              <Leaf key={entry.key} look={look} entry={entry} onSelect={select} />
            ))}
          </Surface>
        ) : null}
      </View>
    </Modal>
  );
}
