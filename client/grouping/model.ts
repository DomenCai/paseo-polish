import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { getObservedReasoningDurationMs } from "./expansion";
import {
  accumulateToolCall,
  cachedItemTextFingerprint,
  createEmptyCounts,
  describeCurrentStep,
  formatTurnSummary,
  formatWorkSummary,
} from "./summary";
import type {
  AssistantRoleRecord,
  CompiledGroupingModel,
  FailedToolRow,
  FoldedTurn,
  FoldedTurnPart,
  GroupingPreferences,
  IntermediateAssistantPart,
  ItemRole,
  ReasoningRoleEntry,
  ThinkingGroup,
  TimelineEntry,
  WorkGroup,
  WorkMember,
} from "./types";

interface IndexedEntry {
  index: number;
  entry: TimelineEntry;
}

interface TurnBucket {
  turnKey: string;
  entries: IndexedEntry[];
}

/** 与 Paseo 协议 @getpaseo/protocol/timeline-turn 保持一致的系统投递触发工具名。 */
const DELIVERED_PROMPT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "heartbeat",
  "agent_message",
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
]);

/** 宿主会把 agentMessage.event === "message" 的 tool_call 转成 user_message，本引擎不接管它。 */
export function isAgentMessagePrompt(item: AgentTimelineItem): boolean {
  return item.type === "tool_call" && item.agentMessage?.event === "message";
}

/** 对齐宿主 isTimelineTurnTrigger：用户消息与系统投递的触发工具调用。 */
function isTimelineTurnTriggerItem(item: AgentTimelineItem): boolean {
  return (
    item.type === "user_message" ||
    isAgentMessagePrompt(item) ||
    (item.type === "tool_call" && DELIVERED_PROMPT_TOOL_NAMES.has(item.name))
  );
}

/** 对齐宿主 continuesTimelineTurn：canonical turnId 优先，同一 turnId 内 steer 用户消息留在同一轮。 */
function continuesTurn(previous: TimelineEntry, next: TimelineEntry): boolean {
  if (previous.turnId !== undefined && next.turnId !== undefined) {
    return previous.turnId === next.turnId;
  }
  return !isTimelineTurnTriggerItem(next.item);
}

function splitTurns(entries: readonly TimelineEntry[]): TurnBucket[] {
  const turns: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let previousEntry: TimelineEntry | null = null;
  const usedTurnKeys = new Set<string>();

  const allocateTurnKey = (entry: TimelineEntry): string => {
    const base = entry.turnId ? `turn:${entry.turnId}` : `turn-seq:${entry.seqStart}`;
    if (!usedTurnKeys.has(base)) {
      usedTurnKeys.add(base);
      return base;
    }
    const disambiguated = `${base}:${entry.seqStart}`;
    usedTurnKeys.add(disambiguated);
    return disambiguated;
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!current || !previousEntry || !continuesTurn(previousEntry, entry)) {
      current = { turnKey: allocateTurnKey(entry), entries: [] };
      turns.push(current);
    }
    current.entries.push({ index, entry });
    previousEntry = entry;
  }

  return turns;
}

/**
 * 组键永远取组内第一个成员的稳定标识，绝不随后续新成员加入而变化：
 * - 首成员是 tool_call -> g:<callId>
 * - 首成员是 reasoning -> gt:<firstSeq>
 */
function stableWorkGroupKey(members: readonly WorkMember[], firstSeq: number): string {
  const first = members[0];
  if (first && first.kind === "tool_call") {
    return `g:${first.call.callId}`;
  }
  return `gt:${firstSeq}`;
}

function buildWorkGroup(
  turnKey: string,
  members: WorkMember[],
  firstSeq: number,
): WorkGroup {
  const key = stableWorkGroupKey(members, firstSeq);
  const counts = createEmptyCounts();
  let hasRunning = false;
  let hasTool = false;
  let latestRunning: WorkMember | null = null;

  for (const member of members) {
    if (member.kind === "tool_call") {
      hasTool = true;
      accumulateToolCall(counts, member.call);
      if (member.call.status === "running") {
        hasRunning = true;
        latestRunning = member;
      }
    } else {
      counts.thoughtCount += 1;
      if (member.streaming) {
        hasRunning = true;
        latestRunning = member;
      }
    }
  }

  const status: WorkGroup["status"] = hasRunning
    ? "running"
    : counts.failedCount > 0
      ? "failed"
      : "completed";

  const activeStepMember = latestRunning ?? members[members.length - 1] ?? null;

  return {
    kind: "work_group",
    key,
    turnKey,
    members,
    status,
    currentStep: hasRunning && activeStepMember ? describeCurrentStep(activeStepMember) : null,
    summaryText: formatWorkSummary(counts),
    failedCount: counts.failedCount,
    reasoningOnly: !hasTool,
  };
}

