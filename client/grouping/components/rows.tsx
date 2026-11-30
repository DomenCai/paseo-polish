import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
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
  BelowRowKind,
  FailedToolRow as FailedToolRowModel,
  FoldedTurn,
  SpacingMeta,
  ThinkingGroup,
  WorkGroup,
  WorkMember,
} from "../types";
import { ShimmerText } from "./shimmer-text";
import { ToolDetailView } from "./tool-detail";

// --- Renderer Payload Schemas ----------------------------------------------

export const workGroupDataSchema = z.object({
  groupKey: z.string(),
  fallbackCall: z.record(z.string(), z.unknown()).optional(),
  fallbackReasoning: z.string().optional(),
  fallbackStreaming: z.boolean().optional(),
});
export type WorkGroupRowData = z.output<typeof workGroupDataSchema>;

export const thinkingRowDataSchema = z.object({
  groupKey: z.string(),
  fallbackText: z.string().optional(),
  fallbackStreaming: z.boolean().optional(),
});
export type ThinkingRowData = z.output<typeof thinkingRowDataSchema>;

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

/**
 * 安全间距回收（严格对齐宿主 layout.ts:314-336 与 spacing.ts:21-45）：
 * 只有在“下面有可见行”且“下面可见行与当前行属于同一轮次”（保证无 completedFooter，宿主必然给了 16px 底距）
 * 时才温和回收；跨轮、末项或下方为 user/other 时一律不加负边距。
 */
function spacingCompensationStyle(meta: SpacingMeta | null, nested: boolean): ViewStyle | null {
  if (nested || !meta || !meta.hasVisibleBelow || !meta.belowInSameTurn) return null;
  const below: BelowRowKind = meta.belowKind;
  if (below === "work") return { marginBottom: -12 };
  if (below === "assistant") return { marginBottom: -10 };
  return null;
}

