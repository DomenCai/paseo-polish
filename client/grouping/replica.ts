import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  PaseoAgentTimelineEvent,
  PaseoAgentTimelineHandle,
  PaseoAgentTimelineSubscription,
} from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { getPreferences } from "../preferences-store";
import { observeReasoningStream } from "./expansion";
import { compileGroupingModel, EMPTY_COMPILED_MODEL, isAgentMessagePrompt } from "./model";
import { textFingerprint } from "./summary";
import type {
  CompiledGroupingModel,
  GroupingPreferences,
  ItemRole,
  ReplicaSnapshot,
  TimelineEntry,
} from "./types";

type TimelinePage = Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>;
type TimelineCursor = NonNullable<TimelinePage["startCursor"]>;

const INITIAL_TAIL_LIMIT = 150;
const OLDER_PAGE_LIMIT = 200;
const RELEASE_GRACE_MS = 5000;

function readGroupingPrefs(): GroupingPreferences {
  const prefs = getPreferences();
  return {
    thinking: prefs.thinking,
    turnFold: prefs.turnFold,
    surfaceFailures: prefs.surfaceFailures,
  };
}

function parseTimestamp(value: string | undefined): number {
  if (!value) return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function pageEntryToTimelineEntry(
  raw: TimelinePage["entries"][number],
): TimelineEntry {
  return {
    seqStart: raw.seqStart,
    seqEnd: raw.seqEnd,
    timestampMs: parseTimestamp(raw.timestamp),
    turnId: raw.turnId,
    item: raw.item,
    streaming: false,
  };
}

class AgentReplica {
  readonly agentId: string;
  private readonly timeline: PaseoAgentTimelineHandle;
  private readonly onStructureChange: () => void;
  private readonly onDispose: () => void;

  private entries: TimelineEntry[] = [];
  private indexByCallId = new Map<string, number>();
  private epoch: string | null = null;
  private startCursor: TimelineCursor | null = null;
  private maxSeq = -1;
  private virtualSeq = 1_000_000_000;
  private hasOlder = false;
  private isAgentRunning = false;
  private loadingOlder = false;
  private loadingTail = false;
  private ready = false;
  private disposed = false;

  private refCount = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private subscription: PaseoAgentTimelineSubscription | null = null;
  private listeners = new Set<() => void>();

  private snapshot: ReplicaSnapshot = {
    version: 0,
    ready: false,
    hasOlder: false,
    model: EMPTY_COMPILED_MODEL,
  };

  constructor(
    agentId: string,
    timeline: PaseoAgentTimelineHandle,
    onStructureChange: () => void,
    onDispose: () => void,
  ) {
    this.agentId = agentId;
    this.timeline = timeline;
    this.onStructureChange = onStructureChange;
    this.onDispose = onDispose;
  }

  getSnapshot = (): ReplicaSnapshot => this.snapshot;

  get isRunning(): boolean {
    return this.isAgentRunning;
  }

  get model(): CompiledGroupingModel {
    return this.snapshot.model;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  retain(): () => void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.refCount += 1;
    if (this.refCount === 1 && !this.subscription) {
      this.start();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0 && !this.disposed) {
        this.releaseTimer = setTimeout(() => {
          this.releaseTimer = null;
          if (this.refCount === 0) this.dispose();
        }, RELEASE_GRACE_MS);
      }
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    const sub = this.subscription;
    this.subscription = null;
    sub?.();
    this.listeners.clear();
    this.onDispose();
  }

  recompile(prefs: GroupingPreferences = readGroupingPrefs()): void {
    if (this.disposed) return;
    const prevSignature = this.snapshot.model.structuralSignature;
    const nextModel = compileGroupingModel({
      agentId: this.agentId,
      entries: this.entries,
      prefs,
      isAgentRunning: this.isAgentRunning,
    });
    this.snapshot = {
      version: this.snapshot.version + 1,
      ready: this.ready,
      hasOlder: this.hasOlder,
      model: nextModel,
    };
    for (const listener of this.listeners) listener();
    if (nextModel.structuralSignature !== prevSignature) {
      this.onStructureChange();
    }
  }

  /**
   * 实时消抖：当副本尾部正处于开放工作组时，提前乐观吸收新到达的流式 tool_call，
   * 避免宿主先于 timeline.subscribe 渲染导致的短暂单行跳动。
   */
  tryOptimisticAbsorb(call: ToolCallTimelineItem): boolean {
    if (this.disposed || !this.ready) return false;
    if (!this.snapshot.model.tailOpenWorkGroupKey) return false;
    if (this.indexByCallId.has(call.callId)) return false;

    const seq = this.nextVirtualSeq();
    this.closeTrailingStreamingReasoning(Date.now());
    const entry: TimelineEntry = {
      seqStart: seq,
      seqEnd: seq,
      timestampMs: Date.now(),
      turnId: this.entries[this.entries.length - 1]?.turnId,
      item: call,
      optimistic: true,
      streaming: call.status === "running",
    };
    this.entries.push(entry);
    this.indexByCallId.set(call.callId, this.entries.length - 1);
    this.recompileWithoutStructureNotify();
    return true;
  }

  /** 向前翻页加载更早的历史时间线。 */
  requestOlderHistory(): void {
    if (this.disposed || !this.ready || !this.hasOlder || this.loadingOlder || !this.startCursor) {
      return;
    }
    this.loadingOlder = true;
    const cursor = this.startCursor;
    const expectedEpoch = this.epoch;
    void this.timeline
      .refetch({
        direction: "before",
        cursor,
        projection: "projected",
        limit: OLDER_PAGE_LIMIT,
        wholeTurns: true,
      })
      .then((page) => {
        this.loadingOlder = false;
        if (this.disposed || page.error) return;
        if (expectedEpoch !== null && page.epoch !== expectedEpoch) {
          void this.fetchTail(true);
          return;
        }
        this.mergeOlderPage(page);
      })
      .catch(() => {
        this.loadingOlder = false;
      });
  }

  private start(): void {
    this.subscription = this.timeline.subscribe((event) => {
      this.handleEvent(event);
    });
    void this.subscription.ready.catch(() => {});
    void this.fetchTail(true);
  }

  private async fetchTail(replace: boolean): Promise<void> {
    if (this.disposed || this.loadingTail) return;
    this.loadingTail = true;
    try {
      const page = await this.timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: INITIAL_TAIL_LIMIT,
        wholeTurns: true,
      });
      if (this.disposed || page.error) return;
      this.applyTailPage(page, replace);
    } finally {
      this.loadingTail = false;
    }
  }

  private applyTailPage(page: TimelinePage, replace: boolean): void {
    const epochChanged = this.epoch !== null && this.epoch !== page.epoch;
    this.epoch = page.epoch;
    if (page.agent) {
      this.isAgentRunning = page.agent.status === "running";
    }
    const incoming = page.entries.map(pageEntryToTimelineEntry);

    if (replace || epochChanged || this.entries.length === 0) {
      this.entries = incoming;
      this.startCursor = page.startCursor;
      this.hasOlder = page.hasOlder;
    } else {
      // subscription_restored 补拉：按 seqStart 合并尾部新条目，保留更早的历史分页。
      const incomingMinSeq = incoming[0]?.seqStart ?? Number.MAX_SAFE_INTEGER;
      const keptOlder = this.entries.filter(
        (entry) => !entry.optimistic && entry.seqStart < incomingMinSeq,
      );
      this.entries = [...keptOlder, ...incoming];
      if (!this.startCursor && page.startCursor) {
        this.startCursor = page.startCursor;
        this.hasOlder = page.hasOlder;
      }
    }

    this.rebuildIndexes();
    this.ready = true;
    this.recompile();
  }

  private mergeOlderPage(page: TimelinePage): void {
    const incoming = page.entries.map(pageEntryToTimelineEntry);
    if (incoming.length === 0) {
      this.hasOlder = false;
      this.recompile();
      return;
    }
    const existingMinSeq = this.entries[0]?.seqStart ?? Number.MAX_SAFE_INTEGER;
    const prefix = incoming.filter((entry) => entry.seqEnd < existingMinSeq);
    this.entries = [...prefix, ...this.entries];
    this.startCursor = page.startCursor;
    this.hasOlder = page.hasOlder;
    this.rebuildIndexes();
    this.recompile();
  }

  private handleEvent(event: PaseoAgentTimelineEvent): void {
    if (this.disposed) return;
    const inner = event.event;

    if (inner.type === "replacement") {
      this.epoch = inner.epoch;
      this.entries = [];
      this.indexByCallId.clear();
      this.startCursor = null;
      this.maxSeq = -1;
      this.hasOlder = false;
      void this.fetchTail(true);
      return;
    }

    if (inner.type === "subscription_restored") {
      void this.fetchTail(false);
      return;
    }

    if (inner.type === "error") {
      return;
    }

    if (inner.type === "turn_started") {
      this.isAgentRunning = true;
      this.recompile();
      return;
    }

    if (
      inner.type === "turn_completed" ||
      inner.type === "turn_failed" ||
      inner.type === "turn_canceled"
    ) {
      this.isAgentRunning = false;
      this.closeTrailingStreamingReasoning(parseTimestamp("timestamp" in event ? event.timestamp : undefined));
      this.recompile();
      return;
    }

    if (inner.type !== "timeline") return;

    const eventEpoch = "epoch" in event ? event.epoch : undefined;
    const eventSeq = "seq" in event ? event.seq : undefined;
    const timestampMs = parseTimestamp("timestamp" in event ? event.timestamp : undefined);

    if (eventEpoch && this.epoch && eventEpoch !== this.epoch) {
      void this.fetchTail(true);
      return;
    }
    if (eventSeq !== undefined && eventSeq <= this.maxSeq) {
      return;
    }

    const seq = eventSeq ?? this.nextVirtualSeq();
    if (eventSeq !== undefined && eventSeq > this.maxSeq) {
      this.maxSeq = eventSeq;
    }

    this.applyLiveItem(inner.item, seq, timestampMs, inner.turnId);
    this.recompile();
  }

  private applyLiveItem(
    item: AgentTimelineItem,
    seq: number,
    timestampMs: number,
    turnId: string | undefined,
  ): void {
    if (item.type === "tool_call" && !isAgentMessagePrompt(item)) {
      this.closeTrailingStreamingReasoning(timestampMs);
      const existingIndex = this.indexByCallId.get(item.callId);
      if (existingIndex !== undefined) {
        const prev = this.entries[existingIndex]!;
        this.entries[existingIndex] = {
          ...prev,
          seqEnd: Math.max(prev.seqEnd, seq),
          timestampMs,
          turnId: turnId ?? prev.turnId,
          item,
          optimistic: false,
          streaming: item.status === "running",
        };
        return;
      }
      this.entries.push({
        seqStart: seq,
        seqEnd: seq,
        timestampMs,
        turnId,
        item,
        streaming: item.status === "running",
      });
      this.indexByCallId.set(item.callId, this.entries.length - 1);
      return;
    }

    if (item.type === "reasoning") {
      const last = this.entries[this.entries.length - 1];
      if (
        last &&
        last.item.type === "reasoning" &&
        last.streaming &&
        (turnId === undefined || last.turnId === undefined || last.turnId === turnId)
      ) {
        const mergedText = `${last.item.text}${item.text}`;
        last.item = { type: "reasoning", text: mergedText };
        last.seqEnd = Math.max(last.seqEnd, seq);
        last.timestampMs = timestampMs;
        this.recordReasoningObservation(last, true, timestampMs);
        return;
      }
      const nextEntry: TimelineEntry = {
        seqStart: seq,
        seqEnd: seq,
        timestampMs,
        turnId,
        item,
        streaming: true,
      };
      this.entries.push(nextEntry);
      this.recordReasoningObservation(nextEntry, true, timestampMs);
      return;
    }

    if (item.type === "assistant_message") {
      this.closeTrailingStreamingReasoning(timestampMs);
      const last = this.entries[this.entries.length - 1];
      if (
        last &&
        last.item.type === "assistant_message" &&
        last.item.messageId === item.messageId &&
        (turnId === undefined || last.turnId === undefined || last.turnId === turnId)
      ) {
        last.item = { ...last.item, text: `${last.item.text}${item.text}` };
        last.seqEnd = Math.max(last.seqEnd, seq);
        last.timestampMs = timestampMs;
        return;
      }
      this.entries.push({
        seqStart: seq,
        seqEnd: seq,
        timestampMs,
        turnId,
        item,
        streaming: false,
      });
      return;
    }

    // 其余类型（user_message / todo / error / notification / compaction / agentMessage prompt）
    this.closeTrailingStreamingReasoning(timestampMs);
    this.entries.push({
      seqStart: seq,
      seqEnd: seq,
      timestampMs,
      turnId,
      item,
      streaming: false,
    });
  }

  private closeTrailingStreamingReasoning(atMs: number): void {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i]!;
      if (entry.item.type === "reasoning" && entry.streaming) {
        entry.streaming = false;
        this.recordReasoningObservation(entry, false, atMs);
      } else if (entry.item.type !== "reasoning") {
        break;
      }
    }
  }

  private recordReasoningObservation(entry: TimelineEntry, streaming: boolean, atMs: number): void {
    // 独立思考段与组内思考成员分别记录，保证两种模式都能拿到本机实时耗时。
    const firstSeq = this.findAdjacentReasoningStartSeq(entry);
    observeReasoningStream(this.agentId, `t:${firstSeq}`, streaming, atMs);
    observeReasoningStream(this.agentId, `mr:${entry.seqStart}`, streaming, atMs);
  }

  private findAdjacentReasoningStartSeq(target: TimelineEntry): number {
    const index = this.entries.lastIndexOf(target);
    if (index <= 0) return target.seqStart;
    let cursor = index;
    while (cursor > 0 && this.entries[cursor - 1]!.item.type === "reasoning") {
      cursor -= 1;
    }
    return this.entries[cursor]!.seqStart;
  }

  private rebuildIndexes(): void {
    this.indexByCallId.clear();
    let maxSeq = -1;
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i]!;
      if (!entry.optimistic && entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
      if (entry.item.type === "tool_call" && !isAgentMessagePrompt(entry.item)) {
        this.indexByCallId.set(entry.item.callId, i);
      }
    }
    this.maxSeq = maxSeq;
  }

  private recompileWithoutStructureNotify(): void {
    const nextModel = compileGroupingModel({
      agentId: this.agentId,
      entries: this.entries,
      prefs: readGroupingPrefs(),
      isAgentRunning: this.isAgentRunning,
    });
    this.snapshot = {
      version: this.snapshot.version + 1,
      ready: this.ready,
      hasOlder: this.hasOlder,
      model: nextModel,
    };
    for (const listener of this.listeners) listener();
  }

  private nextVirtualSeq(): number {
    this.virtualSeq += 1;
    return this.virtualSeq;
  }
}

