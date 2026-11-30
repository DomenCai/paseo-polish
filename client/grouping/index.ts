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
import { textFingerprint } from "./summary";
import type { ItemRole } from "./types";

const RECOMPUTE_THROTTLE_MS = 80;

const KIND_WORK_GROUP = "polish-work-group";
const KIND_THINKING = "polish-thinking";
const KIND_FAILED_TOOL = "polish-failed-tool";
const KIND_TURN_SUMMARY = "polish-turn-summary";

function toJsonData(value: unknown): JsonValue {
  return value as JsonValue;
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

    // 标记接下来由宿主触发的同步遍历为全量重算，允许相同文本在全量遍历内按顺序游标消费。
    currentManager.beginFullRecomputePass();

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
          if (role) return roleToResult(role);

          // 确认不了归属时一律降级为单条插件行（绝不盲目隐藏或跨 agent 吸收），
          // 挂载后由 renderer 拿到 agentId 建立副本并收敛。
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
          if (!item.text.trim()) return { items: [] };
          const role = currentManager.lookupReasoning(item.text, phase);
          // 裁定：phase === "streaming" 的思考绝不返回 []，避免未建副本的新会话流式思考被跨会话前缀错藏；
          // 命中组内隐藏成员时先走降级可见行，待 phase 变为 complete 后再按全文精确匹配收进组。
          if (role && !(phase === "streaming" && role.kind === "hidden")) {
            return roleToResult(role);
          }

          const fallbackKey = `t-fb:${textFingerprint(item.text)}`;
          const activePrefs = getPreferences();
          if (activePrefs.thinking === "separate") {
            return {
              items: [
                {
                  type: "plugin",
                  id: fallbackKey,
                  kind: KIND_THINKING,
                  version: 1,
                  data: {
                    groupKey: fallbackKey,
                    fallbackText: item.text.trim(),
                    fallbackStreaming: phase === "streaming",
                  },
                },
              ],
            };
          }
          return {
            items: [
              {
                type: "plugin",
                id: fallbackKey,
                kind: KIND_WORK_GROUP,
                version: 1,
                data: {
                  groupKey: fallbackKey,
                  fallbackReasoning: item.text.trim(),
                  fallbackStreaming: phase === "streaming",
                },
              },
            ],
          };
        },
      }),
    );

    // 仅在 turnFold=codex 时接入 assistant_message，Claude 模式完全零侵入。
    // 只在 messageId 精确命中唯一副本时介入；无 messageId、流式或归属不明一律返回 undefined 保留原生渲染。
    if (prefs.turnFold === "codex") {
      nextCleanups.push(
        client.addTimelineTransformer({
          id: `polish-grouping-assistant-${suffix}`,
          query: { itemType: "assistant_message" },
          transform({ item, phase }) {
            if (phase === "streaming" || !item.messageId) return undefined;
            const role = currentManager.lookupAssistantMessage(item.messageId);
            if (!role) return undefined;
            return roleToResult(role);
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
