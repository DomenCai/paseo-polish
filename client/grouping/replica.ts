import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  PaseoAgentTimelineEvent,
  PaseoAgentTimelineHandle,
  PaseoAgentTimelineSubscription,
} from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { getPreferences } from "../preferences-store";
import {
  listExplicitExpandedKeys,
  migrateExpanded,
  observeReasoningStream,
} from "./expansion";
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
const MAX_CATCH_UP_FETCHES = 5;
const VIRTUAL_SEQ_BASE = 1_000_000_000;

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

/**
 * 降级行收敛为正式行时，将用户在降级键上点过的展开状态迁移到正式键：
 * - 思考降级键 `t-fb:<全文哈希指纹>`：只有副本中唯一对应 1 条正式思考条目时才迁移，对应多条或对应不上不迁移；
 * - 工作组降级键 `g:<callId>`：按全局唯一 callId 定位对应正式组键迁移。
 * 迁移内部通过单调点击序号比较，始终以用户最近一次点击为准。
 */
function migrateFallbackExpansions(agentId: string, model: CompiledGroupingModel): void {
  const keys = listExplicitExpandedKeys(agentId);
  if (keys.length === 0) return;

  for (const key of keys) {
    if (key.startsWith("t-fb:")) {
      const fp = key.slice("t-fb:".length);
      const matches = model.reasoningByFingerprint.get(fp);
      // 只有副本里明确唯一对应 1 条思考条目时才迁移；多条同文或找不到不迁。
      if (!matches || matches.length !== 1) continue;
      const single = matches[0]!;
      let targetKey: string | null = null;
      if ("key" in single.role) {
        targetKey = single.role.key;
      } else {
        // 作为隐藏成员并入某工作组或合并思考段时，找唯一包含该指纹的正式行键。
        const containerKeys = new Set<string>();
        for (const group of model.groupsByKey.values()) {
          if (group.members.some((m) => m.kind === "reasoning" && textFingerprint(m.text) === fp)) {
            containerKeys.add(group.key);
          }
        }
        if (containerKeys.size === 1) {
          targetKey = [...containerKeys][0] ?? null;
        }
      }
      if (targetKey) {
        migrateExpanded(agentId, key, targetKey);
      }
      continue;
    }

    if (key.startsWith("g:") && !model.groupsByKey.has(key)) {
      const callId = key.slice("g:".length);
      const role = model.roleByCallId.get(callId);
      if (!role) continue;
      if (role.kind === "group_head" || role.kind === "turn_head" || role.kind === "failed_call") {
        migrateExpanded(agentId, key, role.key);
        continue;
      }
      for (const group of model.groupsByKey.values()) {
        if (group.members.some((m) => m.kind === "tool_call" && m.call.callId === callId)) {
          migrateExpanded(agentId, key, group.key);
          break;
        }
      }
    }
  }
}

/**
 * 尝试把本地实时文本条目与尾页重叠条目无损合并：
 * - 若 local.liveChunks 严格连续覆盖 (entry.seqEnd + 1 .. local.seqEnd)，直接把后续增量拼到尾页文本后；
 * - 否则无法精确合并，返回 null，由调用方保留尾页并触发一次追赶尾拉直到覆盖 local.seqEnd。
 */