function isToolCallLike(value: unknown): value is ToolCallTimelineItem {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "tool_call" &&
    typeof (value as { callId?: unknown }).callId === "string"
  );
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
        onPress={handlePress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.memberHeader,
          {
            minHeight: Math.max(24, tokens.workRowHeight - 2),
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
          <ToolDetailView call={call} theme={theme} tokens={tokens} />
        </View>
      ) : null}

      {compact ? (
        <Modal
          title={info.target ? `${info.verb} · ${info.target}` : info.verb}
          open={expanded}
          onOpenChange={(open) => setExpanded(agentId, rowKey, open)}
        >
          <Modal.Content>
            <ToolDetailView call={call} theme={theme} tokens={tokens} inModal />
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
        onPress={handlePress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.memberHeader,
          {
            minHeight: Math.max(24, tokens.workRowHeight - 2),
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
          <Markdown>{member.text}</Markdown>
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

function WorkGroupBlock({
  agentId,
  group,
  theme,
  tokens,
  compact,
  nested = false,
}: {
  agentId: string;
  group: WorkGroup;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  compact: boolean;
  nested?: boolean;
}) {
  const [expanded, toggleExpanded] = useExpanded(agentId, group.key);
  const [hovered, setHovered] = useState(false);
  const scrollRef = useRef<NativeScrollView | null>(null);
  const lastMemberCountRef = useRef(group.members.length);

  const isRunning = group.status === "running";
  const headerText = isRunning
    ? (group.currentStep ?? "Working…")
    : group.summaryText;

  const failureBadge =
    !isRunning && group.failedCount > 0 ? `${group.failedCount} failed` : null;

  const handleMemberContentSizeChange = () => {
    if (!isRunning) {
      lastMemberCountRef.current = group.members.length;
      return;
    }
    if (group.members.length > lastMemberCountRef.current) {
      lastMemberCountRef.current = group.members.length;
      scrollRef.current?.scrollToEnd({ animated: false });
    }
  };

  return (
    <View style={[styles.rowRoot, spacingCompensationStyle(group, nested)]}>
      <Pressable
        accessibilityRole="button"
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
          <Text style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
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
          <ScrollView
            ref={scrollRef}
            style={styles.memberScroll}
            nestedScrollEnabled
            onContentSizeChange={handleMemberContentSizeChange}
          >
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
          </ScrollView>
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
  nested = false,
}: {
  agentId: string;
  group: ThinkingGroup;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  nested?: boolean;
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
    <View style={[styles.rowRoot, spacingCompensationStyle(group, nested)]}>
      <Pressable
        accessibilityRole="button"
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
          name={expanded ? "ChevronDown" : "ChevronRight"}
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
          <Markdown>{group.combinedText}</Markdown>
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
  nested = false,
}: {
  agentId: string;
  row: FailedToolRowModel;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  compact: boolean;
  nested?: boolean;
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
    <View style={[styles.rowRoot, spacingCompensationStyle(row, nested)]}>
      <Pressable
        accessibilityRole="button"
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
          <ToolDetailView call={row.call} theme={theme} tokens={tokens} />
        </View>
      ) : null}

      {compact ? (
        <Modal
          title={`${info.verb}${info.target ? ` · ${info.target}` : ""}`}
          open={expanded}
          onOpenChange={(open) => setExpanded(agentId, row.key, open)}
        >
          <Modal.Content>
            <ToolDetailView call={row.call} theme={theme} tokens={tokens} inModal />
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
    <View style={[styles.rowRoot, spacingCompensationStyle(turn, false)]}>
      <Pressable
        accessibilityRole="button"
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
          <Text style={[styles.failureTag, { color: theme.colors.statusDanger }]}>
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
                  nested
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
                  nested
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
                  nested
                />
              );
            }
            return (
              <View key={part.key} style={styles.intermediateReply}>
                <Markdown>{part.text}</Markdown>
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

  // 深历史连续补齐：每拉完一页（oldestSeq 推进）若仍未覆盖当前可见行且 hasOlder，继续按游标向前补齐。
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
      hasVisibleBelow: false,
      belowKind: null,
      belowInSameTurn: false,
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

  if (item.data.fallbackReasoning) {
    const fallbackThinking: ThinkingGroup = {
      kind: "thinking",
      key: item.data.groupKey,
      turnKey: "",
      combinedText: item.data.fallbackReasoning,
      streaming: Boolean(item.data.fallbackStreaming),
      durationMs: null,
      hasVisibleBelow: false,
      belowKind: null,
      belowInSameTurn: false,
    };
    return (
      <ThinkingBlock agentId={agentId} group={fallbackThinking} theme={theme} tokens={tokens} />
    );
  }

  return null;
}

export function ThinkingRenderer({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<ThinkingRowData>) {
  const state = useReplicaRow(agentId, "thinking", item.data.groupKey);
  const tokens = useSkeletonTokens();
  const group = state.row;

  useEffect(() => {
    if (!state.ready || group || !state.hasOlder) return;
    getActiveReplicaManager()?.get(agentId)?.requestOlderHistory();
  }, [agentId, group, state.hasOlder, state.oldestSeq, state.ready]);

  if (group) {
    return <ThinkingBlock agentId={agentId} group={group} theme={theme} tokens={tokens} />;
  }

  if (item.data.fallbackText) {
    const fallbackGroup: ThinkingGroup = {
      kind: "thinking",
      key: item.data.groupKey,
      turnKey: "",
      combinedText: item.data.fallbackText,
      streaming: Boolean(item.data.fallbackStreaming),
      durationMs: null,
      hasVisibleBelow: false,
      belowKind: null,
      belowInSameTurn: false,
    };
    return <ThinkingBlock agentId={agentId} group={fallbackGroup} theme={theme} tokens={tokens} />;
  }

  return null;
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
      hasVisibleBelow: false,
      belowKind: null,
      belowInSameTurn: false,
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
  memberScroll: {
    maxHeight: 400,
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
    flexShrink: 0,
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
