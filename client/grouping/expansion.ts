import { useCallback, useSyncExternalStore } from "react";

// --- 展开状态记忆 ----------------------------------------------------------
// 模块内存中的 Map<agentId, Map<rowKey, boolean>>，跨虚拟列表卸载/重挂载保持。
// 严格遵守：只记录用户主动点过的状态，未点过一律默认收起；运行→完成切换绝不改写。

const expansionByAgent = new Map<string, Map<string, boolean>>();
const listenersByKey = new Map<string, Set<() => void>>();

function compositeKey(agentId: string, rowKey: string): string {
  return `${agentId}\0${rowKey}`;
}

export function getExpanded(agentId: string, rowKey: string): boolean {
  return expansionByAgent.get(agentId)?.get(rowKey) ?? false;
}

export function setExpanded(agentId: string, rowKey: string, expanded: boolean): void {
  let agentMap = expansionByAgent.get(agentId);
  if (!agentMap) {
    agentMap = new Map();
    expansionByAgent.set(agentId, agentMap);
  }
  if (agentMap.get(rowKey) === expanded) return;
  agentMap.set(rowKey, expanded);
  const listeners = listenersByKey.get(compositeKey(agentId, rowKey));
  if (listeners) {
    for (const listener of listeners) listener();
  }
}

export function toggleExpanded(agentId: string, rowKey: string): void {
  setExpanded(agentId, rowKey, !getExpanded(agentId, rowKey));
}

/** 返回该 agent 中用户主动点击过的所有 rowKey（未点过的不会出现）。 */
export function listExplicitExpandedKeys(agentId: string): string[] {
  const agentMap = expansionByAgent.get(agentId);
  if (!agentMap || agentMap.size === 0) return [];
  return [...agentMap.keys()];
}

/**
 * 降级行收敛为正式行时，将用户在降级键上点过的状态迁移到正式键。
 * 仅当 fromKey 确实被用户点过、且 toKey 尚未被用户单独操作过时迁移。
 */
export function migrateExpanded(agentId: string, fromKey: string, toKey: string): boolean {
  if (fromKey === toKey) return false;
  const agentMap = expansionByAgent.get(agentId);
  if (!agentMap || !agentMap.has(fromKey)) return false;
  if (agentMap.has(toKey)) {
    agentMap.delete(fromKey);
    return false;
  }
  const value = agentMap.get(fromKey)!;
  agentMap.delete(fromKey);
  agentMap.set(toKey, value);
  const listeners = listenersByKey.get(compositeKey(agentId, toKey));
  if (listeners) {
    for (const listener of listeners) listener();
  }
  return true;
}

export function useExpanded(agentId: string, rowKey: string): [boolean, () => void] {
  const subscribe = useCallback(
    (listener: () => void) => {
      const fullKey = compositeKey(agentId, rowKey);
      let set = listenersByKey.get(fullKey);
      if (!set) {
        set = new Set();
        listenersByKey.set(fullKey, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listenersByKey.delete(fullKey);
      };
    },
    [agentId, rowKey],
  );
  const getSnapshot = useCallback(() => getExpanded(agentId, rowKey), [agentId, rowKey]);
  const expanded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const toggle = useCallback(() => toggleExpanded(agentId, rowKey), [agentId, rowKey]);
  return [expanded, toggle];
}

// --- 思考实时耗时观察 -------------------------------------------------------
// 借鉴 reference/better-paseo/client/reasoning/observed.ts 的语义：
// 只有本机实时看到流式思考时才记录起止时间；历史回放不估算、不展示时长。

const OBSERVED_LIMIT = 2000;

interface ReasoningObservation {
  startMs: number;
  endMs: number;
}

const reasoningObservations = new Map<string, ReasoningObservation>();

export function observeReasoningStream(
  agentId: string,
  rowKey: string,
  streaming: boolean,
  atMs: number,
): void {
  if (!Number.isFinite(atMs)) return;
  const fullKey = compositeKey(agentId, rowKey);
  const existing = reasoningObservations.get(fullKey);
  if (existing) {
    if (atMs > existing.endMs) existing.endMs = atMs;
    return;
  }
  if (!streaming) return;
  reasoningObservations.set(fullKey, { startMs: atMs, endMs: atMs });
  if (reasoningObservations.size > OBSERVED_LIMIT) {
    const oldest = reasoningObservations.keys().next().value;
    if (oldest !== undefined) reasoningObservations.delete(oldest);
  }
}

export function getObservedReasoningDurationMs(agentId: string, rowKey: string): number | null {
  const record = reasoningObservations.get(compositeKey(agentId, rowKey));
  if (!record) return null;
  const span = record.endMs - record.startMs;
  return span > 0 ? span : null;
}

export function clearGroupingMemory(): void {
  expansionByAgent.clear();
  reasoningObservations.clear();
  for (const listeners of listenersByKey.values()) {
    for (const listener of listeners) listener();
  }
}
