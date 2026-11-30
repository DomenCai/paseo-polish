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
  ReasoningRoleEntry,
  ReplicaRowByKind,
  ReplicaRowKind,
  ReplicaRowState,
  ReplicaSnapshot,
  TimelineEntry,
} from "./types";

type TimelinePage = Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>;
type TimelineCursor = NonNullable<TimelinePage["startCursor"]>;

const INITIAL_TAIL_LIMIT = 150;
const OLDER_PAGE_LIMIT = 200;
const RELEASE_GRACE_MS = 5000;
const MAX_TAIL_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1500;
const MAX_OLDER_PAGES_PER_SESSION = 25;
const DISCOVERY_COOLDOWN_MS = 4000;
const DISCOVERY_AGENT_LIMIT = 20;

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
  epoch: string,
): TimelineEntry {
  return {
    seqStart: raw.seqStart,
    seqEnd: raw.seqEnd,
    timestampMs: parseTimestamp(raw.timestamp),
    turnId: raw.turnId,
    epoch,
    item: raw.item,
    streaming: false,
  };
}

function rowFromModel<K extends ReplicaRowKind>(
  model: CompiledGroupingModel,
  kind: K,
  key: string,
): ReplicaRowByKind[K] | undefined {
  switch (kind) {
    case "work_group":
      return model.groupsByKey.get(key) as ReplicaRowByKind[K] | undefined;
    case "thinking":
      return model.thinkingByKey.get(key) as ReplicaRowByKind[K] | undefined;
    case "failed_tool":
      return model.failedByKey.get(key) as ReplicaRowByKind[K] | undefined;
    case "folded_turn":
      return model.turnsByKey.get(key) as ReplicaRowByKind[K] | undefined;
  }
}

function rowChannelKey(kind: ReplicaRowKind, key: string): string {
  return `${kind}\0${key}`;
}

function allSameRole(roles: readonly ItemRole[]): boolean {
  if (roles.length <= 1) return true;
  const first = roles[0]!;
  for (let i = 1; i < roles.length; i += 1) {
    const cur = roles[i]!;
    if (cur.kind !== first.kind) return false;
    const firstKey = "key" in first ? first.key : "";
    const curKey = "key" in cur ? cur.key : "";
    if (firstKey !== curKey) return false;
  }
  return true;
}

export class AgentReplica {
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
  private olderPagesFetched = 0;
  private ready = false;
  private disposed = false;

  /** 单调请求代号与 epoch 代数，用于丢弃过时的尾拉/翻页响应，防止覆盖 replacement。 */
  private tailRequestId = 0;
  private epochGeneration = 0;
  private tailRetryCount = 0;
  private tailRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private refCount = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private subscription: PaseoAgentTimelineSubscription | null = null;

  /** 按 (kind, rowKey) 的细粒度订阅，仅当该行对象或分页元数据变化时才通知对应组件。 */
  private rowListeners = new Map<string, Set<() => void>>();
  private rowStateCache = new Map<string, ReplicaRowState<ReplicaRowKind>>();

  private snapshot: ReplicaSnapshot = {
    version: 0,
    ready: false,
    hasOlder: false,
    oldestSeq: null,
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

  subscribeRow(kind: ReplicaRowKind, key: string, listener: () => void): () => void {
    const channel = rowChannelKey(kind, key);
    let set = this.rowListeners.get(channel);
    if (!set) {
      set = new Set();
      this.rowListeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.rowListeners.delete(channel);
        this.rowStateCache.delete(channel);
      }
    };
  }

  getRowState<K extends ReplicaRowKind>(kind: K, key: string): ReplicaRowState<K> {
    const channel = rowChannelKey(kind, key);
    const cached = this.rowStateCache.get(channel) as ReplicaRowState<K> | undefined;
    const row = rowFromModel(this.snapshot.model, kind, key);
    const ready = this.snapshot.ready;
    const hasOlder = this.snapshot.hasOlder;
    const oldestSeq = this.snapshot.oldestSeq;

    if (
      cached &&
      cached.row === row &&
      cached.ready === ready &&
      cached.hasOlder === hasOlder &&
      cached.oldestSeq === oldestSeq
    ) {
      return cached;
    }

    const next: ReplicaRowState<K> = { row, ready, hasOlder, oldestSeq };
    this.rowStateCache.set(channel, next);
    return next;
  }