/**
 * 托管所有已打开 agent 的时间线副本，并提供给 transformer 做 O(1)/轻量查询的全局索引。
 * 通过微任务游标保证单次重算周期内重复文本的 reasoning 与无 messageId 回复顺序一致。
 */
export class ReplicaManager {
  private readonly replicas = new Map<string, AgentReplica>();
  private readonly client: PluginClientContext;
  private readonly scheduleRecompute: () => void;

  private passActive = false;
  private consumedReasoningByKey = new Map<string, number>();
  private consumedAssistantByKey = new Map<string, number>();

  constructor(client: PluginClientContext, scheduleRecompute: () => void) {
    this.client = client;
    this.scheduleRecompute = scheduleRecompute;
  }

  getOrCreate(agentId: string): AgentReplica {
    let replica = this.replicas.get(agentId);
    if (!replica) {
      replica = new AgentReplica(
        agentId,
        this.client.paseo.agents.ref(agentId).timeline,
        this.scheduleRecompute,
        () => {
          if (this.replicas.get(agentId) === replica) {
            this.replicas.delete(agentId);
          }
        },
      );
      this.replicas.set(agentId, replica);
    }
    return replica;
  }

  get(agentId: string): AgentReplica | undefined {
    return this.replicas.get(agentId);
  }

