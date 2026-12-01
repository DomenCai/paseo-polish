import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal } from "@getpaseo/plugin/client/ui";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { workRowColors, type WorkRowColors } from "../../look/colors";
import { currentStyleOptions, styleTokens, type StyleTokens } from "../../look/tokens";
import type { Preferences } from "../../../shared/preferences";
import { getPreferences, subscribePreferences } from "../../preferences-store";
import { setExpanded, useExpanded } from "../expansion";
import { usePathDisplay } from "../paths";
import { getActiveReplicaManager, useReplicaRow } from "../replica";
import { messages } from "../../i18n";
import {
  countMembers,
  countTurnParts,
  describeCurrentStep,
  describeToolCall,
  formatDurationMs,
  formatTurnSummary,
  formatWorkSummary,
  singleLine,
  stripInlineMarkdown,
  toolRowLabel,
} from "../summary";
import type {
  FoldedTurn,
  ThinkingGroup,
  WorkGroup,
  WorkMember,
} from "../types";
import { ScrollBox } from "./scroll-box";
import { ShimmerText } from "./shimmer-text";
import { HiddenFileLink, OpenFileButton, ToolDetailView, openFileTarget } from "./tool-detail";

// --- Renderer Payload Schemas ----------------------------------------------

export const workGroupDataSchema = z.object({
  groupKey: z.string(),
  fallbackCall: z.record(z.string(), z.unknown()).optional(),
});
export type WorkGroupRowData = z.output<typeof workGroupDataSchema>;

export const thinkingRowDataSchema = z.object({
  groupKey: z.string(),
});
export type ThinkingRowData = z.output<typeof thinkingRowDataSchema>;

export const thinkingLiveDataSchema = z.object({});

export const turnSummaryDataSchema = z.object({
  turnKey: z.string(),
});
export type TurnSummaryRowData = z.output<typeof turnSummaryDataSchema>;

// --- 共享 Hooks 与样式辅助 -------------------------------------------------

/** 插件行用到的形态：排版风格的 token 加上工作组展开样式。 */
type RowTokens = StyleTokens & Pick<Preferences, "expandStyle" | "wrapLines" | "shortenPaths">;

// useSyncExternalStore 要求快照稳定：偏好对象没变就返回同一份 token
let cachedTokens: { prefs: Preferences; tokens: RowTokens } | null = null;

function getRowTokens(): RowTokens {
  const prefs = getPreferences();
  if (cachedTokens?.prefs !== prefs) {
    cachedTokens = {
      prefs,
      tokens: {
        ...styleTokens(currentStyleOptions(prefs)),
        expandStyle: prefs.expandStyle,
        wrapLines: prefs.wrapLines,
        shortenPaths: prefs.shortenPaths,
      },
    };
  }
  return cachedTokens.tokens;
}

function subscribeRowTokens(listener: () => void): () => void {
  return subscribePreferences(() => listener());
}

function useRowTokens(): RowTokens {
  return useSyncExternalStore(subscribeRowTokens, getRowTokens, getRowTokens);
}

function isToolCallLike(value: unknown): value is ToolCallTimelineItem {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "tool_call" &&
    typeof (value as { callId?: unknown }).callId === "string"
  );
}

/** 手机触控：可点区域不少于 44pt，用 hitSlop 外扩，不改变视觉行高。 */
const MIN_TOUCH_TARGET = 44;
const SUMMARY_ROW_MIN_CONTENT = 24; // lineHeight 20 + 上下 padding 2
const MEMBER_ROW_MIN_CONTENT = 26; // lineHeight 20 + 上下 padding 3

function rowHitSlop(compact: boolean, minHeight: number, contentMin: number) {
  if (!compact) return undefined;
  const slop = Math.max(0, Math.ceil((MIN_TOUCH_TARGET - Math.max(minHeight, contentMin)) / 2));
  return { top: slop, bottom: slop };
}

function summaryHitSlop(compact: boolean, tokens: RowTokens) {
  return rowHitSlop(compact, tokens.workRowHeight, SUMMARY_ROW_MIN_CONTENT);
}

