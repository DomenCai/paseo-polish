import { useCallback, useEffect, useSyncExternalStore } from "react";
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
  AssistantRoleRecord,
  CompiledGroupingModel,
  GroupingPreferences,
  ItemRole,
  LiveTextChunk,
  ReasoningRoleEntry,
  ReplicaRowByKind,
  ReplicaRowKind,
  ReplicaRowState,
  ReplicaSnapshot,
  TimelineEntry,
} from "./types";

// 时间线类型从插件 SDK 推导：Paseo 构建插件时不为 @getpaseo/client 免安装，从 Git 安装会找不到它的类型。
type PaseoAgentTimelineHandle = ReturnType<PluginClientContext["paseo"]["agents"]["ref"]>["timeline"];
type PaseoAgentTimelineSubscription = ReturnType<PaseoAgentTimelineHandle["subscribe"]>;
type PaseoAgentTimelineEvent = Parameters<Parameters<PaseoAgentTimelineHandle["subscribe"]>[0]>[0];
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

export type AssistantLookupResult =
  | { status: "matched"; role: ItemRole }
  | { status: "mismatch" }
  | { status: "unmatched" };

function readGroupingPrefs(): GroupingPreferences {
  const prefs = getPreferences();
  return {
    thinking: prefs.thinking,
    turnFold: prefs.turnFold,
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
    const firstId =
      first.kind === "hidden" ? first.containerKey : "key" in first ? first.key : "";
    const curId = cur.kind === "hidden" ? cur.containerKey : "key" in cur ? cur.key : "";
    if (firstId !== curId) return false;
  }
  return true;
}

function splitKey(agentId: string, entryKey: string): string {
  return `${agentId}\0${entryKey}`;
}