  retain(agentId: string): () => void {
    return this.getOrCreate(agentId).retain();
  }

  recompileAll(prefs: GroupingPreferences): void {
    for (const replica of this.replicas.values()) {
      replica.recompile(prefs);
    }
  }

  disposeAll(): void {
    for (const replica of [...this.replicas.values()]) {
      replica.dispose();
    }
    this.replicas.clear();
  }

  lookupToolCall(call: ToolCallTimelineItem, phase: "streaming" | "complete"): ItemRole | null {
    for (const replica of this.replicas.values()) {
      const role = replica.model.roleByCallId.get(call.callId);
      if (role) return role;
    }

    // 未在任何副本命中时：仅当全局恰有 1 个运行中的活跃副本且其尾部正处于开放工作组，
    // 且当前为流式非独立失败调用时，执行乐观吸收以消除短暂的单行跳动。
    const prefs = readGroupingPrefs();
    const shouldSurfaceFailure = prefs.surfaceFailures && call.status === "failed";
    if (phase === "streaming" && !shouldSurfaceFailure) {
      let soleRunning: AgentReplica | null = null;
      let runningCount = 0;
      for (const replica of this.replicas.values()) {
        if (replica.isRunning) {
          runningCount += 1;
          soleRunning = replica;
        }
      }
      if (runningCount === 1 && soleRunning && soleRunning.tryOptimisticAbsorb(call)) {
        return { kind: "hidden", agentId: soleRunning.agentId };
      }
    }

    return null;
  }