function memberHitSlop(compact: boolean, tokens: RowTokens) {
  return rowHitSlop(compact, tokens.memberRowHeight, MEMBER_ROW_MIN_CONTENT);
}

/**
 * 展开容器（docs/design.md「工作组展开后」）：card = 透明底 + 1px 细边框卡片；
 * rail = 左侧 1px 细竖线。两种都不填底色。
 */
function expandedContainerStyle(tokens: RowTokens, colors: WorkRowColors, railColor = colors.hairline) {
  return tokens.expandStyle === "card"
    ? [styles.expandedCard, { borderColor: colors.hairline, borderRadius: tokens.controlRadius }]
    : [styles.expandedRail, { borderLeftColor: railColor }];
}

/** 成员行在容器里的形态：rail 带小图标；card 不带图标，行间细分隔线。 */
interface MemberLayout {
  showIcon: boolean;
  dividerColor: string | null;
}

function memberLayout(tokens: RowTokens, colors: WorkRowColors, index: number): MemberLayout {
  const card = tokens.expandStyle === "card";
  return { showIcon: !card, dividerColor: card && index > 0 ? colors.hairline : null };
}

// --- 成员行（第二层 + 第三层详情） -----------------------------------------

function MemberToolRow({
  agentId,
  rowKey,
  call,
  theme,
  tokens,
  colors,
  layout,
  compact,
}: {
  agentId: string;
  rowKey: string;
  call: ToolCallTimelineItem;
  theme: PluginTheme;
  tokens: RowTokens;
  colors: WorkRowColors;
  layout: MemberLayout;
  compact: boolean;
}) {
  // 桌面与手机端统一使用展开记忆，卸载重挂后保持用户最后一次点击的状态。
  const [expanded, toggleExpanded] = useExpanded(agentId, rowKey);
  const [hovered, setHovered] = useState(false);

  const { t } = useTranslation(messages);
  const paths = usePathDisplay(agentId, tokens.shortenPaths);
  const info = describeToolCall(call, t, paths);
  const label = toolRowLabel(info);
  const isRunning = call.status === "running";
  const isFailed = call.status === "failed";
  // 打开文件的图标只在网页端悬停时出现（对照原生），实现上依赖点击 DOM 里的链接
  const fileTarget = Platform.OS === "web" && !compact && hovered ? openFileTarget(call) : null;
  const fileLinkHost = useRef<View>(null);

  const handlePress = () => {
    if (compact) setExpanded(agentId, rowKey, true);
    else toggleExpanded();
  };

  // 红色只给失败标记：rail 用失败图标，card 不带图标，用一个 “failed” 文字标记
  const textColor = hovered || expanded ? colors.textActive : colors.text;

  return (
    <View
      style={[
        styles.memberItem,
        layout.dividerColor ? { borderTopWidth: 1, borderTopColor: layout.dividerColor } : null,
      ]}
    >
      {/* 悬停放在普通 View 上（Paseo docs/hover.md 的写法）：行里嵌着打开文件的 Pressable，
          若悬停挂在外层 Pressable 上，鼠标移到图标时外层会先触发 hover out，图标随即卸载、点不到。 */}
      <View
        style={styles.memberHoverTarget}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <Pressable
          accessibilityRole="button"
          hitSlop={memberHitSlop(compact, tokens)}
          onPress={handlePress}
          style={[
            styles.memberHeader,
            {
              minHeight: tokens.memberRowHeight,
              borderRadius: Math.max(4, tokens.controlRadius - 2),
              backgroundColor: hovered ? colors.hoverFill : "transparent",
            },
          ]}
        >
          {layout.showIcon ? (
            <Icon
              name={isFailed ? "AlertCircle" : info.icon}
              size={13}
              color={isFailed ? theme.colors.statusDanger : textColor}
            />
          ) : null}
          <ShimmerText active={isRunning} numberOfLines={1} style={[styles.memberLabel, { color: textColor }]}>
            {label}
          </ShimmerText>
          {info.meta ? (
            <Text numberOfLines={1} style={[styles.memberMeta, { color: textColor }]}>
              {info.meta}
            </Text>
          ) : null}
          {isFailed && !layout.showIcon ? (
            <Text numberOfLines={1} style={[styles.memberMeta, { color: theme.colors.statusDanger }]}>
              {t("work.failed")}
            </Text>
          ) : null}
          {fileTarget ? (
            <OpenFileButton
              linkHost={fileLinkHost}
              label={t("detail.openFile")}
              color={colors.text}
              hoverColor={colors.textActive}
            />
          ) : null}
          <Icon name={expanded && !compact ? "ChevronDown" : "ChevronRight"} size={12} color={textColor} />
        </Pressable>
        {fileTarget ? <HiddenFileLink target={fileTarget} ref={fileLinkHost} /> : null}
      </View>

      {!compact && expanded ? (
        <View style={styles.memberDetailInline}>
          <ToolDetailView
              call={call}
              theme={theme}
              tokens={tokens}
              colors={colors}
              unbounded={isRunning}
              wrapLines={tokens.wrapLines}
              paths={paths}
            />
        </View>
      ) : null}

      {compact ? (
        <Modal title={label} open={expanded} onOpenChange={(open) => setExpanded(agentId, rowKey, open)}>
          <Modal.Content>
            <ToolDetailView
              call={call}
              theme={theme}
              tokens={tokens}
              colors={colors}
              unbounded
              wrapLines={tokens.wrapLines}
              paths={paths}
            />
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function MemberReasoningRow({
  agentId,
  member,
  theme,
  tokens,
  colors,
  layout,
  compact,
}: {
  agentId: string;
  member: Extract<WorkMember, { kind: "reasoning" }>;
  theme: PluginTheme;
  tokens: RowTokens;
  colors: WorkRowColors;
  layout: MemberLayout;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, member.key);
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);

  const duration = formatDurationMs(member.durationMs, t);
  const label = member.streaming
    ? t("work.thinking")
    : duration
      ? t("work.thoughtFor", { duration })
      : t("work.thought");
  const preview = singleLine(stripInlineMarkdown(member.text), 72);
  const textColor = hovered || expanded ? colors.textActive : colors.text;

  const handlePress = () => {
    if (compact) setExpanded(agentId, member.key, true);
    else toggleExpanded();
  };

  return (
    <View
      style={[
        styles.memberItem,
        layout.dividerColor ? { borderTopWidth: 1, borderTopColor: layout.dividerColor } : null,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        hitSlop={memberHitSlop(compact, tokens)}
        onPress={handlePress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.memberHeader,
          {
            minHeight: tokens.memberRowHeight,
            borderRadius: Math.max(4, tokens.controlRadius - 2),
            backgroundColor: hovered ? colors.hoverFill : "transparent",
          },
        ]}
      >
        {layout.showIcon ? <Icon name="Sparkles" size={13} color={textColor} /> : null}
        <ShimmerText
          active={member.streaming}
          numberOfLines={1}
          style={[styles.memberLabel, { color: textColor }]}
        >
          {!expanded && preview ? `${label} · ${preview}` : label}
        </ShimmerText>
        <Icon name={expanded && !compact ? "ChevronDown" : "ChevronRight"} size={12} color={textColor} />
      </Pressable>

      {!compact && expanded ? (
        <View style={styles.reasoningBodyInline}>
          <ScrollBox unbounded={member.streaming}>
            <Markdown>{member.text}</Markdown>
          </ScrollBox>
        </View>
      ) : null}

      {compact ? (
        <Modal
          title={label}
          open={expanded}
          onOpenChange={(open) => setExpanded(agentId, member.key, open)}
        >
          <Modal.Content>
            <Markdown>{member.text}</Markdown>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

// --- 可复用的块级视图（顶层与折叠轮次展开共用） --------------------------

/**
 * 工具组展开内容的 150ms 淡入：只动 opacity，不改布局，位置在第一帧就到位，
 * 不和宿主时间线的锚定纠偏打架。工具组本身不限高，点标题即全部展开或收起。
 */
function FadeIn({ children }: { children: React.ReactNode }) {
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 150, useNativeDriver: Platform.OS !== "web" }).start();
  }, [opacity]);
  return <Animated.View style={{ opacity }}>{children}</Animated.View>;
}

function WorkGroupBlock({
  agentId,
  group,
  theme,
  tokens,
  compact,
}: {
  agentId: string;
  group: WorkGroup;
  theme: PluginTheme;
  tokens: RowTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, group.key);
  const [hovered, setHovered] = useState(false);
  const isRunning = group.status === "running";
  const { t } = useTranslation(messages);
  const paths = usePathDisplay(agentId, tokens.shortenPaths);
  const headerText = isRunning
    ? group.activeStep
      ? describeCurrentStep(group.activeStep, t, paths)
      : t("work.working")
    : formatWorkSummary(countMembers(group.members), t);

  const failureBadge =
    !isRunning && group.failedCount > 0 ? t("work.failedCount", { count: group.failedCount }) : null;
  const colors = workRowColors(theme);
  const textColor = hovered || expanded || isRunning ? colors.textActive : colors.text;

  return (
    <View style={styles.rowRoot}>
      <Pressable
        accessibilityRole="button"
        hitSlop={summaryHitSlop(compact, tokens)}
        onPress={toggleExpanded}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.summaryRow,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered ? colors.hoverFill : "transparent",
          },
        ]}
      >
        <ShimmerText active={isRunning} numberOfLines={1} style={[styles.summaryText, { color: textColor }]}>
          {headerText}
        </ShimmerText>

        {failureBadge ? (
          <Text numberOfLines={1} style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
            · {failureBadge}
          </Text>
        ) : null}

        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={textColor} />
      </Pressable>

      {expanded ? (
        <View style={expandedContainerStyle(tokens, colors)}>
          <FadeIn>
            {group.members.map((member, index) =>
              member.kind === "tool_call" ? (
                <MemberToolRow
                  key={member.key}
                  agentId={agentId}
                  rowKey={member.key}
                  call={member.call}
                  theme={theme}
                  tokens={tokens}
                  colors={colors}
                  layout={memberLayout(tokens, colors, index)}
                  compact={compact}
                />
              ) : (
                <MemberReasoningRow
                  key={member.key}
                  agentId={agentId}
                  member={member}
                  theme={theme}
                  tokens={tokens}
                  colors={colors}
                  layout={memberLayout(tokens, colors, index)}
                  compact={compact}
                />
              ),
            )}
          </FadeIn>
        </View>
      ) : null}
    </View>
  );
}

function ThinkingBlock({
  agentId,
  group,
  theme,
  tokens,
  compact,
  inert = false,
}: {
  agentId: string;
  group: ThinkingGroup;
  theme: PluginTheme;
  tokens: RowTokens;
  compact: boolean;
  /** 占位行：只显示状态，不响应点击也不展开。 */
  inert?: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, group.key);
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);

  const duration = formatDurationMs(group.durationMs, t);
  const label = group.streaming
    ? t("work.thinking")
    : duration
      ? t("work.thoughtFor", { duration })
      : t("work.thought");
  const colors = workRowColors(theme);
  const textColor = hovered || (expanded && !inert) || group.streaming ? colors.textActive : colors.text;

  const handlePress = () => {
    if (compact) setExpanded(agentId, group.key, true);
    else toggleExpanded();
  };

  return (
    <View style={styles.rowRoot}>
      <Pressable
        accessibilityRole="button"
        hitSlop={summaryHitSlop(compact, tokens)}
        disabled={inert}
        onPress={handlePress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.summaryRow,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered && !inert ? colors.hoverFill : "transparent",
          },
        ]}
      >
        <ShimmerText active={group.streaming} numberOfLines={1} style={[styles.summaryText, { color: textColor }]}>
          {label}
        </ShimmerText>
        <Icon name={expanded && !inert && !compact ? "ChevronDown" : "ChevronRight"} size={13} color={textColor} />
      </Pressable>

      {!compact && expanded && group.combinedText ? (
        <View style={[expandedContainerStyle(tokens, colors), styles.expandedText]}>
          <ScrollBox unbounded={group.streaming}>
            <Markdown>{group.combinedText}</Markdown>
          </ScrollBox>
        </View>
      ) : null}

      {compact && !inert ? (
        <Modal title={label} open={expanded} onOpenChange={(open) => setExpanded(agentId, group.key, open)}>
          <Modal.Content>
            <Markdown>{group.combinedText}</Markdown>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function FoldedTurnBlock({
  agentId,
  turn,
  theme,
  tokens,
  compact,
}: {
  agentId: string;
  turn: FoldedTurn;
  theme: PluginTheme;
  tokens: RowTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, turn.key);
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);
  const colors = workRowColors(theme);
  const textColor = hovered || expanded ? colors.textActive : colors.text;

  return (
    <View style={styles.rowRoot}>
      <Pressable
        accessibilityRole="button"
        hitSlop={summaryHitSlop(compact, tokens)}
        onPress={toggleExpanded}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.summaryRow,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered ? colors.hoverFill : "transparent",
          },
        ]}
      >
        <Text numberOfLines={1} style={[styles.summaryText, { color: textColor }]}>
          {formatTurnSummary(countTurnParts(turn.parts), t)}
        </Text>
        {turn.failedCount > 0 ? (
          <Text numberOfLines={1} style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
            · {t("work.failedCount", { count: turn.failedCount })}
          </Text>
        ) : null}
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={textColor} />
      </Pressable>

      {expanded ? (
        // 轮次里还会嵌套工作组卡片，所以这里不套卡片：竖线样式画竖线，卡片样式只缩进
        <View
          style={[
            styles.turnRail,
            tokens.expandStyle === "rail" ? { borderLeftWidth: 1, borderLeftColor: colors.hairline } : null,
          ]}
        >
          {turn.parts.map((part) => {
            if (part.kind === "work_group") {
              return (
                <WorkGroupBlock
                  key={part.key}
                  agentId={agentId}
                  group={part}
                  theme={theme}
                  tokens={tokens}
                  compact={compact}
                />
              );
            }
            if (part.kind === "thinking") {
              return (
                <ThinkingBlock
                  key={part.key}
                  agentId={agentId}
                  group={part}
                  theme={theme}
                  tokens={tokens}
                  compact={compact}
                />
              );
            }
            return (
              <View key={part.key} style={styles.intermediateReply}>
                <ScrollBox unbounded={compact}>
                  <Markdown>{part.text}</Markdown>
                </ScrollBox>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

// --- 注册给 Paseo 宿主的四个 Timeline Renderer ------------------------------

export function WorkGroupRenderer({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<WorkGroupRowData>) {
  const state = useReplicaRow(agentId, "work_group", item.data.groupKey);
  const tokens = useRowTokens();
  const group = state.row;

  useEffect(() => {
    if (!state.ready || group || !state.hasOlder) return;
    getActiveReplicaManager()?.get(agentId)?.requestOlderHistory();
  }, [agentId, group, state.hasOlder, state.oldestSeq, state.ready]);

  if (group) {
    return (
      <WorkGroupBlock
        agentId={agentId}
        group={group}
        theme={theme}
        tokens={tokens}
        compact={layout.compact}
      />
    );
  }

  if (isToolCallLike(item.data.fallbackCall)) {
    const call = item.data.fallbackCall;
    const member: WorkMember = {
      kind: "tool_call",
      key: `m:${call.callId}`,
      call,
      timestampMs: Date.now(),
    };
    const fallbackGroup: WorkGroup = {
      kind: "work_group",
      key: item.data.groupKey,
      turnKey: "",
      members: [member],
      status: call.status === "running" ? "running" : call.status === "failed" ? "failed" : "completed",
      activeStep: call.status === "running" ? member : null,
      failedCount: call.status === "failed" ? 1 : 0,
      reasoningOnly: false,
    };
    return (
      <WorkGroupBlock
        agentId={agentId}
        group={fallbackGroup}
        theme={theme}
        tokens={tokens}
        compact={layout.compact}
      />
    );
  }

  return null;
}

export function ThinkingRenderer({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ThinkingRowData>) {
  const state = useReplicaRow(agentId, "thinking", item.data.groupKey);
  const tokens = useRowTokens();
  const group = state.row;

  useEffect(() => {
    if (!state.ready || group || !state.hasOlder) return;
    getActiveReplicaManager()?.get(agentId)?.requestOlderHistory();
  }, [agentId, group, state.hasOlder, state.oldestSeq, state.ready]);

  if (!group) return null;

  return (
    <ThinkingBlock
      agentId={agentId}
      group={group}
      theme={theme}
      tokens={tokens}
      compact={layout.compact}
    />
  );
}

const LIVE_THINKING_GROUP: ThinkingGroup = {
  kind: "thinking",
  key: "live",
  turnKey: "",
  combinedText: "",
  streaming: true,
  durationMs: null,
};

/**
 * 流式思考认不出归属时的占位行：复用运行中的 ThinkingBlock 外观（与运行中组头、运行中独立 Thought 行
 * 同高同字号同闪光文案），不显示思考内容。挂载时顺便建立该 agent 的副本（与降级行一致），
 * 副本就绪后宿主重算会把它换成隐藏或正式行。
 */
export function ThinkingLiveRenderer({
  agentId,
  theme,
  layout,
}: PluginTimelineItemProps<z.output<typeof thinkingLiveDataSchema>>) {
  useReplicaRow(agentId, "thinking", LIVE_THINKING_GROUP.key);
  const tokens = useRowTokens();
  return (
    <ThinkingBlock
      agentId={agentId}
      group={LIVE_THINKING_GROUP}
      theme={theme}
      tokens={tokens}
      compact={layout.compact}
      inert
    />
  );
}

export function TurnSummaryRenderer({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<TurnSummaryRowData>) {
  const state = useReplicaRow(agentId, "folded_turn", item.data.turnKey);
  const tokens = useRowTokens();
  const turn = state.row;

  useEffect(() => {
    if (!state.ready || turn || !state.hasOlder) return;
    getActiveReplicaManager()?.get(agentId)?.requestOlderHistory();
  }, [agentId, turn, state.hasOlder, state.oldestSeq, state.ready]);

  if (!turn) return null;

  return (
    <FoldedTurnBlock
      agentId={agentId}
      turn={turn}
      theme={theme}
      tokens={tokens}
      compact={layout.compact}
    />
  );
}

const styles = StyleSheet.create({
  rowRoot: {
    width: "100%",
  },
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    maxWidth: "100%",
    gap: 5,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  // 工作行字号统一 14px，层级只靠颜色（docs/design.md「工作行的字号与颜色」）
  summaryText: {
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "400",
  },
  failureTag: {
    flexShrink: 0,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "400",
  },
  fill: {
    flex: 1,
    minWidth: 0,
  },
  expandedRail: {
    marginTop: 4,
    marginLeft: 10,
    paddingLeft: 8,
    borderLeftWidth: 1,
  },
  expandedCard: {
    marginTop: 4,
    borderWidth: 1,
    paddingHorizontal: 4,
  },
  expandedText: {
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  turnRail: {
    marginTop: 6,
    marginLeft: 10,
    paddingLeft: 10,
    gap: 8,
  },
  memberItem: {
    width: "100%",
  },
  memberHoverTarget: {
    position: "relative",
  },
  memberHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  memberLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "400",
  },
  memberMeta: {
    flexShrink: 0,
    fontSize: 12,
    lineHeight: 16,
  },
  memberDetailInline: {
    paddingLeft: 18,
    paddingRight: 4,
    paddingBottom: 6,
  },
  reasoningBodyInline: {
    paddingLeft: 18,
    paddingRight: 4,
    paddingVertical: 4,
  },
  intermediateReply: {
    paddingVertical: 2,
  },
});
