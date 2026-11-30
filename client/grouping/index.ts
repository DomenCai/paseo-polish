import type { JsonValue, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getPreferences, subscribePreferences } from "../preferences-store";
import {
  FailedToolRenderer,
  ThinkingLiveRenderer,
  ThinkingRenderer,
  TurnSummaryRenderer,
  WorkGroupRenderer,
  failedToolDataSchema,
  thinkingLiveDataSchema,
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
const KIND_THINKING_LIVE = "polish-thinking-live";

/** 认不出归属的流式思考：插件自绘“思考中”占位行（只显示状态，不带身份，宿主已按源条目区分行 ID）。 */
const THINKING_LIVE_RESULT: PluginTimelineTransformResult = {
  items: [{ type: "plugin", id: "live", kind: KIND_THINKING_LIVE, version: 1, data: {} }],
};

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

  const ensureRecomputeTimer = () => {
    if (!installed || recomputeTimer !== null) return;
    recomputeTimer = setTimeout(() => {
      recomputeTimer = null;
      registerTransformers();
    }, RECOMPUTE_THROTTLE_MS);
  };

  const registerTransformers = () => {
    const prefs = getPreferences();
    const currentManager = manager;
    if (!installed || !currentManager) return;

    currentManager.beginFullRecomputePass();

    // 裁定 3 + 裁定 4（不做单个撤回，可疑就整代重建）：
    // - 本代容器头登记集合代内只增不减，仅在新一代开始时清空重建；
    // - 成员只有所属容器在本代 displayedContainers 中时才返回 []，否则返回 undefined 保留原生；
    // - 可疑事件的去重不看文本、不按 item 对象（宿主每次重投影都会 cloneAndFreeze 出新对象，回调也拿不到行身份），
    //   而是看“是否处于本代首轮回放”：新 transformer 的宿主缓存是空的，首次投影会同步把当前全部行从头过一遍，
    //   这一遍与再重算一次的结果完全相同，其中的可疑事件不再请求重算；首轮同步回放结束后到达的才是新的宿主更新，
    //   任何可疑事件都会在一个节流周期内触发整代重算。
    const displayedContainers = new Set<string>();
    const displayedToolHeads = new Map<string, string>();
    const displayedAssistantMessageIds = new Set<string>();
    const displayedReasoningTexts = new Set<string>();

    let replaying = true;
    let replayEndScheduled = false;

    // 每个 transform 回调入口调用：首次调用时安排微任务结束本代首轮回放。
    const markTransformEntered = () => {
      if (replayEndScheduled) return;
      replayEndScheduled = true;
      void Promise.resolve().then(() => {
        replaying = false;
      });
    };

    const triggerSuspiciousRecompute = () => {
      if (replaying) return;
      ensureRecomputeTimer();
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
          markTransformEntered();
          if (isAgentMessagePrompt(item)) return undefined;
          const role = currentManager.lookupToolCall(item);
          if (role) {
            if (isContainerHeadRole(role)) {
              const token = containerToken(role.agentId, role.key);
              const prevToken = displayedToolHeads.get(item.callId);
              if (prevToken !== undefined && prevToken !== token) {
                triggerSuspiciousRecompute();
              }
              displayedToolHeads.set(item.callId, token);
              displayedContainers.add(token);
              return roleToResult(role);
            }
            if (displayedToolHeads.has(item.callId)) {
              triggerSuspiciousRecompute();
            }
            return renderNonHeadRole(role);
          }

          if (displayedToolHeads.has(item.callId)) {
            triggerSuspiciousRecompute();
          }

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
          markTransformEntered();
          // 裁定 1：流式思考不再交回原生，避免完成后原生行消失造成界面跳动。
          // - 流式文本与本代某个已登记思考头完全相等（ready→loading）时触发整代重建（唯一允许的整代重算条件）；
          // - 按前缀兼容唯一认出归属、且所属容器头已在本代显示：隐藏，由组头显示“思考中”；
          // - 其余（含空白、认不出、本身是组头、容器头未显示）：占位行。流式思考永不登记容器头；
          //   认错只影响输出期间多/少一行“思考中”，完成态仍按全文精确匹配纠正。
          if (phase === "streaming") {
            if (displayedReasoningTexts.has(item.text)) {
              triggerSuspiciousRecompute();
            }
            const role = currentManager.lookupStreamingReasoning(item.text);
            if (
              role?.kind === "hidden" &&
              displayedContainers.has(containerToken(role.agentId, role.containerKey))
            ) {
              return { items: [] };
            }
            return THINKING_LIVE_RESULT;
          }
          // 完成态空白思考直接交给原生。
          if (!item.text.trim()) return undefined;
          const role = currentManager.lookupReasoning(item.text);
          if (!role) {
            // 可疑事件 1：完成态思考未精确命中，且本代已登记过至少一个思考类容器头。
            if (displayedReasoningTexts.size > 0) {
              triggerSuspiciousRecompute();
            }
            return undefined;
          }
          if (isContainerHeadRole(role)) {
            displayedContainers.add(containerToken(role.agentId, role.key));
            displayedReasoningTexts.add(item.text);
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
            markTransformEntered();
            if (phase === "streaming" || !item.messageId) {
              if (item.messageId && displayedAssistantMessageIds.has(item.messageId)) {
                triggerSuspiciousRecompute();
              }
              return undefined;
            }
            const result = currentManager.lookupAssistantMessage(item.messageId, item.text);
            if (result.status === "matched") {
              if (isContainerHeadRole(result.role)) {
                displayedContainers.add(containerToken(result.role.agentId, result.role.key));
                displayedAssistantMessageIds.add(item.messageId);
                return roleToResult(result.role);
              }
              return renderNonHeadRole(result.role);
            }
            // 可疑事件 2：完成态回复未精确命中，且本代已登记过同 messageId 的容器头。
            if (displayedAssistantMessageIds.has(item.messageId)) {
              triggerSuspiciousRecompute();
            }
            return undefined;
          },
        }),
      );
    }

    const previous = transformerCleanups;
    transformerCleanups = nextCleanups;
    for (const cleanup of previous) cleanup();
  };

  const mount = () => {
    if (installed) return;
    installed = true;
    manager = new ReplicaManager(client, ensureRecomputeTimer);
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
        kind: KIND_THINKING_LIVE,
        version: 1,
        schema: thinkingLiveDataSchema,
        Component: ThinkingLiveRenderer,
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
        ensureRecomputeTimer();
      }
    }
  });

  return () => {
    stopPrefs();
    unmount();
    clearGroupingMemory();
  };
}