  retain(): () => void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.refCount += 1;
    if (this.refCount === 1 && !this.subscription) {
      this.start();
    } else if (!this.ready && this.tailRetryTimer === null) {
      this.tailRetryCount = 0;
      void this.fetchTail(true);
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

  /** 用外部预先拉取的尾页激活副本（例如 Codex 纯多段回复会话发现时）。 */
  hydrateFromDiscoveryPage(page: TimelinePage): void {
    if (this.disposed) return;
    if (!this.subscription) {
      this.subscription = this.timeline.subscribe((event) => {
        this.handleEvent(event);
      });
      void this.subscription.ready.catch((error) => {
        console.warn("[polish-v2] timeline subscribe failed", { agentId: this.agentId, error });
      });
    }
    this.applyTailPage(page, true);
    // 给宿主重算和 TurnSummaryRenderer 挂载留出窗口；若无人 retain 则按宽限自动释放。
    if (this.refCount === 0 && this.releaseTimer === null) {
      this.releaseTimer = setTimeout(() => {
        this.releaseTimer = null;
        if (this.refCount === 0) this.dispose();
      }, RELEASE_GRACE_MS);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.tailRetryTimer !== null) {
      clearTimeout(this.tailRetryTimer);
      this.tailRetryTimer = null;
    }
    const sub = this.subscription;
    this.subscription = null;
    sub?.();
    this.rowListeners.clear();
    this.rowStateCache.clear();
    this.onDispose();
  }

  recompile(prefs: GroupingPreferences = readGroupingPrefs()): void {
    if (this.disposed) return;
    const prevSnapshot = this.snapshot;
    const prevModel = prevSnapshot.model;
    const nextModel = compileGroupingModel({
      agentId: this.agentId,
      entries: this.entries,
      prefs,
      isAgentRunning: this.isAgentRunning,
      previous: prevModel,
    });
    const oldestSeq = this.entries[0]?.seqStart ?? null;
    this.snapshot = {
      version: prevSnapshot.version + 1,
      ready: this.ready,
      hasOlder: this.hasOlder,
      oldestSeq,
      model: nextModel,
    };

    const metaChanged =
      prevSnapshot.ready !== this.ready ||
      prevSnapshot.hasOlder !== this.hasOlder ||
      prevSnapshot.oldestSeq !== oldestSeq;

    // 仅通知受影响的行订阅者：历史中对象引用未变的组 0 次重渲染。
    for (const [channel, listeners] of this.rowListeners) {
      const sep = channel.indexOf("\0");
      const kind = channel.slice(0, sep) as ReplicaRowKind;
      const key = channel.slice(sep + 1);
      const prevRow = rowFromModel(prevModel, kind, key);
      const nextRow = rowFromModel(nextModel, kind, key);
      const needsMetaUpdate = metaChanged && nextRow === undefined;
      if (prevRow !== nextRow || needsMetaUpdate) {
        this.rowStateCache.delete(channel);
        for (const listener of listeners) listener();
      }
    }

    if (nextModel.structuralSignature !== prevModel.structuralSignature) {
      this.onStructureChange();
    }
  }

  /** 向前翻页加载更早的历史时间线。 */
  requestOlderHistory(): void {
    if (
      this.disposed ||
      !this.ready ||
      !this.hasOlder ||
      this.loadingOlder ||
      !this.startCursor ||
      this.olderPagesFetched >= MAX_OLDER_PAGES_PER_SESSION
    ) {
      return;
    }
    this.loadingOlder = true;
    const cursor = this.startCursor;
    const expectedGen = this.epochGeneration;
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
        if (this.disposed || expectedGen !== this.epochGeneration) return;
        if (page.error) {
          console.warn("[polish-v2] timeline older page failed", {
            agentId: this.agentId,
            error: page.error,
          });
          return;
        }
        if (expectedEpoch !== null && page.epoch !== expectedEpoch) {
          this.resetForNewEpoch(page.epoch);
          void this.fetchTail(true);
          return;
        }
        this.olderPagesFetched += 1;
        this.mergeOlderPage(page);
      })
      .catch((error) => {
        this.loadingOlder = false;
        console.warn("[polish-v2] timeline older page rejected", {
          agentId: this.agentId,
          error,
        });
      });
  }

  /** 测试与诊断接口：手动注入实时事件（与线上 subscribe 路径完全一致）。 */
  ingestEvent(event: PaseoAgentTimelineEvent): void {
    this.handleEvent(event);
  }

  /** 测试与诊断接口：应用拉取到的尾页。 */
  ingestTailPage(page: TimelinePage, replace: boolean): void {
    this.applyTailPage(page, replace);
  }

  private start(): void {
    this.subscription = this.timeline.subscribe((event) => {
      this.handleEvent(event);
    });
    void this.subscription.ready.catch((error) => {
      console.warn("[polish-v2] timeline subscribe failed", { agentId: this.agentId, error });
    });
    void this.fetchTail(true);
  }

  private resetForNewEpoch(newEpoch: string): void {
    this.epochGeneration += 1;
    this.epoch = newEpoch;
    this.entries = [];
    this.indexByCallId.clear();
    this.startCursor = null;
    this.maxSeq = -1;
    this.hasOlder = false;
    this.olderPagesFetched = 0;
    this.loadingOlder = false;
    this.ready = false;
    if (this.tailRetryTimer !== null) {
      clearTimeout(this.tailRetryTimer);
      this.tailRetryTimer = null;
    }
  }

  private scheduleTailRetry(replace: boolean): void {
    if (this.disposed || this.tailRetryTimer !== null) return;
    if (this.tailRetryCount >= MAX_TAIL_RETRIES) return;
    const delay = BASE_RETRY_DELAY_MS * 2 ** this.tailRetryCount;
    this.tailRetryCount += 1;
    this.tailRetryTimer = setTimeout(() => {
      this.tailRetryTimer = null;
      if (!this.disposed) void this.fetchTail(replace);
    }, delay);
  }

  private async fetchTail(replace: boolean): Promise<void> {
    if (this.disposed) return;
    if (this.tailRetryTimer !== null) {
      clearTimeout(this.tailRetryTimer);
      this.tailRetryTimer = null;
    }
    const reqId = ++this.tailRequestId;
    const expectedGen = this.epochGeneration;
    try {
      const page = await this.timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: INITIAL_TAIL_LIMIT,
        wholeTurns: true,
      });
      if (this.disposed || reqId !== this.tailRequestId || expectedGen !== this.epochGeneration) {
        return;
      }
      if (page.error) {
        console.warn("[polish-v2] timeline tail refetch returned error", {
          agentId: this.agentId,
          error: page.error,
        });
        this.scheduleTailRetry(replace);
        return;
      }
      this.tailRetryCount = 0;
      this.applyTailPage(page, replace);
    } catch (error) {
      if (this.disposed || reqId !== this.tailRequestId || expectedGen !== this.epochGeneration) {
        return;
      }
      console.warn("[polish-v2] timeline tail refetch rejected", {
        agentId: this.agentId,
        error,
      });
      this.scheduleTailRetry(replace);
    }
  }

  private applyTailPage(page: TimelinePage, replace: boolean): void {
    const epochChanged = this.epoch !== null && this.epoch !== page.epoch;
    if (epochChanged) {
      this.epochGeneration += 1;
      this.olderPagesFetched = 0;
    }
    this.epoch = page.epoch;
    if (page.agent) {
      this.isAgentRunning = page.agent.status === "running";
    }

    const incoming = page.entries.map((entry) => pageEntryToTimelineEntry(entry, page.epoch));
    const pageMaxSeq = Math.max(
      page.window?.maxSeq ?? -1,
      incoming.length > 0 ? incoming[incoming.length - 1]!.seqEnd : -1,
    );

    // 保留同 epoch 中已先到达但序号大于当前页尾的实时事件，绝不让滞后的尾页覆盖新事件。
    const newerLiveEntries: TimelineEntry[] = [];
    const newerToolByCallId = new Map<string, TimelineEntry>();
    if (!epochChanged) {
      for (const existing of this.entries) {
        const sameEpoch = existing.epoch === undefined || existing.epoch === page.epoch;
        if (!sameEpoch) continue;
        if (existing.item.type === "tool_call" && !isAgentMessagePrompt(existing.item)) {
          if (existing.seqEnd > pageMaxSeq) {
            newerToolByCallId.set(existing.item.callId, existing);
          }
        }
        if (existing.seqStart > pageMaxSeq) {
          newerLiveEntries.push(existing);
        }
      }
    }

    // 若某个 callId 在尾页里有旧状态，而本地实时流已收到更新的 seqEnd，保留较新的本地版本。
    const mergedIncoming = incoming.map((entry) => {
      if (entry.item.type === "tool_call" && !isAgentMessagePrompt(entry.item)) {
        const newer = newerToolByCallId.get(entry.item.callId);
        if (newer && newer.seqEnd > entry.seqEnd) {
          return {
            ...newer,
            seqStart: entry.seqStart,
            epoch: page.epoch,
          };
        }
      }
      return entry;
    });

    const incomingCallIds = new Set<string>();
    for (const entry of mergedIncoming) {
      if (entry.item.type === "tool_call" && !isAgentMessagePrompt(entry.item)) {
        incomingCallIds.add(entry.item.callId);
      }
    }
    const trailingLive = newerLiveEntries.filter((entry) => {
      if (entry.item.type === "tool_call" && !isAgentMessagePrompt(entry.item)) {
        return !incomingCallIds.has(entry.item.callId);
      }
      return true;
    });

    if (replace || epochChanged || this.entries.length === 0) {
      this.entries = [...mergedIncoming, ...trailingLive];
      this.startCursor = page.startCursor;
      this.hasOlder = page.hasOlder;
    } else {
      const incomingMinSeq = mergedIncoming[0]?.seqStart ?? Number.MAX_SAFE_INTEGER;
      const keptOlder = this.entries.filter((entry) => entry.seqEnd < incomingMinSeq);
      this.entries = [...keptOlder, ...mergedIncoming, ...trailingLive];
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
    const incoming = page.entries.map((entry) => pageEntryToTimelineEntry(entry, page.epoch));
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
      this.resetForNewEpoch(inner.epoch);
      this.recompile();
      void this.fetchTail(true);
      return;
    }

    if (inner.type === "subscription_restored") {
      this.tailRetryCount = 0;
      void this.fetchTail(false);
      return;
    }

    if (inner.type === "error") {
      console.warn("[polish-v2] timeline stream error", {
        agentId: this.agentId,
        error: inner.error,
      });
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
      this.closeTrailingStreamingReasoning(
        parseTimestamp("timestamp" in event ? event.timestamp : undefined),
      );
      this.recompile();
      return;
    }

    if (inner.type !== "timeline") return;

    const eventEpoch = "epoch" in event ? event.epoch : undefined;
    const eventSeq = "seq" in event ? event.seq : undefined;
    const timestampMs = parseTimestamp("timestamp" in event ? event.timestamp : undefined);

    if (eventEpoch && this.epoch && eventEpoch !== this.epoch) {
      this.resetForNewEpoch(eventEpoch);
      void this.fetchTail(true);
      return;
    }
    if (eventEpoch && !this.epoch) {
      this.epoch = eventEpoch;
    }
    if (eventSeq !== undefined && eventSeq <= this.maxSeq) {
      return;
    }

    const seq = eventSeq ?? this.nextVirtualSeq();
    if (eventSeq !== undefined && eventSeq > this.maxSeq) {
      this.maxSeq = eventSeq;
    }

    this.applyLiveItem(inner.item, seq, timestampMs, inner.turnId, eventEpoch ?? this.epoch ?? undefined);
    this.recompile();
  }

  private applyLiveItem(
    item: AgentTimelineItem,
    seq: number,
    timestampMs: number,
    turnId: string | undefined,
    epoch: string | undefined,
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
          epoch: epoch ?? prev.epoch,
          item,
          streaming: item.status === "running",
        };
        return;
      }
      this.entries.push({
        seqStart: seq,
        seqEnd: seq,
        timestampMs,
        turnId,
        epoch,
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
        epoch,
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
        epoch,
        item,
        streaming: false,
      });
      return;
    }

    this.closeTrailingStreamingReasoning(timestampMs);
    this.entries.push({
      seqStart: seq,
      seqEnd: seq,
      timestampMs,
      turnId,
      epoch,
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
      if (entry.seqEnd < 1_000_000_000 && entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
      if (entry.item.type === "tool_call" && !isAgentMessagePrompt(entry.item)) {
        this.indexByCallId.set(entry.item.callId, i);
      }
    }
    this.maxSeq = maxSeq;
  }

  private nextVirtualSeq(): number {
    this.virtualSeq += 1;
    return this.virtualSeq;
  }
}