interface PendingSegmentItem {
  entry: TimelineEntry;
  member: WorkMember;
}

interface TurnSegmentResult {
  parts: FoldedTurnPart[];
  partEntries: TimelineEntry[][];
}

/** 在指定条目切片内切出工作组、独立思考段、独立失败行和中间回复。 */
function segmentRange(
  agentId: string,
  turnKey: string,
  slice: readonly IndexedEntry[],
  prefs: GroupingPreferences,
): TurnSegmentResult {
  const parts: FoldedTurnPart[] = [];
  const partEntries: TimelineEntry[][] = [];
  let workBuffer: PendingSegmentItem[] = [];
  let thoughtBuffer: TimelineEntry[] = [];

  const flushWork = () => {
    if (workBuffer.length === 0) return;
    const members = workBuffer.map((item) => item.member);
    const firstSeq = workBuffer[0]!.entry.seqStart;
    const group = buildWorkGroup(turnKey, members, firstSeq);
    parts.push(group);
    partEntries.push(workBuffer.map((item) => item.entry));
    workBuffer = [];
  };

  const flushThought = () => {
    if (thoughtBuffer.length === 0) return;
    const first = thoughtBuffer[0]!;
    const key = `t:${first.seqStart}`;
    const texts: string[] = [];
    let streaming = false;
    for (const item of thoughtBuffer) {
      if (item.item.type === "reasoning") {
        const trimmed = item.item.text.trim();
        if (trimmed) texts.push(trimmed);
        if (item.streaming) streaming = true;
      }
    }
    const group: ThinkingGroup = {
      kind: "thinking",
      key,
      turnKey,
      combinedText: texts.join("\n\n"),
      streaming,
      durationMs: getObservedReasoningDurationMs(agentId, key),
    };
    parts.push(group);
    partEntries.push([...thoughtBuffer]);
    thoughtBuffer = [];
  };

  for (const { entry } of slice) {
    const item = entry.item;

    if (item.type === "tool_call" && !isAgentMessagePrompt(item)) {
      if (prefs.thinking === "separate") flushThought();

      if (prefs.surfaceFailures && item.status === "failed") {
        flushWork();
        const failedRow: FailedToolRow = {
          kind: "failed_tool",
          key: `f:${item.callId}`,
          turnKey,
          call: item,
          timestampMs: entry.timestampMs,
        };
        parts.push(failedRow);
        partEntries.push([entry]);
        continue;
      }

      workBuffer.push({
        entry,
        member: {
          kind: "tool_call",
          key: `m:${item.callId}`,
          call: item,
          timestampMs: entry.timestampMs,
        },
      });
      continue;
    }

    if (item.type === "reasoning") {
      if (!item.text.trim()) {
        if (prefs.thinking === "separate" && thoughtBuffer.length > 0) {
          thoughtBuffer.push(entry);
        }
        continue;
      }
      if (prefs.thinking === "separate") {
        flushWork();
        thoughtBuffer.push(entry);
      } else {
        const memberKey = `mr:${entry.seqStart}`;
        workBuffer.push({
          entry,
          member: {
            kind: "reasoning",
            key: memberKey,
            text: item.text.trim(),
            streaming: Boolean(entry.streaming),
            durationMs: getObservedReasoningDurationMs(agentId, memberKey),
            timestampMs: entry.timestampMs,
          },
        });
      }
      continue;
    }

    // 边界：assistant_message / user_message / todo / error / notification / compaction
    flushWork();
    flushThought();

    if (item.type === "assistant_message") {
      const assistantPart: IntermediateAssistantPart = {
        kind: "assistant_message",
        key: item.messageId ? `a:${item.messageId}:${entry.seqStart}` : `a:${entry.seqStart}`,
        text: item.text,
      };
      parts.push(assistantPart);
      partEntries.push([entry]);
    }
  }

  flushWork();
  flushThought();

  return { parts, partEntries };
}