function isPrefixCompatible(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/** 宿主拆开的思考后半段：头角色改为隐藏进它领的容器，其余角色不变。 */
function continuationRole(role: ItemRole): ItemRole {
  return role.kind === "group_head" || role.kind === "thinking_head" || role.kind === "turn_head"
    ? { kind: "hidden", agentId: role.agentId, containerKey: role.key }
    : role;
}

function effectiveMaxSeq(entry: TimelineEntry): number {
  return Math.max(entry.seqEnd, entry.pendingSeqEnd ?? -1);
}

/**
 * 工作组降级行（`g:<callId>`）收敛为正式行时，将用户点过的展开状态按点击先后序号迁移到正式组键。
 */
function migrateFallbackExpansions(agentId: string, model: CompiledGroupingModel): void {
  const keys = listExplicitExpandedKeys(agentId);
  if (keys.length === 0) return;

  for (const key of keys) {
    if (key.startsWith("g:") && !model.groupsByKey.has(key)) {
      const callId = key.slice("g:".length);
      const role = model.roleByCallId.get(callId);
      if (!role) continue;
      if (role.kind === "group_head" || role.kind === "turn_head") {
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

function appendUniqueChunk(chunks: LiveTextChunk[], next: LiveTextChunk): LiveTextChunk[] {
  if (chunks.some((c) => c.seq === next.seq)) return chunks;
  const merged = [...chunks, next];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

/** 判断在 (afterSeq, beforeSeq) 之间是否存在任何其他条目隔开了两段回复。 */
function hasInterveningEntry(
  entriesA: readonly TimelineEntry[],
  entriesB: readonly TimelineEntry[],
  afterSeq: number,
  beforeSeq: number,
): boolean {
  if (beforeSeq <= afterSeq + 1) return false;
  for (const e of entriesA) {
    if (e.seqStart > afterSeq && e.seqStart < beforeSeq) return true;
  }
  for (const e of entriesB) {
    if (e.seqStart > afterSeq && e.seqStart < beforeSeq) return true;
  }
  return false;
}

/**
 * 尝试把本地实时文本条目与尾页条目（重叠或相邻交接）无损拼成唯一一条：
 * - 若 local.liveChunks 严格连续覆盖 (pageEntry.seqEnd + 1 .. maxSeq)，直接拼到尾页文本后；
 * - 若存在 seq 缺口无法拼出连续文本，保留尾页前缀并保留较新 liveChunks 与 pendingSeqEnd，
 *   由调用方继续追赶尾拉（且在追平前因副本文本 != 宿主原文，裁定 2 保证不隐藏原文）。
 */
function mergeTextEntryWithLocal(
  pageEntry: TimelineEntry,
  local: TimelineEntry,
  epoch: string,
): { entry: TimelineEntry; needsCatchUp: boolean } {
  const targetMaxSeq = effectiveMaxSeq(local);
  const chunks = (local.liveChunks ?? []).filter((chunk) => chunk.seq > pageEntry.seqEnd);
  chunks.sort((a, b) => a.seq - b.seq);

  if (chunks.length > 0) {
    let expectedSeq = pageEntry.seqEnd + 1;
    let suffix = "";
    let contiguous = true;
    for (const chunk of chunks) {
      if (chunk.seq !== expectedSeq) {
        contiguous = false;
        break;
      }
      suffix += chunk.text;
      expectedSeq += 1;
    }

    if (contiguous && expectedSeq - 1 === targetMaxSeq) {
      const pageItem = pageEntry.item;
      if (pageItem.type === "reasoning") {
        return {
          needsCatchUp: false,
          entry: {
            ...pageEntry,
            seqEnd: targetMaxSeq,
            timestampMs: Math.max(pageEntry.timestampMs, local.timestampMs),
            epoch,
            streaming: local.streaming,
            item: { type: "reasoning", text: `${pageItem.text}${suffix}` },
            liveChunks: chunks,
            pendingSeqEnd: undefined,
          },
        };
      }
      if (pageItem.type === "assistant_message") {
        return {
          needsCatchUp: false,
          entry: {
            ...pageEntry,
            seqEnd: targetMaxSeq,
            timestampMs: Math.max(pageEntry.timestampMs, local.timestampMs),
            epoch,
            streaming: local.streaming,
            item: { ...pageItem, text: `${pageItem.text}${suffix}` },
            liveChunks: chunks,
            pendingSeqEnd: undefined,
          },
        };
      }
    }
  }

  return {
    needsCatchUp: true,
    entry: {
      ...pageEntry,
      epoch,
      ...(chunks.length > 0 ? { liveChunks: chunks } : {}),
      pendingSeqEnd: targetMaxSeq,
    },
  };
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
  private virtualSeq = VIRTUAL_SEQ_BASE;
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

  private triggerCatchUpTail(): void {
    if (this.disposed || this.catchUpCount >= MAX_CATCH_UP_FETCHES) return;
    // 复用单在途机制：同 epoch 已有在途请求时不再重复发起。
    if (this.tailInFlight && this.inFlightTailEpoch === this.epoch) return;
    this.catchUpCount += 1;
    void this.fetchTail(false);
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
    let shouldCatchUpAfterRelease = false;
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
      shouldCatchUpAfterRelease = this.applyTailPage(page, replace);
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
    // 清理本次在途标记后再发起追赶尾拉，避免被自身的 tailInFlight 拦住。
    if (shouldCatchUpAfterRelease && !this.disposed && reqId === this.tailRequestId) {
      this.triggerCatchUpTail();
    }
  }

  /** 返回 true 表示本次合并后仍存在未覆盖的 seq 缺口，待清掉在途标记后需继续追赶尾拉。 */
  private applyTailPage(page: TimelinePage, replace: boolean): boolean {
    if (this.disposed) return false;
    const epochChanged = this.epoch !== null && this.epoch !== page.epoch;
    if (epochChanged) {
      this.epochGeneration += 1;
      this.olderPagesFetched = 0;
      this.catchUpCount = 0;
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

    const sameEpochLocals: TimelineEntry[] = [];
    const localByCallId = new Map<string, TimelineEntry>();
    if (!epochChanged) {
      for (const existing of this.entries) {
        const sameEpoch = existing.epoch === undefined || existing.epoch === page.epoch;
        if (!sameEpoch) continue;
        sameEpochLocals.push(existing);
        if (existing.item.type === "tool_call" && !isAgentMessagePrompt(existing.item)) {
          localByCallId.set(existing.item.callId, existing);
        }
      }
    }

    const consumedLocal = new Set<TimelineEntry>();
    let needsCatchUpTail = false;
    const mergedIncoming = incoming.map((entry) => {
      const entryItem = entry.item;

      if (entryItem.type === "tool_call" && !isAgentMessagePrompt(entryItem)) {
        const match = localByCallId.get(entryItem.callId);
        if (match && match.seqEnd > entry.seqEnd) {
          consumedLocal.add(match);
          return { ...match, seqStart: entry.seqStart, epoch: page.epoch };
        }
        return entry;
      }

      // 只合并相邻（或同段缺口、中间无其他条目隔开）的同 messageId 片段；被工具隔开的同 ID 各自成条。
      if (entryItem.type === "assistant_message") {
        const match = sameEpochLocals.find((local) => {
          if (consumedLocal.has(local) || local.item.type !== "assistant_message") return false;
          if (local.item.messageId !== entryItem.messageId) return false;
          if (effectiveMaxSeq(local) <= entry.seqEnd) return false;
          if (local.seqStart <= entry.seqEnd + 1) return true;
          return (
            Boolean(entryItem.messageId) &&
            !hasInterveningEntry(incoming, sameEpochLocals, entry.seqEnd, local.seqStart)
          );
        });
        if (match) {
          consumedLocal.add(match);
          const merged = mergeTextEntryWithLocal(entry, match, page.epoch);
          if (merged.needsCatchUp) needsCatchUpTail = true;
          return merged.entry;
        }
        return entry;
      }

      if (entryItem.type === "reasoning") {
        const match = sameEpochLocals.find(
          (local) =>
            !consumedLocal.has(local) &&
            local.item.type === "reasoning" &&
            local.seqStart <= entry.seqEnd + 1 &&
            effectiveMaxSeq(local) > entry.seqEnd,
        );
        if (match) {
          consumedLocal.add(match);
          const merged = mergeTextEntryWithLocal(entry, match, page.epoch);
          if (merged.needsCatchUp) needsCatchUpTail = true;
          return merged.entry;
        }
      }

      return entry;
    });

    const trailingLive = sameEpochLocals.filter(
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

    if (!needsCatchUpTail) {
      this.catchUpCount = 0;
    }
    return needsCatchUpTail;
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
      this.catchUpCount = 0;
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

    const hitLiveGap = this.applyLiveItem(
      inner.item,
      seq,
      timestampMs,
      inner.turnId,
      eventEpoch ?? this.epoch ?? undefined,
    );
    this.recompile();
    if (hitLiveGap) {
      this.triggerCatchUpTail();
    }
  }

  /** 返回 true 表示实时流出现 seq 缺口、已缓冲片段并需要发起追赶尾拉。 */
  private applyLiveItem(
    item: AgentTimelineItem,
    seq: number,
    timestampMs: number,
    turnId: string | undefined,
    epoch: string | undefined,
  ): boolean {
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
        return false;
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
      return false;
    }

    if (item.type === "reasoning") {
      const isRealSeq = seq < VIRTUAL_SEQ_BASE;
      const last = this.entries[this.entries.length - 1];
      // 与服务端时间线投影同规则：末条是同一轮的思考就并入，不看它是否已结束。
      // 宿主在思考中途打开会话时会把同一段思考拆成两条，由 ReplicaManager.lookupSplitReasoning 认回。
      if (
        last &&
        last.item.type === "reasoning" &&
        (turnId === undefined || last.turnId === undefined || last.turnId === turnId)
      ) {
        last.streaming = true;
        if (last.pendingSeqEnd !== undefined || (isRealSeq && seq > last.seqEnd + 1)) {
          if (isRealSeq) {
            last.liveChunks = appendUniqueChunk(last.liveChunks ?? [], { seq, text: item.text });
            last.pendingSeqEnd = Math.max(last.pendingSeqEnd ?? last.seqEnd, seq);
          }
          last.timestampMs = timestampMs;
          this.recordReasoningObservation(last, true, timestampMs);
          return true;
        }
        const mergedText = `${last.item.text}${item.text}`;
        last.item = { type: "reasoning", text: mergedText };
        last.seqEnd = Math.max(last.seqEnd, seq);
        last.timestampMs = timestampMs;
        if (isRealSeq) {
          last.liveChunks = appendUniqueChunk(last.liveChunks ?? [], { seq, text: item.text });
        } else {
          last.liveChunks = undefined;
        }
        this.recordReasoningObservation(last, true, timestampMs);
        return false;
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
      return false;
    }

    if (item.type === "assistant_message") {
      this.closeTrailingStreamingReasoning(timestampMs);
      const isRealSeq = seq < VIRTUAL_SEQ_BASE;
      // 只合并紧邻的同 messageId 回复片段；被工具调用隔开的同 ID 各自独立成条。
      const last = this.entries[this.entries.length - 1];
      const isAdjacentSameReply =
        last &&
        last.item.type === "assistant_message" &&
        last.item.messageId === item.messageId &&
        (turnId === undefined || last.turnId === undefined || last.turnId === turnId);

      if (isAdjacentSameReply && last.item.type === "assistant_message") {
        if (last.pendingSeqEnd !== undefined || (isRealSeq && seq > last.seqEnd + 1)) {
          if (isRealSeq) {
            last.liveChunks = appendUniqueChunk(last.liveChunks ?? [], { seq, text: item.text });
            last.pendingSeqEnd = Math.max(last.pendingSeqEnd ?? last.seqEnd, seq);
          }
          last.timestampMs = timestampMs;
          return true;
        }
        last.item = { ...last.item, text: `${last.item.text}${item.text}` };
        last.seqEnd = Math.max(last.seqEnd, seq);
        last.timestampMs = timestampMs;
        if (isRealSeq) {
          last.liveChunks = appendUniqueChunk(last.liveChunks ?? [], { seq, text: item.text });
        } else {
          last.liveChunks = undefined;
        }
        return false;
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
      return false;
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
    return false;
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
      const top = effectiveMaxSeq(entry);
      if (top < VIRTUAL_SEQ_BASE && top > maxSeq) maxSeq = top;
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
 */
export class ReplicaManager {
  private readonly replicas = new Map<string, AgentReplica>();
  private readonly client: PluginClientContext;
  private readonly scheduleRecompute: () => void;
  private disposed = false;

  private fullRecomputePass = false;
  private consumedReasoningByKey = new Map<string, number>();
  private consumedAssistantByKey = new Map<string, number>();
  /** 宿主拆开的思考：副本条目（agentId + seqStart）→ 宿主前半段的长度。 */
  private readonly reasoningSplitAt = new Map<string, number>();

  constructor(client: PluginClientContext, scheduleRecompute: () => void) {
    this.client = client;
    this.scheduleRecompute = scheduleRecompute;
  }

  /** 标记接下来同步运行的宿主重算为全量遍历（顺序游标仅在此时启用，并在微任务结束后自动清空）。 */
  beginFullRecomputePass(): void {
    if (this.disposed) return;
    this.fullRecomputePass = true;
    this.consumedReasoningByKey.clear();
    this.consumedAssistantByKey.clear();
    void Promise.resolve().then(() => {
      this.fullRecomputePass = false;
      this.consumedReasoningByKey.clear();
      this.consumedAssistantByKey.clear();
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
    this.consumedAssistantByKey.clear();
    this.reasoningSplitAt.clear();
  }

  /** 仅通过 callId 精确匹配唯一副本；未命中或冲突时返回 null。 */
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
   * 仅用于完成态 reasoning（phase === "complete"）的全文精确匹配：
   * - 副本文本必须与宿主 item.text 完全一致（===）；
   * - 跨多副本命中或多处角色不一致（非全量重算）一律返回 null（交回原生）。
   */
  lookupReasoning(text: string): ItemRole | null {
    if (this.disposed || !text.trim()) return null;

    const fp = textFingerprint(text);
    const matchesByAgent: Array<{ agentId: string; candidates: ReasoningRoleEntry[] }> = [];
    for (const replica of this.replicas.values()) {
      const bucket = replica.model.reasoningByFingerprint.get(fp);
      if (!bucket || bucket.length === 0) continue;
      const exact = bucket.filter((entry) => entry.text === text);
      if (exact.length > 0) {
        matchesByAgent.push({ agentId: replica.agentId, candidates: exact });
      }
    }

    if (matchesByAgent.length === 0) return this.lookupSplitReasoning(text);
    if (matchesByAgent.length !== 1) return null;

    const { agentId, candidates } = matchesByAgent[0]!;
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

  /**
   * 宿主拆开的思考（完成态）：在思考中途打开会话时，宿主把已收到的部分作为一条已结束思考放进 tail，
   * 之后的实时 chunk 进 head 另起一条，两条不会再合并（APP/types/stream.ts 的 applyStreamEvent 只对回复做 tail 续接）。
   * 副本与服务端一样合并成一条，所以两半都对不上全文：
   * - 前半：宿主文本是某条副本思考的严格前缀，沿用该条角色，并记下切分点；
   * - 后半：宿主文本等于某条已记切分点的副本思考在切分点之后的部分，隐藏进同一容器。
   * 候选必须唯一，否则交回原生。
   */
  private lookupSplitReasoning(text: string): ItemRole | null {
    let matched: { agentId: string; entry: ReasoningRoleEntry; part: "head" | "rest" } | null = null;
    for (const replica of this.replicas.values()) {
      for (const bucket of replica.model.reasoningByFingerprint.values()) {
        for (const entry of bucket) {
          let part: "head" | "rest";
          if (entry.text.length > text.length && entry.text.startsWith(text)) {
            part = "head";
          } else {
            const splitAt = this.reasoningSplitAt.get(splitKey(replica.agentId, entry.key));
            if (splitAt === undefined || entry.text.slice(splitAt) !== text) continue;
            part = "rest";
          }
          if (matched) return null;
          matched = { agentId: replica.agentId, entry, part };
        }
      }
    }
    if (!matched) return null;
    if (matched.part === "rest") return continuationRole(matched.entry.role);
    this.reasoningSplitAt.set(splitKey(matched.agentId, matched.entry.key), text.length);
    return matched.entry.role;
  }

  /**
   * 流式思考（phase === "streaming"）按前缀兼容认归属：
   * 所有副本里 loading 的非空思考中，与 text 互为前缀的候选恰好一条时返回其角色，否则 null。
   * 宿主拆开的思考（见 lookupSplitReasoning）用切分点之后的部分比较，命中时隐藏进同一容器。
   * 宿主文本与副本文本到达有先后，所以只比前缀；认错的后果仅限输出期间少显示或多显示一行“思考中”。
   */
  lookupStreamingReasoning(text: string): ItemRole | null {
    if (this.disposed || !text.trim()) return null;
    let matched: ItemRole | null = null;
    let count = 0;
    for (const replica of this.replicas.values()) {
      for (const entry of replica.model.streamingReasonings) {
        const splitAt = this.reasoningSplitAt.get(splitKey(replica.agentId, entry.key));
        const rest = splitAt === undefined ? "" : entry.text.slice(splitAt);
        if (rest.trim() && isPrefixCompatible(rest, text)) {
          count += 1;
          matched = continuationRole(entry.role);
          continue;
        }
        if (!isPrefixCompatible(entry.text, text)) continue;
        count += 1;
        matched = entry.role;
      }
    }
    return count === 1 ? matched : null;
  }

  /**
   * 按 messageId + 段全文精确匹配回复段：
   * - 被工具隔开的同 messageId 回复段各自独立，只有宿主 item.text === 段全文时才返回 matched；
   * - 副本有该 messageId 但当前没有任何段与 item.text 一致时返回 mismatch（上层只据此请求整代重算，不直接撤回容器头；本代已登记的头代内保持不变）。
   */
  lookupAssistantMessage(messageId: string | undefined, text: string): AssistantLookupResult {
    if (this.disposed || !messageId) return { status: "unmatched" };

    const matchesByAgent: Array<{ agentId: string; segments: readonly AssistantRoleRecord[] }> = [];
    for (const replica of this.replicas.values()) {
      const segments = replica.model.assistantSegmentsByMessageId.get(messageId);
      if (segments && segments.length > 0) {
        matchesByAgent.push({ agentId: replica.agentId, segments });
      }
    }

    if (matchesByAgent.length !== 1) return { status: "unmatched" };

    const { agentId, segments } = matchesByAgent[0]!;
    const exact = segments.filter((seg) => seg.text === text);

    if (exact.length === 1) {
      return { status: "matched", role: exact[0]!.role };
    }
    if (exact.length > 1) {
      const roles = exact.map((seg) => seg.role);
      if (allSameRole(roles)) {
        return { status: "matched", role: roles[0]! };
      }
      if (this.fullRecomputePass) {
        const cursorKey = `${agentId}\0${messageId}\0${textFingerprint(text)}`;
        const cursor = this.consumedAssistantByKey.get(cursorKey) ?? 0;
        if (cursor < exact.length) {
          this.consumedAssistantByKey.set(cursorKey, cursor + 1);
          return { status: "matched", role: exact[cursor]!.role };
        }
      }
    }

    // 副本里存在该 messageId 但与宿主原文不一致（或同文多段在非全量重算下无法唯一确定）。
    return { status: "mismatch" };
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