/**
 * 托管所有已打开 agent 的时间线副本，并提供严格归属验证的全局查询接口给 transformer。
 * 原则：只有明确确认“当前 agent 的当前条目”归属时才返回角色；确认不了返回 null 降级显示。
 */
export class ReplicaManager {
  private readonly replicas = new Map<string, AgentReplica>();
  private readonly client: PluginClientContext;
  private readonly scheduleRecompute: () => void;

  private fullRecomputePass = false;
  private consumedReasoningByKey = new Map<string, number>();
  private consumedAssistantByKey = new Map<string, number>();

  private discoveryInFlight = false;
  private lastDiscoveryAt = 0;
  private pendingDiscoveryTargets = new Map<string, { messageId?: string; fingerprint: string }>();

  constructor(client: PluginClientContext, scheduleRecompute: () => void) {
    this.client = client;
    this.scheduleRecompute = scheduleRecompute;
  }

  /** 标记接下来同步运行的宿主重算为全量遍历（顺序游标仅在此时启用，并在微任务结束后自动清空）。 */
  beginFullRecomputePass(): void {
    this.fullRecomputePass = true;
    this.consumedReasoningByKey.clear();
    this.consumedAssistantByKey.clear();
    void Promise.resolve().then(() => {
      this.fullRecomputePass = false;
      this.consumedReasoningByKey.clear();
      this.consumedAssistantByKey.clear();
    });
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
    this.pendingDiscoveryTargets.clear();
  }