function findLastAssistantRange(slice: readonly IndexedEntry[]): { start: number; end: number } | null {
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const item = slice[index]!.entry.item;
    if (item.type !== "assistant_message") continue;
    const messageId = item.messageId;
    let start = index;
    if (messageId) {
      // 只把紧邻的同 messageId 归为同一最后回复段；被工具隔开的同 ID 属于前置独立回复段。
      while (start > 0) {
        const prev = slice[start - 1]!.entry.item;
        if (prev.type !== "assistant_message" || prev.messageId !== messageId) break;
        start -= 1;
      }
    }
    return { start, end: index };
  }
  return null;
}

function isTurnStillActive(turn: TurnBucket, isLastTurn: boolean, isAgentRunning: boolean): boolean {
  if (!isLastTurn) return false;
  if (isAgentRunning) return true;
  for (const { entry } of turn.entries) {
    if (entry.streaming) return true;
    if (entry.item.type === "tool_call" && entry.item.status === "running") return true;
  }
  return false;
}

// --- 结构共享等价判断（让未变化的历史行在流式更新时复用旧对象、0 次重渲染）---

function sameWorkMember(a: WorkMember, b: WorkMember): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "tool_call" && b.kind === "tool_call") {
    return a.call === b.call;
  }
  if (a.kind === "reasoning" && b.kind === "reasoning") {
    return a.text === b.text && a.streaming === b.streaming && a.durationMs === b.durationMs;
  }
  return false;
}

function sameWorkGroup(a: WorkGroup, b: WorkGroup): boolean {
  if (
    a.key !== b.key ||
    a.status !== b.status ||
    a.currentStep !== b.currentStep ||
    a.summaryText !== b.summaryText ||
    a.failedCount !== b.failedCount ||
    a.reasoningOnly !== b.reasoningOnly ||
    a.members.length !== b.members.length
  ) {
    return false;
  }
  for (let i = 0; i < a.members.length; i += 1) {
    if (!sameWorkMember(a.members[i]!, b.members[i]!)) return false;
  }
  return true;
}

function sameThinkingGroup(a: ThinkingGroup, b: ThinkingGroup): boolean {
  return (
    a.key === b.key &&
    a.combinedText === b.combinedText &&
    a.streaming === b.streaming &&
    a.durationMs === b.durationMs
  );
}

function sameFailedToolRow(a: FailedToolRow, b: FailedToolRow): boolean {
  return a.key === b.key && a.call === b.call;
}

function sameFoldedTurnPart(a: FoldedTurnPart, b: FoldedTurnPart): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "work_group" && b.kind === "work_group") return sameWorkGroup(a, b);
  if (a.kind === "thinking" && b.kind === "thinking") return sameThinkingGroup(a, b);
  if (a.kind === "failed_tool" && b.kind === "failed_tool") return sameFailedToolRow(a, b);
  if (a.kind === "assistant_message" && b.kind === "assistant_message") return a.text === b.text;
  return false;
}

function sameFoldedTurn(a: FoldedTurn, b: FoldedTurn): boolean {
  if (
    a.key !== b.key ||
    a.summaryText !== b.summaryText ||
    a.failedCount !== b.failedCount ||
    a.parts.length !== b.parts.length
  ) {
    return false;
  }
  for (let i = 0; i < a.parts.length; i += 1) {
    if (!sameFoldedTurnPart(a.parts[i]!, b.parts[i]!)) return false;
  }
  return true;
}

function roleSignatureSuffix(role: ItemRole): string {
  if (role.kind === "hidden") return `hidden:${role.containerKey}`;
  if ("key" in role) return `${role.kind}:${role.key}`;
  return role.kind;
}

/**
 * 纯函数编译整份时间线副本的分段模型。
 * 复杂度：O(N)，N 为当前副本窗口内的时间线条数；支持传入 previous 做结构共享复用未变化的行对象。
 */
