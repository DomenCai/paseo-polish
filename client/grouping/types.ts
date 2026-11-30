import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { Preferences } from "../../shared/preferences";

export type GroupingPreferences = Pick<Preferences, "thinking" | "turnFold" | "surfaceFailures">;

/** 实时流式收到的单条文本增量片段（带服务端真实 seq），用于与尾页精确无损合并。 */
export interface LiveTextChunk {
  seq: number;
  text: string;
}

/** 副本内保存的一条时间线记录。 */
export interface TimelineEntry {
  /** 服务端单调序号起点；无服务端序号的实时事件使用递增虚拟序号。 */
  seqStart: number;
  seqEnd: number;
  timestampMs: number;
  turnId?: string;
  epoch?: string;
  item: AgentTimelineItem;
  /** 当前是否仍在流式输出（尾部 reasoning 或 running tool_call）。 */
  streaming?: boolean;
  /** 实时流式 reasoning / assistant_message 的按 seq 增量片段记录。 */
  liveChunks?: LiveTextChunk[];
  /** 因 seq 缺口暂未拼入正文但已收到的最高实时序号（不丢弃较新片段，供后续追赶合并）。 */
  pendingSeqEnd?: number;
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

export interface WorkGroup {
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

export interface ThinkingGroup {
  kind: "thinking";
  key: string;
  turnKey: string;
  combinedText: string;
  streaming: boolean;
  durationMs: number | null;
}

export interface FailedToolRow {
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

export interface FoldedTurn {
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
  | { kind: "hidden"; agentId: string; containerKey: string }
  | { kind: "passthrough"; agentId: string };

export interface ReasoningRoleEntry {
  text: string;
  fingerprint: string;
  role: ItemRole;
}

export interface AssistantRoleRecord {
  segmentKey: string;
  role: ItemRole;
  text: string;
}

export interface CompiledGroupingModel {
  groupsByKey: ReadonlyMap<string, WorkGroup>;
  thinkingByKey: ReadonlyMap<string, ThinkingGroup>;
  failedByKey: ReadonlyMap<string, FailedToolRow>;
  turnsByKey: ReadonlyMap<string, FoldedTurn>;
  roleByCallId: ReadonlyMap<string, ItemRole>;
  /** 按 messageId 分组的回复段列表：被其他条目隔开的同 ID 段各自独立成项。 */
  assistantSegmentsByMessageId: ReadonlyMap<string, readonly AssistantRoleRecord[]>;
  reasoningByFingerprint: ReadonlyMap<string, readonly ReasoningRoleEntry[]>;
  /** 副本里状态为 loading 的非空思考（文本是当前副本已收到的前缀），供流式思考按前缀兼容认归属。 */
  streamingReasonings: readonly ReasoningRoleEntry[];
  /** 仅编码会影响 transformer 产出的结构签名，用于决定是否需要触发宿主重算。 */
  structuralSignature: string;
}

export type ReplicaRowKind = "work_group" | "thinking" | "failed_tool" | "folded_turn";

export type ReplicaRowByKind = {
  work_group: WorkGroup;
  thinking: ThinkingGroup;
  failed_tool: FailedToolRow;
  folded_turn: FoldedTurn;
};

export interface ReplicaRowState<K extends ReplicaRowKind> {
  row: ReplicaRowByKind[K] | undefined;
  ready: boolean;
  hasOlder: boolean;
  oldestSeq: number | null;
}

export interface ReplicaSnapshot {
  version: number;
  ready: boolean;
  hasOlder: boolean;
  oldestSeq: number | null;
  model: CompiledGroupingModel;
}
