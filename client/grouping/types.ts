import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { Preferences } from "../../shared/preferences";

export type GroupingPreferences = Pick<Preferences, "thinking" | "turnFold" | "surfaceFailures">;

/** 副本内保存的一条时间线记录。 */
export interface TimelineEntry {
  /** 服务端单调序号起点；实时流尚未落盘或乐观写入时为递增虚拟序号。 */
  seqStart: number;
  seqEnd: number;
  timestampMs: number;
  turnId?: string;
  item: AgentTimelineItem;
  /** 本地乐观吸收的临时条目，等待真实订阅事件覆盖。 */
  optimistic?: boolean;
  /** 当前是否仍在流式输出（仅尾部 reasoning 或 running tool_call）。 */
  streaming?: boolean;
}

export type BelowRowKind = "work" | "assistant" | "user" | "other" | null;

export interface SpacingMeta {
  hasVisibleBelow: boolean;
  belowKind: BelowRowKind;
}

export type WorkMember =
  | {
      kind: "tool_call";
      key: string;
      call: ToolCallTimelineItem;
      timestampMs: number;
    }
  | {
      kind: "reasoning";
      key: string;
      text: string;
      streaming: boolean;
      durationMs: number | null;
      timestampMs: number;
    };

export interface WorkGroup extends SpacingMeta {
  kind: "work_group";
  key: string;
  turnKey: string;
  members: WorkMember[];
  status: "running" | "completed" | "failed";
  /** 运行中当前步骤（取最新 running 成员，或末尾流式思考）。 */
  currentStep: string | null;
  summaryText: string;
  failedCount: number;
  /** 仅含思考而无工具调用（例如 thinking=grouped 且中间穿插仅思考段）。 */
  reasoningOnly: boolean;
}

export interface ThinkingGroup extends SpacingMeta {
  kind: "thinking";
  key: string;
  turnKey: string;
  combinedText: string;
  streaming: boolean;
  durationMs: number | null;
}

export interface FailedToolRow extends SpacingMeta {
  kind: "failed_tool";
  key: string;
  turnKey: string;
  call: ToolCallTimelineItem;
  timestampMs: number;
}

export interface IntermediateAssistantPart {
  kind: "assistant_message";
  key: string;
  text: string;
}

export type FoldedTurnPart =
  | WorkGroup
  | ThinkingGroup
  | FailedToolRow
  | IntermediateAssistantPart;

export interface FoldedTurn extends SpacingMeta {
  kind: "folded_turn";
  key: string;
  summaryText: string;
  failedCount: number;
  parts: FoldedTurnPart[];
}

export type ItemRole =
  | { kind: "group_head"; agentId: string; key: string }
  | { kind: "thinking_head"; agentId: string; key: string }
  | { kind: "failed_call"; agentId: string; key: string }
  | { kind: "turn_head"; agentId: string; key: string }
  | { kind: "hidden"; agentId: string }
  | { kind: "passthrough"; agentId: string };

export interface ReasoningRoleEntry {
  text: string;
  fingerprint: string;
  streaming: boolean;
  role: ItemRole;
}

export interface CompiledGroupingModel {
  groupsByKey: ReadonlyMap<string, WorkGroup>;
  thinkingByKey: ReadonlyMap<string, ThinkingGroup>;
  failedByKey: ReadonlyMap<string, FailedToolRow>;
  turnsByKey: ReadonlyMap<string, FoldedTurn>;
  roleByCallId: ReadonlyMap<string, ItemRole>;
  roleByMessageId: ReadonlyMap<string, ItemRole>;
  assistantRolesByFingerprint: ReadonlyMap<string, readonly ItemRole[]>;
  reasoningRoles: readonly ReasoningRoleEntry[];
  reasoningByFingerprint: ReadonlyMap<string, readonly ReasoningRoleEntry[]>;
  /** 仅编码会影响 transformer 产出的结构签名，用于决定是否需要触发宿主重算。 */
  structuralSignature: string;
  /** 尾部是否正处于可乐观吸收新 tool_call 的开放工作组。 */
  tailOpenWorkGroupKey: string | null;
}

export interface ReplicaSnapshot {
  version: number;
  ready: boolean;
  hasOlder: boolean;
  model: CompiledGroupingModel;
}
