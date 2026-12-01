import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Animated, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal } from "@getpaseo/plugin/client/ui";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { SKELETON_TOKENS, type SkeletonTokens } from "../../look/tokens";
import { getPreferences, subscribePreferences } from "../../preferences-store";
import { setExpanded, useExpanded } from "../expansion";
import { getActiveReplicaManager, useReplicaRow } from "../replica";
import {
  describeCurrentStep,
  describeToolCall,
  formatDurationMs,
  formatErrorText,
  singleLine,
} from "../summary";
import type {
  FailedToolRow as FailedToolRowModel,
  FoldedTurn,
  ThinkingGroup,
  WorkGroup,
  WorkMember,
} from "../types";
import { ClampedContent } from "./clamped";
import { ShimmerText } from "./shimmer-text";
import { ToolDetailView } from "./tool-detail";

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

export const failedToolDataSchema = z.object({
  rowKey: z.string(),
  fallbackCall: z.record(z.string(), z.unknown()).optional(),
});
export type FailedToolRowData = z.output<typeof failedToolDataSchema>;

export const turnSummaryDataSchema = z.object({
  turnKey: z.string(),
});
export type TurnSummaryRowData = z.output<typeof turnSummaryDataSchema>;

// --- 共享 Hooks 与样式辅助 -------------------------------------------------

function subscribeSkeleton(listener: () => void): () => void {
  return subscribePreferences((next, prev) => {
    if (next.skeleton !== prev.skeleton) listener();
  });
}

function getSkeletonTokens(): SkeletonTokens {
  return SKELETON_TOKENS[getPreferences().skeleton];
}