export function compileGroupingModel(input: {
  agentId: string;
  entries: readonly TimelineEntry[];
  prefs: GroupingPreferences;
  isAgentRunning: boolean;
  previous?: CompiledGroupingModel;
}): CompiledGroupingModel {
  const { agentId, entries, prefs, isAgentRunning, previous } = input;
  const groupsByKey = new Map<string, WorkGroup>();
  const thinkingByKey = new Map<string, ThinkingGroup>();
  const failedByKey = new Map<string, FailedToolRow>();
  const turnsByKey = new Map<string, FoldedTurn>();

  const roleByCallId = new Map<string, ItemRole>();
  const assistantSegmentsByMessageId = new Map<string, AssistantRoleRecord[]>();
  const reasoningByFingerprint = new Map<string, ReasoningRoleEntry[]>();
  const streamingReasonings: ReasoningRoleEntry[] = [];
  const signatureTokens: string[] = [];

  const registerRole = (entry: TimelineEntry, role: ItemRole) => {
    const item = entry.item;
    if (item.type === "tool_call" && !isAgentMessagePrompt(item)) {
      roleByCallId.set(item.callId, role);
      signatureTokens.push(`c:${item.callId}=${roleSignatureSuffix(role)}`);
    } else if (item.type === "reasoning") {
      // 按 item 引用缓存已完成思考的全文指纹，避免每次重编译重复哈希历史长思考。
      const fingerprint = cachedItemTextFingerprint(item);
      const record: ReasoningRoleEntry = {
        text: item.text,
        fingerprint,
        role,
      };
      const list = reasoningByFingerprint.get(fingerprint);
      if (list) list.push(record);
      else reasoningByFingerprint.set(fingerprint, [record]);
      if (entry.streaming && item.text.trim()) streamingReasonings.push(record);
      const fpPart = entry.streaming ? "streaming" : fingerprint;
      signatureTokens.push(`r:${entry.seqStart}=${roleSignatureSuffix(role)}:${fpPart}`);
    } else if (item.type === "assistant_message" && item.messageId) {
      // 被其他条目隔开的同 messageId 回复段各自独立登记，隐藏前须与对应段全文完全一致。
      const segmentList = assistantSegmentsByMessageId.get(item.messageId) ?? [];
      const segmentKey = `${item.messageId}#${segmentList.length}`;
      segmentList.push({ segmentKey, role, text: item.text });
      assistantSegmentsByMessageId.set(item.messageId, segmentList);
      const fpPart = role.kind === "passthrough" ? "" : `:${cachedItemTextFingerprint(item)}`;
      signatureTokens.push(`m:${segmentKey}=${roleSignatureSuffix(role)}${fpPart}`);
    }
  };

  const turns = splitTurns(entries);

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex]!;
    const isLastTurn = turnIndex === turns.length - 1;
    const activeTurn = isTurnStillActive(turn, isLastTurn, isAgentRunning);
    const lastReply = findLastAssistantRange(turn.entries);

    // Codex 模式：有可折叠条目的已完成轮次生成一个摘要；无 messageId 回复与空白思考不参与折叠。
    const canFoldTurn = prefs.turnFold === "codex" && !activeTurn && lastReply !== null && lastReply.start > 0;
    const foldableEntries: IndexedEntry[] = [];
    if (canFoldTurn) {
      for (let i = 0; i < lastReply.start; i += 1) {
        const candidate = turn.entries[i]!;
        const item = candidate.entry.item;
        if (item.type === "tool_call" && !isAgentMessagePrompt(item)) {
          foldableEntries.push(candidate);
        } else if (item.type === "reasoning" && item.text.trim()) {
          foldableEntries.push(candidate);
        } else if (item.type === "assistant_message" && item.messageId) {
          foldableEntries.push(candidate);
        }
      }
    }

    if (canFoldTurn && foldableEntries.length > 0) {
      let emittedTurnHead = false;
      const segmented = segmentRange(agentId, turn.turnKey, foldableEntries, prefs);
      const { text: summaryText, failedCount } = formatTurnSummary(segmented.parts);
      const foldedTurn: FoldedTurn = {
        kind: "folded_turn",
        key: turn.turnKey,
        summaryText,
        failedCount,
        parts: segmented.parts,
      };
      turnsByKey.set(foldedTurn.key, foldedTurn);

      for (const part of segmented.parts) {
        if (part.kind === "work_group") groupsByKey.set(part.key, part);
        else if (part.kind === "thinking") thinkingByKey.set(part.key, part);
        else if (part.kind === "failed_tool") failedByKey.set(part.key, part);
      }

      const foldableSet = new Set(foldableEntries.map((item) => item.entry));
      for (let i = 0; i < turn.entries.length; i += 1) {
        const entry = turn.entries[i]!.entry;
        const item = entry.item;

        if (foldableSet.has(entry)) {
          if (!emittedTurnHead) {
            emittedTurnHead = true;
            registerRole(entry, { kind: "turn_head", agentId, key: foldedTurn.key });
          } else {
            registerRole(entry, { kind: "hidden", agentId, containerKey: foldedTurn.key });
          }
          continue;
        }

        if (item.type === "assistant_message") {
          registerRole(entry, { kind: "passthrough", agentId });
        }
      }
      continue;
    }

    // 非 Codex 折叠（Claude 模式 / 进行中轮次 / 无前置可折叠项）
    const segmented = segmentRange(agentId, turn.turnKey, turn.entries, prefs);
    const headRoleByEntry = new Map<TimelineEntry, ItemRole>();
    const hiddenContainerByEntry = new Map<TimelineEntry, string>();

    for (let p = 0; p < segmented.parts.length; p += 1) {
      const part = segmented.parts[p]!;
      const partEntryList = segmented.partEntries[p]!;
      if (part.kind === "assistant_message") {
        for (const entry of partEntryList) {
          registerRole(entry, { kind: "passthrough", agentId });
        }
        continue;
      }

      const firstEntry = partEntryList[0]!;
      let containerKey = part.key;
      if (part.kind === "work_group") {
        groupsByKey.set(part.key, part);
        headRoleByEntry.set(firstEntry, { kind: "group_head", agentId, key: part.key });
      } else if (part.kind === "thinking") {
        thinkingByKey.set(part.key, part);
        headRoleByEntry.set(firstEntry, { kind: "thinking_head", agentId, key: part.key });
      } else if (part.kind === "failed_tool") {
        failedByKey.set(part.key, part);
        headRoleByEntry.set(firstEntry, { kind: "failed_call", agentId, key: part.key });
        containerKey = part.key;
      }
      for (let k = 1; k < partEntryList.length; k += 1) {
        hiddenContainerByEntry.set(partEntryList[k]!, containerKey);
      }
    }

    for (const { entry } of turn.entries) {
      const headRole = headRoleByEntry.get(entry);
      if (headRole) {
        registerRole(entry, headRole);
        continue;
      }
      const containerKey = hiddenContainerByEntry.get(entry);
      if (containerKey !== undefined) {
        registerRole(entry, { kind: "hidden", agentId, containerKey });
      }
    }
  }

  // 结构共享：未发生变化的旧行直接复用上一次的引用，供按行订阅避免多余重渲染。
  if (previous) {
    for (const [key, next] of groupsByKey) {
      const prev = previous.groupsByKey.get(key);
      if (prev && sameWorkGroup(prev, next)) groupsByKey.set(key, prev);
    }
    for (const [key, next] of thinkingByKey) {
      const prev = previous.thinkingByKey.get(key);
      if (prev && sameThinkingGroup(prev, next)) thinkingByKey.set(key, prev);
    }
    for (const [key, next] of failedByKey) {
      const prev = previous.failedByKey.get(key);
      if (prev && sameFailedToolRow(prev, next)) failedByKey.set(key, prev);
    }
    for (const [key, next] of turnsByKey) {
      const prev = previous.turnsByKey.get(key);
      if (prev && sameFoldedTurn(prev, next)) turnsByKey.set(key, prev);
    }
  }

  return {
    groupsByKey,
    thinkingByKey,
    failedByKey,
    turnsByKey,
    roleByCallId,
    assistantSegmentsByMessageId,
    reasoningByFingerprint,
    streamingReasonings,
    structuralSignature: signatureTokens.join(";"),
  };
}

export const EMPTY_COMPILED_MODEL: CompiledGroupingModel = compileGroupingModel({
  agentId: "",
  entries: [],
  prefs: { thinking: "grouped", turnFold: "claude", surfaceFailures: false },
  isAgentRunning: false,
});