  /**
   * 仅通过 callId 精确匹配已建副本；绝不做跨 agent 乐观吸收。
   * 未命中或（极罕见地）跨多副本冲突时返回 null，由 transformer 降级显示单条行并引导建立副本。
   */
  lookupToolCall(call: ToolCallTimelineItem): ItemRole | null {
    let matched: ItemRole | null = null;
    for (const replica of this.replicas.values()) {
      const role = replica.model.roleByCallId.get(call.callId);
      if (!role) continue;
      if (matched) return null;
      matched = role;
    }
    return matched;
  }

  /**
   * 严格归属的 reasoning 查找：
   * 1. 跨多个不同 agent 命中同一文本指纹 -> 无法确认归属 -> 返回 null 降级显示。
   * 2. 同 agent 内多条相同文本且角色不一致时：
   *    - streaming 态只匹配活跃流式条目（且角色需唯一），绝不用历史第 1 段的游标把实时段误隐藏；
   *    - complete 态仅在插件主动触发的全量重算周期内按顺序游标消费，增量单条进入时不猜位置。
   * 3. streaming 前缀匹配只匹配活跃流式条目，且须归属唯一 agent。
   */
  lookupReasoning(text: string, phase: "streaming" | "complete"): ItemRole | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const fp = textFingerprint(text);
    const matchesByAgent: Array<{ agentId: string; candidates: readonly ReasoningRoleEntry[] }> = [];
    for (const replica of this.replicas.values()) {
      const candidates = replica.model.reasoningByFingerprint.get(fp);
      if (candidates && candidates.length > 0) {
        matchesByAgent.push({ agentId: replica.agentId, candidates });
      }
    }