function useSkeletonTokens(): SkeletonTokens {
  return useSyncExternalStore(subscribeSkeleton, getSkeletonTokens, getSkeletonTokens);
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
const SUMMARY_ROW_MIN_CONTENT = 22; // lineHeight 18 + 上下 padding 2
const MEMBER_ROW_MIN_CONTENT = 24; // lineHeight 18 + 上下 padding 3

function rowHitSlop(compact: boolean, minHeight: number, contentMin: number) {
  if (!compact) return undefined;
  const slop = Math.max(0, Math.ceil((MIN_TOUCH_TARGET - Math.max(minHeight, contentMin)) / 2));
  return { top: slop, bottom: slop };
}

function summaryHitSlop(compact: boolean, tokens: SkeletonTokens) {
  return rowHitSlop(compact, tokens.workRowHeight, SUMMARY_ROW_MIN_CONTENT);
}

function memberHitSlop(compact: boolean, tokens: SkeletonTokens) {
  return rowHitSlop(compact, tokens.memberRowHeight, MEMBER_ROW_MIN_CONTENT);
}

// --- 成员行（第二层 + 第三层详情） -----------------------------------------

function MemberToolRow({
  agentId,
  rowKey,
  call,
  theme,
  tokens,
  compact,
}: {
  agentId: string;
  rowKey: string;
  call: ToolCallTimelineItem;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  compact: boolean;
}) {
  // 桌面与手机端统一使用展开记忆，卸载重挂后保持用户最后一次点击的状态。
  const [expanded, toggleExpanded] = useExpanded(agentId, rowKey);
  const [hovered, setHovered] = useState(false);

  const info = describeToolCall(call);
  const isRunning = call.status === "running";
  const isFailed = call.status === "failed";

  const handlePress = () => {
    if (compact) setExpanded(agentId, rowKey, true);
    else toggleExpanded();
  };

  const titleColor = isFailed
    ? theme.colors.statusDanger
    : hovered || expanded
      ? theme.colors.foreground
      : theme.colors.foregroundMuted;

  return (
    <View style={styles.memberItem}>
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
            borderRadius: Math.max(6, tokens.controlRadius - 2),
            backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <Icon
          name={isFailed ? "AlertCircle" : info.icon}
          size={13}
          color={isFailed ? theme.colors.statusDanger : theme.colors.foregroundMuted}
        />
        <ShimmerText
          active={isRunning}
          numberOfLines={1}
          style={[styles.memberVerb, { color: titleColor }]}
        >
          {info.verb}
        </ShimmerText>
        {info.target ? (
          <Text
            numberOfLines={1}
            style={[styles.memberTarget, { color: theme.colors.foregroundMuted }]}
          >
            {info.target}
          </Text>
        ) : null}
        {info.meta ? (
          <Text
            numberOfLines={1}
            style={[
              styles.memberMeta,
              { color: isFailed ? theme.colors.statusDanger : theme.colors.foregroundMuted },
            ]}
          >
            {info.meta}
          </Text>
        ) : null}
        <Icon
          name={expanded && !compact ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {!compact && expanded ? (
        <View style={styles.memberDetailInline}>
          <ClampedContent agentId={agentId} rowKey={rowKey} theme={theme} disabled={isRunning}>
            <ToolDetailView call={call} theme={theme} tokens={tokens} />
          </ClampedContent>
        </View>
      ) : null}

      {compact ? (
        <Modal
          title={info.target ? `${info.verb} · ${info.target}` : info.verb}
          open={expanded}
          onOpenChange={(open) => setExpanded(agentId, rowKey, open)}
        >
          <Modal.Content>
            <ToolDetailView call={call} theme={theme} tokens={tokens} />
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
  compact,
}: {
  agentId: string;
  member: Extract<WorkMember, { kind: "reasoning" }>;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, member.key);
  const [hovered, setHovered] = useState(false);

  const duration = formatDurationMs(member.durationMs);
  const label = member.streaming
    ? "Thinking…"
    : duration
      ? `Thought for ${duration}`
      : "Thought";
  const preview = singleLine(member.text, 56);

  const handlePress = () => {
    if (compact) setExpanded(agentId, member.key, true);
    else toggleExpanded();
  };

  return (
    <View style={styles.memberItem}>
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
            borderRadius: Math.max(6, tokens.controlRadius - 2),
            backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <Icon name="Sparkles" size={13} color={theme.colors.foregroundMuted} />
        <ShimmerText
          active={member.streaming}
          numberOfLines={1}
          style={[
            styles.memberVerb,
            { color: hovered || expanded ? theme.colors.foreground : theme.colors.foregroundMuted },
          ]}
        >
          {label}
        </ShimmerText>
        {!expanded && preview ? (
          <Text numberOfLines={1} style={[styles.memberTarget, { color: theme.colors.foregroundMuted }]}>
            {preview}
          </Text>
        ) : null}
        <Icon
          name={expanded && !compact ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {!compact && expanded ? (
        <View style={styles.reasoningBodyInline}>
          <ClampedContent agentId={agentId} rowKey={member.key} theme={theme} disabled={member.streaming}>
            <Markdown>{member.text}</Markdown>
          </ClampedContent>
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

// --- 可复用的块级视图（顶层与 Codex 轮次展开共用） --------------------------

/**
 * 工具组展开内容的 150ms 淡入：只动 opacity，不改布局，位置在第一帧就到位，
 * 不和宿主时间线的锚定纠偏打架。工具组不再裁切（不给 Show more），点标题即全部展开或收起。
 */
function FadeIn({ children }: { children: React.ReactNode }) {
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 150, useNativeDriver: true }).start();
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
  tokens: SkeletonTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, group.key);
  const [hovered, setHovered] = useState(false);
  const isRunning = group.status === "running";
  const headerText = isRunning
    ? (group.currentStep ?? "Working…")
    : group.summaryText;

  const failureBadge =
    !isRunning && group.failedCount > 0 ? `${group.failedCount} failed` : null;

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
            backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <ShimmerText
          active={isRunning}
          numberOfLines={1}
          style={[
            styles.summaryText,
            {
              color: hovered || isRunning ? theme.colors.foreground : theme.colors.foregroundMuted,
            },
          ]}
        >
          {headerText}
        </ShimmerText>

        {failureBadge ? (
          <Text numberOfLines={1} style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
            · {failureBadge}
          </Text>
        ) : null}

        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.expandedRail,
            tokens.hairlineDividers
              ? { borderLeftColor: theme.colors.border, borderLeftWidth: StyleSheet.hairlineWidth }
              : { backgroundColor: theme.colors.surface1, borderRadius: tokens.controlRadius, paddingVertical: 6, paddingHorizontal: 8 },
          ]}
        >
          <FadeIn>
            {group.members.map((member) =>
              member.kind === "tool_call" ? (
                <MemberToolRow
                  key={member.key}
                  agentId={agentId}
                  rowKey={member.key}
                  call={member.call}
                  theme={theme}
                  tokens={tokens}
                  compact={compact}
                />
              ) : (
                <MemberReasoningRow
                  key={member.key}
                  agentId={agentId}
                  member={member}
                  theme={theme}
                  tokens={tokens}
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
  tokens: SkeletonTokens;
  compact: boolean;
  /** 占位行：只显示状态，不响应点击也不展开。 */
  inert?: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, group.key);
  const [hovered, setHovered] = useState(false);

  const duration = formatDurationMs(group.durationMs);
  const label = group.streaming
    ? "Thinking…"
    : duration
      ? `Thought for ${duration}`
      : "Thought";

  return (
    <View style={styles.rowRoot}>
      <Pressable
        accessibilityRole="button"
        hitSlop={summaryHitSlop(compact, tokens)}
        disabled={inert}
        onPress={toggleExpanded}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.summaryRow,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered && !inert ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <ShimmerText
          active={group.streaming}
          numberOfLines={1}
          style={[
            styles.summaryText,
            { color: hovered || group.streaming ? theme.colors.foreground : theme.colors.foregroundMuted },
          ]}
        >
          {label}
        </ShimmerText>
        <Icon
          name={expanded && !inert ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {expanded && group.combinedText ? (
        <View
          style={[
            styles.expandedRail,
            tokens.hairlineDividers
              ? { borderLeftColor: theme.colors.border, borderLeftWidth: StyleSheet.hairlineWidth }
              : { backgroundColor: theme.colors.surface1, borderRadius: tokens.controlRadius, paddingVertical: 8, paddingHorizontal: 10 },
          ]}
        >
          <ClampedContent agentId={agentId} rowKey={group.key} theme={theme} disabled={group.streaming}>
            <Markdown>{group.combinedText}</Markdown>
          </ClampedContent>
        </View>
      ) : null}
    </View>
  );
}

function FailedToolBlock({
  agentId,
  row,
  theme,
  tokens,
  compact,
}: {
  agentId: string;
  row: FailedToolRowModel;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, row.key);
  const [hovered, setHovered] = useState(false);

  const info = describeToolCall(row.call);
  const errorPreview = singleLine(formatErrorText(row.call.error), 52);

  const handlePress = () => {
    if (compact) setExpanded(agentId, row.key, true);
    else toggleExpanded();
  };

  return (
    <View style={styles.rowRoot}>
      <Pressable
        accessibilityRole="button"
        hitSlop={summaryHitSlop(compact, tokens)}
        onPress={handlePress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.summaryRow,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <Icon name="AlertCircle" size={13} color={theme.colors.statusDanger} />
        <Text numberOfLines={1} style={[styles.summaryText, { color: theme.colors.statusDanger }]}>
          {info.verb} {info.target}
        </Text>
        {errorPreview ? (
          <Text numberOfLines={1} style={[styles.memberTarget, { color: theme.colors.foregroundMuted }]}>
            {errorPreview}
          </Text>
        ) : null}
        <Icon
          name={expanded && !compact ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {!compact && expanded ? (
        <View
          style={[
            styles.expandedRail,
            tokens.hairlineDividers
              ? { borderLeftColor: theme.colors.statusDanger, borderLeftWidth: StyleSheet.hairlineWidth }
              : { backgroundColor: theme.colors.surface1, borderRadius: tokens.controlRadius, padding: 8 },
          ]}
        >
          <ClampedContent agentId={agentId} rowKey={row.key} theme={theme}>
            <ToolDetailView call={row.call} theme={theme} tokens={tokens} />
          </ClampedContent>
        </View>
      ) : null}

      {compact ? (
        <Modal
          title={`${info.verb}${info.target ? ` · ${info.target}` : ""}`}
          open={expanded}
          onOpenChange={(open) => setExpanded(agentId, row.key, open)}
        >
          <Modal.Content>
            <ToolDetailView call={row.call} theme={theme} tokens={tokens} />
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
  tokens: SkeletonTokens;
  compact: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, turn.key);
  const [hovered, setHovered] = useState(false);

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
            backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.summaryText,
            { color: hovered ? theme.colors.foreground : theme.colors.foregroundMuted },
          ]}
        >
          {turn.summaryText}
        </Text>
        {turn.failedCount > 0 ? (
          <Text numberOfLines={1} style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
            · {turn.failedCount} failed
          </Text>
        ) : null}
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.turnRail,
            tokens.hairlineDividers
              ? { borderLeftColor: theme.colors.border, borderLeftWidth: StyleSheet.hairlineWidth }
              : { backgroundColor: theme.colors.surface1, borderRadius: tokens.controlRadius, padding: 10 },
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
            if (part.kind === "failed_tool") {
              return (
                <FailedToolBlock
                  key={part.key}
                  agentId={agentId}
                  row={part}
                  theme={theme}
                  tokens={tokens}
                  compact={compact}
                />
              );
            }
            return (
              <View key={part.key} style={styles.intermediateReply}>
                <ClampedContent agentId={agentId} rowKey={part.key} theme={theme}>
                  <Markdown>{part.text}</Markdown>
                </ClampedContent>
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
  const tokens = useSkeletonTokens();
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
    const info = describeToolCall(call);
    const fallbackGroup: WorkGroup = {
      kind: "work_group",
      key: item.data.groupKey,
      turnKey: "",
      members: [member],
      status: call.status === "running" ? "running" : call.status === "failed" ? "failed" : "completed",
      currentStep: call.status === "running" ? describeCurrentStep(member) : null,
      summaryText: info.target ? `${info.verb} ${info.target}` : info.verb,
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
  const tokens = useSkeletonTokens();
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
  const tokens = useSkeletonTokens();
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

export function FailedToolRenderer({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<FailedToolRowData>) {
  const state = useReplicaRow(agentId, "failed_tool", item.data.rowKey);
  const tokens = useSkeletonTokens();
  const row = state.row;

  useEffect(() => {
    if (!state.ready || row || !state.hasOlder) return;
    getActiveReplicaManager()?.get(agentId)?.requestOlderHistory();
  }, [agentId, row, state.hasOlder, state.oldestSeq, state.ready]);

  if (row) {
    return (
      <FailedToolBlock
        agentId={agentId}
        row={row}
        theme={theme}
        tokens={tokens}
        compact={layout.compact}
      />
    );
  }

  if (isToolCallLike(item.data.fallbackCall)) {
    const fallbackRow: FailedToolRowModel = {
      kind: "failed_tool",
      key: item.data.rowKey,
      turnKey: "",
      call: item.data.fallbackCall,
      timestampMs: Date.now(),
    };
    return (
      <FailedToolBlock
        agentId={agentId}
        row={fallbackRow}
        theme={theme}
        tokens={tokens}
        compact={layout.compact}
      />
    );
  }

  return null;
}

export function TurnSummaryRenderer({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<TurnSummaryRowData>) {
  const state = useReplicaRow(agentId, "folded_turn", item.data.turnKey);
  const tokens = useSkeletonTokens();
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
  summaryText: {
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "400",
  },
  failureTag: {
    flexShrink: 0,
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "500",
  },
  expandedRail: {
    marginTop: 4,
    marginLeft: 6,
    paddingLeft: 10,
    gap: 2,
  },
  turnRail: {
    marginTop: 6,
    marginLeft: 6,
    paddingLeft: 12,
    gap: 8,
  },
  memberItem: {
    width: "100%",
  },
  memberHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  memberVerb: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
    flexShrink: 1,
  },
  memberTarget: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    lineHeight: 18,
  },
  memberMeta: {
    fontSize: 11.5,
    lineHeight: 16,
    flexShrink: 0,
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