  lookupReasoning(text: string, phase: "streaming" | "complete"): ItemRole | null {
    const trimmed = text.trim();
    if (!trimmed) {
      return { kind: "hidden", agentId: "" };
    }
    this.ensureTransformPass();
    const fp = textFingerprint(text);

    // 1. 精确指纹匹配（同一微任务重算周期内按顺序游标消费重复文本）。
    for (const replica of this.replicas.values()) {
      const candidates = replica.model.reasoningByFingerprint.get(fp);
      if (!candidates || candidates.length === 0) continue;
      const cursorKey = `${replica.agentId}\0${fp}`;
      const cursor = this.consumedReasoningByKey.get(cursorKey) ?? 0;
      const chosen = candidates[Math.min(cursor, candidates.length - 1)]!;
      this.consumedReasoningByKey.set(cursorKey, cursor + 1);
      return chosen.role;
    }

    // 2. 流式前缀互相包含匹配（应对宿主与副本增量同步的瞬时字数差）。
    if (phase === "streaming") {
      for (const replica of this.replicas.values()) {
        const list = replica.model.reasoningRoles;
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const candidate = list[i]!;
          const cTrim = candidate.text.trim();
          if (!cTrim) continue;
          if (cTrim.startsWith(trimmed) || trimmed.startsWith(cTrim)) {
            return candidate.role;
          }
          // 只向回检查末尾数条，避免长历史线性扫描。
          if (list.length - i > 6) break;
        }
      }
    }

