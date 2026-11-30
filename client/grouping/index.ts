import type { JsonValue, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getPreferences, subscribePreferences } from "../preferences-store";
import {
  FailedToolRenderer,
  ThinkingRenderer,
  TurnSummaryRenderer,
  WorkGroupRenderer,
  failedToolDataSchema,
  thinkingRowDataSchema,
  turnSummaryDataSchema,
  workGroupDataSchema,
} from "./components/rows";
import { clearGroupingMemory } from "./expansion";
import { isAgentMessagePrompt } from "./model";
import { ReplicaManager, setActiveReplicaManager } from "./replica";
import type { ItemRole } from "./types";

const RECOMPUTE_THROTTLE_MS = 80;

const KIND_WORK_GROUP = "polish-work-group";
const KIND_THINKING = "polish-thinking";
const KIND_FAILED_TOOL = "polish-failed-tool";
const KIND_TURN_SUMMARY = "polish-turn-summary";

function toJsonData(value: unknown): JsonValue {
  return value as JsonValue;
}

function containerToken(agentId: string, key: string): string {
  return `${agentId}\0${key}`;
}

function isContainerHeadRole(
  role: ItemRole,
): role is Extract<ItemRole, { kind: "group_head" | "thinking_head" | "turn_head" }> {
  return role.kind === "group_head" || role.kind === "thinking_head" || role.kind === "turn_head";
}

function roleToResult(role: ItemRole): PluginTimelineTransformResult | undefined {
  switch (role.kind) {
    case "hidden":
      return { items: [] };
    case "passthrough":
      return undefined;
    case "group_head":
      return {
        items: [
          {
            type: "plugin",
            id: role.key,
            kind: KIND_WORK_GROUP,
            version: 1,
            data: { groupKey: role.key },
          },
        ],
      };
    case "thinking_head":
      return {
        items: [
          {
            type: "plugin",
            id: role.key,
            kind: KIND_THINKING,
            version: 1,
            data: { groupKey: role.key },
          },
        ],
      };
    case "failed_call":
      return {
        items: [
          {
            type: "plugin",
            id: role.key,
            kind: KIND_FAILED_TOOL,
            version: 1,
            data: { rowKey: role.key },
          },
        ],
      };
    case "turn_head":
      return {
        items: [
          {
            type: "plugin",
            id: role.key,
            kind: KIND_TURN_SUMMARY,
            version: 1,
            data: { turnKey: role.key },
          },
        ],
      };
  }
}

/**
 * V2 入口：插件分组引擎（grouping=plugin 时启用）。
 * 自建时间线副本、工作组/独立思考/失败行/Codex 轮次折叠、三层展开与展开记忆。
 */