    if (matchesByAgent.length > 1) {
      // 跨多个 agent 存在相同思考文本，无法确认归属，宁可降级显示绝不误隐藏。
      return null;
    }

    if (matchesByAgent.length === 1) {
      const { agentId, candidates } = matchesByAgent[0]!;
      if (candidates.length === 1) {
        return candidates[0]!.role;
      }
      const roles = candidates.map((c) => c.role);
      if (allSameRole(roles)) {
        return roles[0]!;
      }
      if (phase === "streaming") {
        const liveMatches = candidates.filter((c) => c.streaming);
        if (liveMatches.length === 1) return liveMatches[0]!.role;
        if (liveMatches.length > 1 && allSameRole(liveMatches.map((c) => c.role))) {
          return liveMatches[0]!.role;
        }
        return null;
      }
      if (this.fullRecomputePass) {
        const cursorKey = `${agentId}\0${fp}`;
        const cursor = this.consumedReasoningByKey.get(cursorKey) ?? 0;
        if (cursor < candidates.length) {
          this.consumedReasoningByKey.set(cursorKey, cursor + 1);
          return candidates[cursor]!.role;
        }
      }
      return null;
    }

    // 流式前缀互相包含匹配：仅在所有活跃副本的流式尾部中查找，且须归属唯一。
    if (phase === "streaming") {
      let matchedAgentId: string | null = null;
      const matchedRoles: ItemRole[] = [];
      for (const replica of this.replicas.values()) {
        const list = replica.model.reasoningRoles;
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const candidate = list[i]!;
          if (!candidate.streaming) continue;
          const cTrim = candidate.text.trim();
          if (!cTrim) continue;
          if (cTrim.startsWith(trimmed) || trimmed.startsWith(cTrim)) {
            if (matchedAgentId !== null && matchedAgentId !== replica.agentId) {
              return null;
            }
            matchedAgentId = replica.agentId;
            matchedRoles.push(candidate.role);
          }
          if (list.length - i > 6) break;
        }
      }
      if (matchedRoles.length === 1) return matchedRoles[0]!;
      if (matchedRoles.length > 1 && allSameRole(matchedRoles)) return matchedRoles[0]!;
    }

    return null;
  }

  /**
   * 严格归属的 assistant_message 查找（仅 turnFold=codex 使用）：
   * 无法确认归属时一律返回 null，让宿主按原生渲染（绝不误隐藏最后一条回复）。
   */
  lookupAssistantMessage(text: string, messageId: string | undefined): ItemRole | null {
    if (messageId) {
      let matched: ItemRole | null = null;
      for (const replica of this.replicas.values()) {
        const role = replica.model.roleByMessageId.get(messageId);
        if (!role) continue;
        if (matched) return null;
        matched = role;
      }
      return matched;
    }

    const fp = textFingerprint(text);
    const matchesByAgent: Array<{ agentId: string; roles: readonly ItemRole[] }> = [];
    for (const replica of this.replicas.values()) {
      const roles = replica.model.assistantRolesByFingerprint.get(fp);
      if (roles && roles.length > 0) {
        matchesByAgent.push({ agentId: replica.agentId, roles });
      }
    }
    if (matchesByAgent.length !== 1) return null;

    const { agentId, roles } = matchesByAgent[0]!;
    if (roles.length === 1) return roles[0]!;
    if (allSameRole(roles)) return roles[0]!;
    if (this.fullRecomputePass) {
      const cursorKey = `${agentId}\0${fp}`;
      const cursor = this.consumedAssistantByKey.get(cursorKey) ?? 0;
      if (cursor < roles.length) {
        this.consumedAssistantByKey.set(cursorKey, cursor + 1);
        return roles[cursor]!;
      }
    }
    return null;
  }

  /**
   * 解决 Codex 模式下“仅有连续多段回复、无工具与非空思考”的会话副本初始化问题：
   * 原回复仍返回 undefined 保持原生渲染；后台节流扫描最近会话，命中包含该回复且含可折叠轮次的 agent 后激活副本并重算。
   */
  discoverAgentForAssistant(text: string, messageId: string | undefined): void {
    if (!text.trim()) return;
    const fingerprint = textFingerprint(text);
    const targetKey = messageId ? `m:${messageId}` : `f:${fingerprint}`;
    this.pendingDiscoveryTargets.set(targetKey, { messageId, fingerprint });

    const now = Date.now();
    if (this.discoveryInFlight || now - this.lastDiscoveryAt < DISCOVERY_COOLDOWN_MS) {
      return;
    }
    this.discoveryInFlight = true;
    this.lastDiscoveryAt = now;

    void this.runAssistantDiscovery().finally(() => {
      this.discoveryInFlight = false;
    });
  }

  private async runAssistantDiscovery(): Promise<void> {
    const targets = [...this.pendingDiscoveryTargets.values()];
    this.pendingDiscoveryTargets.clear();
    if (targets.length === 0) return;

    let listed;
    try {
      listed = await this.client.paseo.agents.list({ page: { limit: DISCOVERY_AGENT_LIMIT } });
    } catch (error) {
      console.warn("[polish-v2] agent discovery list failed", error);
      return;
    }

    const candidates = listed.entries
      .map((entry) => entry.agent.id)
      .filter((agentId) => !this.replicas.has(agentId));

    for (const agentId of candidates) {
      try {
        const page = await this.client.paseo.agents.ref(agentId).timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: INITIAL_TAIL_LIMIT,
          wholeTurns: true,
        });
        if (page.error || page.entries.length === 0) continue;

        const matchesTarget = page.entries.some((entry) => {
          if (entry.item.type !== "assistant_message") return false;
          for (const target of targets) {
            if (target.messageId && entry.item.messageId === target.messageId) return true;
            if (!target.messageId && textFingerprint(entry.item.text) === target.fingerprint) {
              return true;
            }
          }
          return false;
        });
        if (!matchesTarget) continue;

        const replica = this.getOrCreate(agentId);
        replica.hydrateFromDiscoveryPage(page);
      } catch (error) {
        console.warn("[polish-v2] agent discovery refetch failed", { agentId, error });
      }
    }
  }
}

