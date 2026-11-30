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

    // 裁定 3：统一的本代容器头登记与撤回门禁（覆盖 tool_call / reasoning / assistant_message）。
    // - 容器头校验通过返回插件行时记入 displayedContainers；
    // - 成员只有所属容器在本代 displayedContainers 中时才返回 []，否则返回 undefined 保留原生；
    // - 任何已登记的容器头在同代再次转换且校验失败时，撤回其登记并安排重算（从未登记过的失配不触发重算）。
    const displayedContainers = new Set<string>();
    const displayedByCallId = new Map<string, string>();
    const displayedByMessageId = new Map<string, Set<string>>();
    const displayedReasoningHeads = new Set<string>();

    const recordHead = (
      itemType: "tool_call" | "reasoning" | "assistant_message",
      sourceKey: string | null,
      token: string,
    ) => {
      displayedContainers.add(token);
      if (itemType === "tool_call" && sourceKey) {
        displayedByCallId.set(sourceKey, token);
      } else if (itemType === "assistant_message" && sourceKey) {
        let set = displayedByMessageId.get(sourceKey);
        if (!set) {
          set = new Set();
          displayedByMessageId.set(sourceKey, set);
        }
        set.add(token);
      } else if (itemType === "reasoning") {
        displayedReasoningHeads.add(token);
      }
    };

    const revokeHeadsAndRecomputeIfNeeded = (
      itemType: "tool_call" | "reasoning" | "assistant_message",
      sourceKey: string | null,
      keepToken?: string,
    ) => {
      let revoked = false;
      if (itemType === "tool_call" && sourceKey) {
        const prev = displayedByCallId.get(sourceKey);
        if (prev && prev !== keepToken) {
          displayedByCallId.delete(sourceKey);
          if (displayedContainers.delete(prev)) revoked = true;
        }
      } else if (itemType === "assistant_message" && sourceKey) {
        const set = displayedByMessageId.get(sourceKey);
        if (set) {
          for (const token of [...set]) {
            if (token === keepToken) continue;
            set.delete(token);
            if (displayedContainers.delete(token)) revoked = true;
          }
          if (set.size === 0) displayedByMessageId.delete(sourceKey);
        }
      } else if (itemType === "reasoning") {
        for (const token of [...displayedReasoningHeads]) {
          if (token === keepToken) continue;
          displayedReasoningHeads.delete(token);
          if (displayedContainers.delete(token)) revoked = true;
        }
      }
      if (revoked) {
        scheduleRecompute();
      }
    };

    const applyMatchedRole = (
      itemType: "tool_call" | "reasoning" | "assistant_message",
      sourceKey: string | null,
      role: ItemRole,
    ): PluginTimelineTransformResult | undefined => {
      if (isContainerHeadRole(role)) {
        const token = containerToken(role.agentId, role.key);
        if (itemType !== "reasoning") {
          revokeHeadsAndRecomputeIfNeeded(itemType, sourceKey, token);
        }
        recordHead(itemType, sourceKey, token);
        return roleToResult(role);
      }
      if (itemType !== "reasoning") {
        revokeHeadsAndRecomputeIfNeeded(itemType, sourceKey);
      }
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
          if (role) return applyMatchedRole("tool_call", item.callId, role);

          revokeHeadsAndRecomputeIfNeeded("tool_call", item.callId);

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
          // 裁定 1：流式思考完全交给 Paseo 原生处理；若同代有思考头退回流式，撤回登记并重算。
          if (phase === "streaming") {
            revokeHeadsAndRecomputeIfNeeded("reasoning", null);
            return undefined;
          }
          // 建议 4：完成态空白思考与未命中思考统一返回 undefined 交给原生。
          const role = item.text.trim() ? currentManager.lookupReasoning(item.text) : null;
          if (!role) {
            revokeHeadsAndRecomputeIfNeeded("reasoning", null);
            return undefined;
          }
          return applyMatchedRole("reasoning", null, role);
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
              if (item.messageId) revokeHeadsAndRecomputeIfNeeded("assistant_message", item.messageId);
              return undefined;
            }
            const result = currentManager.lookupAssistantMessage(item.messageId, item.text);
            if (result.status === "matched") {
              return applyMatchedRole("assistant_message", item.messageId, result.role);
            }
            // 只在确实撤回了本代有效容器头登记时才触发重算；从未登记过的失配不反复预约重算。
            revokeHeadsAndRecomputeIfNeeded("assistant_message", item.messageId);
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