export function installGrouping(client: PluginClientContext): () => void {
  let installed = false;
  let generation: "a" | "b" = "a";
  let recomputeTimer: ReturnType<typeof setTimeout> | null = null;
  let manager: ReplicaManager | null = null;
  let rendererCleanups: Array<() => void> = [];
  let transformerCleanups: Array<() => void> = [];

  const registerTransformers = () => {
    const prefs = getPreferences();
    const currentManager = manager;
    if (!installed || !currentManager) return;

    currentManager.beginFullRecomputePass();

    // 裁定 3 + 同源行撤回门禁（覆盖 tool_call / reasoning / assistant_message）：
    // - 容器头校验通过返回插件行时记入 displayedContainers，并记录源行身份；
    // - 成员只有所属容器在本代 displayedContainers 中时才返回 []，否则返回 undefined 保留原生；
    // - 只有当当前条目与某个已登记容器头判定为“同一源行”且不再校验为该头时，才撤回那一个头并安排重算；
    //   其余情况（别的回复段、无关流式/完成态思考、从未登记过的失配）一律不动登记、不触发重算。
    const displayedContainers = new Set<string>();
    const toolHeadsByCallId = new Map<string, string>();
    const assistantHeadsByMessageId = new Map<
      string,
      Map<string, { token: string; text: string }>
    >();
    const reasoningHeads = new Map<string, string>();

    const recordToolHead = (callId: string, token: string) => {
      const prev = toolHeadsByCallId.get(callId);
      if (prev && prev !== token && displayedContainers.delete(prev)) {
        scheduleRecompute();
      }
      toolHeadsByCallId.set(callId, token);
      displayedContainers.add(token);
    };

    const revokeToolHead = (callId: string) => {
      const prev = toolHeadsByCallId.get(callId);
      if (!prev) return;
      toolHeadsByCallId.delete(callId);
      if (displayedContainers.delete(prev)) {
        scheduleRecompute();
      }
    };

    const recordAssistantHead = (
      messageId: string,
      segmentKey: string,
      text: string,
      token: string,
    ) => {
      let bySegment = assistantHeadsByMessageId.get(messageId);
      if (!bySegment) {
        bySegment = new Map();
        assistantHeadsByMessageId.set(messageId, bySegment);
      }
      const prev = bySegment.get(segmentKey);
      if (prev && prev.token !== token && displayedContainers.delete(prev.token)) {
        scheduleRecompute();
      }
      bySegment.set(segmentKey, { token, text });
      displayedContainers.add(token);
    };

    const revokeAssistantSegmentHead = (messageId: string, segmentKey: string) => {
      const bySegment = assistantHeadsByMessageId.get(messageId);
      if (!bySegment) return;
      const prev = bySegment.get(segmentKey);
      if (!prev) return;
      bySegment.delete(segmentKey);
      if (bySegment.size === 0) assistantHeadsByMessageId.delete(messageId);
      if (displayedContainers.delete(prev.token)) {
        scheduleRecompute();
      }
    };

    const revokeAssistantHeadsBySameSegment = (messageId: string, text: string) => {
      const bySegment = assistantHeadsByMessageId.get(messageId);
      if (!bySegment) return;
      let revoked = false;
      for (const [segmentKey, entry] of [...bySegment.entries()]) {
        if (text === entry.text || (entry.text.length > 0 && text.startsWith(entry.text))) {
          bySegment.delete(segmentKey);
          if (displayedContainers.delete(entry.token)) revoked = true;
        }
      }
      if (bySegment.size === 0) assistantHeadsByMessageId.delete(messageId);
      if (revoked) {
        scheduleRecompute();
      }
    };

    const recordReasoningHead = (token: string, text: string) => {
      reasoningHeads.set(token, text);
      displayedContainers.add(token);
    };

    const revokeReasoningHeadsByStrictPrefix = (text: string) => {
      if (!text) return;
      let revoked = false;
      for (const [token, recordedText] of [...reasoningHeads.entries()]) {
        if (
          recordedText.length > 0 &&
          text.length > recordedText.length &&
          text.startsWith(recordedText)
        ) {
          reasoningHeads.delete(token);
          if (displayedContainers.delete(token)) revoked = true;
        }
      }
      if (revoked) {
        scheduleRecompute();
      }
    };

    const renderNonHeadRole = (role: ItemRole): PluginTimelineTransformResult | undefined => {
      if (role.kind === "hidden") {
        return displayedContainers.has(containerToken(role.agentId, role.containerKey))
          ? { items: [] }
          : undefined;
      }
      return roleToResult(role);
    };

    // 使用交替代 ID：先注册新代再移除旧代，避免重算瞬间退回原生行造成闪烁。
    generation = generation === "a" ? "b" : "a";
    const suffix = generation;
    const nextCleanups: Array<() => void> = [];

    nextCleanups.push(
      client.addTimelineTransformer({
        id: `polish-grouping-tool-${suffix}`,
        query: { itemType: "tool_call" },
        transform({ item }) {
          if (isAgentMessagePrompt(item)) return undefined;
          const role = currentManager.lookupToolCall(item);
          if (role) {
            if (isContainerHeadRole(role)) {
              recordToolHead(item.callId, containerToken(role.agentId, role.key));
              return roleToResult(role);
            }
            revokeToolHead(item.callId);
            return renderNonHeadRole(role);
          }

          revokeToolHead(item.callId);

          // 仅对未建副本的 tool_call 输出降级插件行，供 renderer 拿到 agentId 初始化副本。
          const activePrefs = getPreferences();
          if (activePrefs.surfaceFailures && item.status === "failed") {
            return {
              items: [
                {
                  type: "plugin",
                  id: `f:${item.callId}`,
                  kind: KIND_FAILED_TOOL,
                  version: 1,
                  data: {
                    rowKey: `f:${item.callId}`,
                    fallbackCall: toJsonData(item as ToolCallTimelineItem),
                  },
                },
              ],
            };
          }
          return {
            items: [
              {
                type: "plugin",
                id: `g:${item.callId}`,
                kind: KIND_WORK_GROUP,
                version: 1,
                data: {
                  groupKey: `g:${item.callId}`,
                  fallbackCall: toJsonData(item as ToolCallTimelineItem),
                },
              },
            ],
          };
        },
      }),
    );

    nextCleanups.push(
      client.addTimelineTransformer({
        id: `polish-grouping-reasoning-${suffix}`,
        query: { itemType: "reasoning" },
        transform({ item, phase }) {
          // 裁定 1：流式思考交回 Paseo 原生；仅当它是某个已登记思考头的严格前缀扩展时才撤回该头。
          if (phase === "streaming") {
            revokeReasoningHeadsByStrictPrefix(item.text);
            return undefined;
          }
          // 完成态空白思考与未命中思考统一返回 undefined 交给原生；若为已登记思考头的严格前缀扩展则撤回该头。
          const role = item.text.trim() ? currentManager.lookupReasoning(item.text) : null;
          if (!role) {
            revokeReasoningHeadsByStrictPrefix(item.text);
            return undefined;
          }
          if (isContainerHeadRole(role)) {
            recordReasoningHead(containerToken(role.agentId, role.key), item.text);
            return roleToResult(role);
          }
          return renderNonHeadRole(role);
        },
      }),
    );

    // 仅在 turnFold=codex 时接入 assistant_message，Claude 模式完全零侵入。
    if (prefs.turnFold === "codex") {
      nextCleanups.push(
        client.addTimelineTransformer({
          id: `polish-grouping-assistant-${suffix}`,
          query: { itemType: "assistant_message" },
          transform({ item, phase }) {
            if (phase === "streaming" || !item.messageId) {
              if (item.messageId) revokeAssistantHeadsBySameSegment(item.messageId, item.text);
              return undefined;
            }
            const result = currentManager.lookupAssistantMessage(item.messageId, item.text);
            if (result.status === "matched") {
              if (isContainerHeadRole(result.role)) {
                recordAssistantHead(
                  item.messageId,
                  result.segmentKey,
                  item.text,
                  containerToken(result.role.agentId, result.role.key),
                );
                return roleToResult(result.role);
              }
              // 精确命中别的段时只检查自身段键，不撤回同 messageId 的其他有效回复段。
              revokeAssistantSegmentHead(item.messageId, result.segmentKey);
              return renderNonHeadRole(result.role);
            }
            // 未命中或失配时只撤回同 messageId 且同段（相等或前缀增长）的已登记头。
            revokeAssistantHeadsBySameSegment(item.messageId, item.text);
            return undefined;
          },
        }),
      );
    }

    const previous = transformerCleanups;
    transformerCleanups = nextCleanups;
    for (const cleanup of previous) cleanup();
  };

  const scheduleRecompute = () => {
    if (!installed || recomputeTimer !== null) return;
    recomputeTimer = setTimeout(() => {
      recomputeTimer = null;
      registerTransformers();
    }, RECOMPUTE_THROTTLE_MS);
  };

  const mount = () => {
    if (installed) return;
    installed = true;
    manager = new ReplicaManager(client, scheduleRecompute);
    setActiveReplicaManager(manager);

    rendererCleanups = [
      client.addTimelineRenderer({
        kind: KIND_WORK_GROUP,
        version: 1,
        schema: workGroupDataSchema,
        Component: WorkGroupRenderer,
      }),
      client.addTimelineRenderer({
        kind: KIND_THINKING,
        version: 1,
        schema: thinkingRowDataSchema,
        Component: ThinkingRenderer,
      }),
      client.addTimelineRenderer({
        kind: KIND_FAILED_TOOL,
        version: 1,
        schema: failedToolDataSchema,
        Component: FailedToolRenderer,
      }),
      client.addTimelineRenderer({
        kind: KIND_TURN_SUMMARY,
        version: 1,
        schema: turnSummaryDataSchema,
        Component: TurnSummaryRenderer,
      }),
    ];

    registerTransformers();
  };

  const unmount = () => {
    if (!installed) return;
    installed = false;
    if (recomputeTimer !== null) {
      clearTimeout(recomputeTimer);
      recomputeTimer = null;
    }
    for (const cleanup of transformerCleanups) cleanup();
    transformerCleanups = [];
    for (const cleanup of rendererCleanups) cleanup();
    rendererCleanups = [];
    manager?.disposeAll();
    manager = null;
    setActiveReplicaManager(null);
  };

  const syncWithPreferences = () => {
    const prefs = getPreferences();
    if (prefs.grouping === "plugin") {
      mount();
    } else {
      unmount();
    }
  };

  syncWithPreferences();

  const stopPrefs = subscribePreferences((next, prev) => {
    if (next.grouping !== prev.grouping) {
      syncWithPreferences();
      return;
    }
    if (!installed || !manager) return;
    if (
      next.thinking !== prev.thinking ||
      next.turnFold !== prev.turnFold ||
      next.surfaceFailures !== prev.surfaceFailures
    ) {
      manager.recompileAll({
        thinking: next.thinking,
        turnFold: next.turnFold,
        surfaceFailures: next.surfaceFailures,
      });
      if (next.turnFold !== prev.turnFold) {
        if (recomputeTimer !== null) {
          clearTimeout(recomputeTimer);
          recomputeTimer = null;
        }
        registerTransformers();
      } else {
        scheduleRecompute();
      }
    }
  });

  return () => {
    stopPrefs();
    unmount();
    clearGroupingMemory();
  };
}