function tryMergeOverlappingTextEntry(
  pageEntry: TimelineEntry,
  local: TimelineEntry,
  epoch: string,
): TimelineEntry | null {
  const chunks = local.liveChunks;
  if (!chunks || chunks.length === 0) return null;

  const after = chunks.filter((chunk) => chunk.seq > pageEntry.seqEnd);
  if (after.length === 0) return null;

  // 严格校验 after 覆盖从 pageEntry.seqEnd + 1 到 local.seqEnd 的每一个连续 seq，无缺口无重复。
  let expectedSeq = pageEntry.seqEnd + 1;
  let suffix = "";
  for (const chunk of after) {
    if (chunk.seq !== expectedSeq) return null;
    suffix += chunk.text;
    expectedSeq += 1;
  }
  if (expectedSeq - 1 !== local.seqEnd) return null;

  const pageItem = pageEntry.item;
  if (pageItem.type === "reasoning") {
    return {
      ...pageEntry,
      seqEnd: local.seqEnd,
      timestampMs: Math.max(pageEntry.timestampMs, local.timestampMs),
      epoch,
      streaming: local.streaming,
      item: { type: "reasoning", text: `${pageItem.text}${suffix}` },
      liveChunks: after,
    };
  }
  if (pageItem.type === "assistant_message") {
    return {
      ...pageEntry,
      seqEnd: local.seqEnd,
      timestampMs: Math.max(pageEntry.timestampMs, local.timestampMs),
      epoch,
      streaming: local.streaming,
      item: { ...pageItem, text: `${pageItem.text}${suffix}` },
      liveChunks: after,
    };
  }
  return null;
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

  /** 单调请求代号与 epoch 代数：同 epoch 合并在途尾拉；新 epoch 立即重拉并丢弃旧响应。 */
  private tailRequestId = 0;
  private epochGeneration = 0;
  private tailInFlight = false;
  private inFlightTailEpoch: string | null = null;
  private tailRetryCount = 0;
  private catchUpCount = 0;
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
    if (this.disposed) return () => {};
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.refCount += 1;
    if (this.refCount === 1 && !this.subscription) {
      this.start();
    } else if (!this.ready && !this.tailInFlight && this.tailRetryTimer === null) {
      // 只有上次首拉已彻底失败且没有在途请求时才恢复重拉，绝不在首屏 20 行并发挂载时重复发请求。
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
          if (this.refCount === 0 && !this.disposed) this.dispose();
        }, RELEASE_GRACE_MS);
      }
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epochGeneration += 1;
    this.tailRequestId += 1;
    this.tailInFlight = false;
    this.inFlightTailEpoch = null;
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

    if (this.ready) {
      migrateFallbackExpansions(this.agentId, nextModel);
    }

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
        if (this.disposed || expectedGen !== this.epochGeneration) return;
        this.loadingOlder = false;
        if (page.error) {
          console.warn("[polish-v2] timeline older page failed", {
            agentId: this.agentId,
            error: page.error,
          });
          return;
        }
        if (expectedEpoch !== null && page.epoch !== expectedEpoch) {
          this.resetForNewEpoch(page.epoch);
          void this.fetchTail(true, true);
          return;
        }
        this.olderPagesFetched += 1;
        this.mergeOlderPage(page);
      })
      .catch((error) => {
        if (this.disposed || expectedGen !== this.epochGeneration) return;
        this.loadingOlder = false;
        console.warn("[polish-v2] timeline older page rejected", {
          agentId: this.agentId,
          error,
        });
      });
  }

  private start(): void {
    if (this.disposed) return;
    this.subscription = this.timeline.subscribe((event) => {
      this.handleEvent(event);
    });
    void this.subscription.ready.catch((error) => {
      if (this.disposed) return;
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
    this.catchUpCount = 0;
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
      if (!this.disposed) void this.fetchTail(replace, true);
    }, delay);
  }

  private async fetchTail(replace: boolean, force = false): Promise<void> {
    if (this.disposed) return;
    // 同一 agent、同一 epoch 只保留一个在途尾拉请求，避免首屏并发挂载发重复请求。
    if (!force && this.tailInFlight && this.inFlightTailEpoch === this.epoch) {
      return;
    }
    if (this.tailRetryTimer !== null) {
      clearTimeout(this.tailRetryTimer);
      this.tailRetryTimer = null;
    }
    const reqId = ++this.tailRequestId;
    const expectedGen = this.epochGeneration;
    this.tailInFlight = true;
    this.inFlightTailEpoch = this.epoch;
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
    } finally {
      if (reqId === this.tailRequestId) {
        this.tailInFlight = false;
        this.inFlightTailEpoch = null;
      }
    }
  }

  private applyTailPage(page: TimelinePage, replace: boolean): void {
    if (this.disposed) return;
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

    // 同 epoch 下，本地条目的 seqEnd 大于页尾时（无论工具调用、流式思考还是回复），一律保留本地更新的版本。
    const newerLocalEntries: TimelineEntry[] = [];
    if (!epochChanged) {
      for (const existing of this.entries) {
        const sameEpoch = existing.epoch === undefined || existing.epoch === page.epoch;
        if (!sameEpoch) continue;
        if (existing.seqEnd > pageMaxSeq) {
          newerLocalEntries.push(existing);
        }
      }
    }

    const consumedLocal = new Set<TimelineEntry>();
    let needsCatchUpTail = false;
    const mergedIncoming = incoming.map((entry) => {
      const entryItem = entry.item;
      if (entryItem.type === "tool_call" && !isAgentMessagePrompt(entryItem)) {
        const entryCallId = entryItem.callId;
        const match = newerLocalEntries.find(
          (local) =>
            local.item.type === "tool_call" &&
            !isAgentMessagePrompt(local.item) &&
            local.item.callId === entryCallId &&
            local.seqEnd > entry.seqEnd,
        );
        if (match) {
          consumedLocal.add(match);
          return { ...match, seqStart: entry.seqStart, epoch: page.epoch };
        }
        return entry;
      }

      if (entryItem.type === "reasoning" || entryItem.type === "assistant_message") {
        // 序号区间与尾页条目重叠且本地 seqEnd 更大：
        // 优先用连续 liveChunks 精确无损拼接后续片段；若存在缺口无法精确合并，
        // 则保留尾页文本（绝不丢前缀）并触发追赶尾拉直到页尾覆盖本地 seqEnd。
        const match = newerLocalEntries.find((local) => {
          if (consumedLocal.has(local)) return false;
          if (local.item.type !== entryItem.type) return false;
          if (
            local.item.type === "assistant_message" &&
            entryItem.type === "assistant_message" &&
            local.item.messageId !== entryItem.messageId
          ) {
            return false;
          }
          return local.seqStart <= entry.seqEnd && local.seqEnd > entry.seqEnd;
        });
        if (match) {
          consumedLocal.add(match);
          const merged = tryMergeOverlappingTextEntry(entry, match, page.epoch);
          if (merged) return merged;
          // 无法精确合并：保留尾页完整前缀，标记追赶尾拉。
          needsCatchUpTail = true;
          return entry;
        }
      }
      return entry;
    });

    const trailingLive = newerLocalEntries.filter(
      (local) => !consumedLocal.has(local) && local.seqStart > pageMaxSeq,
    );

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

    if (needsCatchUpTail && this.catchUpCount < MAX_CATCH_UP_FETCHES && !this.disposed) {
      this.catchUpCount += 1;
      void this.fetchTail(false, true);
    } else if (!needsCatchUpTail) {
      this.catchUpCount = 0;
    }
  }

  private mergeOlderPage(page: TimelinePage): void {
    if (this.disposed) return;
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
      void this.fetchTail(true, true);
      return;
    }

    if (inner.type === "subscription_restored") {
      this.tailRetryCount = 0;
      void this.fetchTail(false, true);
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
      void this.fetchTail(true, true);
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
      const isRealSeq = seq < VIRTUAL_SEQ_BASE;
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
        if (isRealSeq && last.liveChunks) {
          last.liveChunks.push({ seq, text: item.text });
        } else {
          last.liveChunks = undefined;
        }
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
        ...(isRealSeq ? { liveChunks: [{ seq, text: item.text }] } : {}),
      };
      this.entries.push(nextEntry);
      this.recordReasoningObservation(nextEntry, true, timestampMs);
      return;
    }

    if (item.type === "assistant_message") {
      this.closeTrailingStreamingReasoning(timestampMs);
      const isRealSeq = seq < VIRTUAL_SEQ_BASE;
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
        if (isRealSeq && last.liveChunks) {
          last.liveChunks.push({ seq, text: item.text });
        } else {
          last.liveChunks = undefined;
        }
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
        ...(isRealSeq ? { liveChunks: [{ seq, text: item.text }] } : {}),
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
 * 原则：只有明确确认归属时才返回角色；确认不了返回 null 降级显示或保留原生行。
 */
export class ReplicaManager {
  private readonly replicas = new Map<string, AgentReplica>();
  private readonly client: PluginClientContext;
  private readonly scheduleRecompute: () => void;
  private disposed = false;

  private fullRecomputePass = false;
  private consumedReasoningByKey = new Map<string, number>();

  constructor(client: PluginClientContext, scheduleRecompute: () => void) {
    this.client = client;
    this.scheduleRecompute = scheduleRecompute;
  }

  /** 标记接下来同步运行的宿主重算为全量遍历（顺序游标仅在此时启用，并在微任务结束后自动清空）。 */
  beginFullRecomputePass(): void {
    if (this.disposed) return;
    this.fullRecomputePass = true;
    this.consumedReasoningByKey.clear();
    void Promise.resolve().then(() => {
      this.fullRecomputePass = false;
      this.consumedReasoningByKey.clear();
    });
  }

  getOrCreate(agentId: string): AgentReplica | null {
    if (this.disposed) return null;
    let replica = this.replicas.get(agentId);
    if (!replica) {
      replica = new AgentReplica(
        agentId,
        this.client.paseo.agents.ref(agentId).timeline,
        () => {
          if (!this.disposed) this.scheduleRecompute();
        },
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
    const replica = this.getOrCreate(agentId);
    return replica ? replica.retain() : () => {};
  }

  recompileAll(prefs: GroupingPreferences): void {
    if (this.disposed) return;
    for (const replica of this.replicas.values()) {
      replica.recompile(prefs);
    }
  }

  disposeAll(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const replica of [...this.replicas.values()]) {
      replica.dispose();
    }
    this.replicas.clear();
    this.consumedReasoningByKey.clear();
  }

  /** 仅通过 callId 精确匹配唯一副本；未命中或冲突时返回 null 降级显示。 */
  lookupToolCall(call: ToolCallTimelineItem): ItemRole | null {
    if (this.disposed) return null;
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
   * - 完成态思考必须全文一致，跨多 agent 或多处角色不一致（非全量重算）一律返回 null；
   * - 流式态（phase==="streaming"）的前缀匹配只允许命中“该副本当前正在流式的末尾思考”，
   *   绝不命中历史已完成思考，且跨多 agent 命中时返回 null。
   */
  lookupReasoning(text: string, phase: "streaming" | "complete"): ItemRole | null {
    if (this.disposed) return null;
    const trimmed = text.trim();
    if (!trimmed) return null;

    const fp = textFingerprint(text);
    const matchesByAgent: Array<{ agentId: string; candidates: ReasoningRoleEntry[] }> = [];
    for (const replica of this.replicas.values()) {
      const bucket = replica.model.reasoningByFingerprint.get(fp);
      if (!bucket || bucket.length === 0) continue;
      const exact = bucket.filter((entry) => entry.text.trim() === trimmed);
      if (exact.length > 0) {
        matchesByAgent.push({ agentId: replica.agentId, candidates: exact });
      }
    }

    if (matchesByAgent.length > 1) {
      return null;
    }

    if (matchesByAgent.length === 1) {
      const { agentId, candidates } = matchesByAgent[0]!;
      if (phase === "streaming") {
        // 流式态只允许命中当前正在流式的末尾思考，且绝不返回 hidden（由上层降级展示可见行）。
        const trailingLive = candidates.filter((c) => c.isTrailingStreaming);
        if (trailingLive.length === 1 && trailingLive[0]!.role.kind !== "hidden") {
          return trailingLive[0]!.role;
        }
        return null;
      }
      if (candidates.length === 1) {
        return candidates[0]!.role;
      }
      const roles = candidates.map((c) => c.role);
      if (allSameRole(roles)) {
        return roles[0]!;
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

    // 流式前缀互相包含匹配：严格限定只匹配各副本最末尾且仍在流式的思考，且绝不返回 hidden。
    if (phase === "streaming") {
      let matchedRole: ItemRole | null = null;
      for (const replica of this.replicas.values()) {
        const list = replica.model.reasoningRoles;
        const last = list[list.length - 1];
        if (!last || !last.isTrailingStreaming) continue;
        const cTrim = last.text.trim();
        if (!cTrim) continue;
        if (cTrim.startsWith(trimmed) || trimmed.startsWith(cTrim)) {
          if (matchedRole) return null;
          matchedRole = last.role;
        }
      }
      return matchedRole && matchedRole.kind !== "hidden" ? matchedRole : null;
    }

    return null;
  }

  /**
   * 仅通过 messageId 精确匹配唯一副本；没有 messageId 或跨副本冲突一律返回 null 保留原行。
   */
  lookupAssistantMessage(messageId: string | undefined): ItemRole | null {
    if (this.disposed || !messageId) return null;
    let matched: ItemRole | null = null;
    for (const replica of this.replicas.values()) {
      const role = replica.model.roleByMessageId.get(messageId);
      if (!role) continue;
      if (matched) return null;
      matched = role;
    }
    return matched;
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