let activeManager: ReplicaManager | null = null;

export function setActiveReplicaManager(manager: ReplicaManager | null): void {
  activeManager = manager;
}

export function getActiveReplicaManager(): ReplicaManager | null {
  return activeManager;
}

const EMPTY_ROW_STATE: ReplicaRowState<ReplicaRowKind> = {
  row: undefined,
  ready: false,
  hasOlder: false,
  oldestSeq: null,
};

const noopSubscribe = () => () => {};
const getEmptyRowState = <K extends ReplicaRowKind>(): ReplicaRowState<K> =>
  EMPTY_ROW_STATE as ReplicaRowState<K>;

/**
 * 供时间线 renderer 按 (agentId, kind, key) 细粒度订阅单行数据，并在挂载期间持有副本引用计数。
 * 流式输出时只有数据实际变化的行重渲染，其余历史行 0 次重渲染。
 */
export function useReplicaRow<K extends ReplicaRowKind>(
  agentId: string,
  kind: K,
  key: string,
): ReplicaRowState<K> {
  const manager = activeManager;

  useEffect(() => {
    if (!manager || !agentId) return;
    return manager.retain(agentId);
  }, [manager, agentId]);

  const replica = manager && agentId ? manager.getOrCreate(agentId) : null;

  const subscribe = useCallback(
    (listener: () => void) =>
      replica ? replica.subscribeRow(kind, key, listener) : noopSubscribe(),
    [replica, kind, key],
  );
  const getSnapshot = useCallback(
    () => (replica ? replica.getRowState(kind, key) : getEmptyRowState<K>()),
    [replica, kind, key],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