    return null;
  }

  lookupAssistantMessage(text: string, messageId: string | undefined): ItemRole | null {
    if (messageId) {
      for (const replica of this.replicas.values()) {
        const role = replica.model.roleByMessageId.get(messageId);
        if (role) return role;
      }
      return null;
    }

    this.ensureTransformPass();
    const fp = textFingerprint(text);
    for (const replica of this.replicas.values()) {
      const candidates = replica.model.assistantRolesByFingerprint.get(fp);
      if (!candidates || candidates.length === 0) continue;
      const cursorKey = `${replica.agentId}\0${fp}`;
      const cursor = this.consumedAssistantByKey.get(cursorKey) ?? 0;
      const chosen = candidates[Math.min(cursor, candidates.length - 1)]!;
      this.consumedAssistantByKey.set(cursorKey, cursor + 1);
      return chosen;
    }
    return null;
  }

  private ensureTransformPass(): void {
    if (this.passActive) return;
    this.passActive = true;
    void Promise.resolve().then(() => {
      this.passActive = false;
      this.consumedReasoningByKey.clear();
      this.consumedAssistantByKey.clear();
    });
  }
}

let activeManager: ReplicaManager | null = null;

export function setActiveReplicaManager(manager: ReplicaManager | null): void {
  activeManager = manager;
}

export function getActiveReplicaManager(): ReplicaManager | null {
  return activeManager;
}

const EMPTY_SNAPSHOT: ReplicaSnapshot = {
  version: 0,
  ready: false,
  hasOlder: false,
  model: EMPTY_COMPILED_MODEL,
};

const noopSubscribe = () => () => {};
const getEmptySnapshot = () => EMPTY_SNAPSHOT;

/** 供时间线 renderer 订阅对应 agentId 的副本快照，并在挂载期间自动持有引用计数。 */
export function useReplicaSnapshot(agentId: string): ReplicaSnapshot {
  const manager = activeManager;

  useEffect(() => {
    if (!manager || !agentId) return;
    return manager.retain(agentId);
  }, [manager, agentId]);

  const replica = manager && agentId ? manager.getOrCreate(agentId) : null;

  const subscribe = useCallback(
    (listener: () => void) => (replica ? replica.subscribe(listener) : noopSubscribe()),
    [replica],
  );
  const getSnapshot = useCallback(
    () => (replica ? replica.getSnapshot() : getEmptySnapshot()),
    [replica],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
