import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import { ReplicaManager } from "../../client/grouping/replica";
import { groupingTimeline } from "../../client/grouping/timeline";
import { childTimelinePage, type ChildPageRequest } from "../../shared/subagent-timeline";

const stream = "provider:p%3A1:c%2F2";
const ids = { parentAgentId: "p:1", subagentId: "c/2" };
const timestamp = "2026-12-05T10:00:00Z";
const tool = (callId: string, status = "completed") => ({
  type: "tool_call", name: "Read", callId, status, error: null, detail: { type: "read", filePath: callId },
});
const row = (seq: number, item: unknown) => ({ seq, item, timestamp });
const epoch = "child-epoch";
function setup() {
  let observer!: { snapshot(s: { subscriptionId: string }): void; update(m: unknown): void };
  const release = vi.fn(async () => {});
  const observeEvents = vi.fn(() => ({
    ready: Promise.resolve(),
    subscribe(o: typeof observer) {
      observer = o;
      observer.snapshot({ subscriptionId: "s" });
      return () => {};
    },
    release,
  }));
  const rpc = vi.fn(async (_contract: unknown, req: ChildPageRequest) => ({
    epoch, startCursor: { epoch, seq: req.direction === "tail" ? 2 : 1 }, hasOlder: req.direction === "tail", running: true,
    rows: req.direction === "before" ? [row(1, { type: "user_message", text: "task" })] :
      [row(2, tool("a")), { ...row(4, { type: "reasoning", text: "check" }), seqStart: 3, seqEnd: 4 }],
  }));
  const parentTimeline = {};
  const ref = vi.fn(() => ({ timeline: parentTimeline }));
  const client = { rpc, paseo: { agents: { ref }, observeEvents } } as unknown as PluginClientContext;
  const emit = (payload: object) => observer.update({ type: "agent.provider_subagents.update", payload });
  return { client, rpc, ref, parentTimeline, emit, release };
}

describe("provider subagent grouping", () => {
  it("groups child history, pages with its cursor, and merges only that child's live updates", async () => {
    const { client, rpc, ref, parentTimeline, emit, release } = setup();
    expect(groupingTimeline(client, ids.parentAgentId)).toBe(parentTimeline);
    const manager = new ReplicaManager(client, () => {});
    const child = manager.getOrCreate(stream)!;
    child.retain();
    try {
      await vi.waitFor(() => expect(child.getSnapshot().ready).toBe(true));
      expect(rpc).toHaveBeenCalledWith(childTimelinePage, expect.objectContaining({ ...ids, direction: "tail" }));
      expect(ref.mock.calls).toHaveLength(1);
      expect(child.model.groupsByKey.get("g:a")?.members.map(m => m.key)).toEqual(["m:a", "mr:3"]);
      child.requestOlderHistory();
      await vi.waitFor(() => expect(child.getSnapshot().oldestSeq).toBe(1));
      expect(rpc).toHaveBeenLastCalledWith(childTimelinePage, expect.objectContaining({ ...ids, direction: "before", cursor: { epoch, seq: 2 } }));

      const live = { ...ids, epoch, seq: 5, timestamp, kind: "timeline", provider: "codex" };
      emit({ ...live, parentAgentId: "other", item: tool("foreign-parent") });
      emit({ ...live, subagentId: "sibling", item: tool("foreign-child") });
      emit({ ...live, item: tool("b", "running") });
      expect(child.model.groupsByKey.get("g:a")?.members.map(m => m.key)).toEqual(["m:a", "mr:3", "m:b"]);
      expect(child.model.groupsByKey.get("g:a")?.status).toBe("running");
      emit({ ...live, seq: 6, item: tool("b") });
      emit({ ...live, seq: 7, item: { type: "assistant_message", messageId: "reply", text: "done" } });
      emit({ kind: "upsert", subagent: { id: ids.subagentId, parentAgentId: ids.parentAgentId, provider: "codex", updatedAt: timestamp, status: "completed" } });
      expect(child.isRunning).toBe(false);
      child.recompile({ thinking: "grouped", turnFold: "final" });
      expect(child.model.turnsByKey.size).toBe(1);
      expect(rpc).toHaveBeenCalledTimes(2);
    } finally {
      manager.disposeAll();
    }
    expect(release).toHaveBeenCalledOnce();
  });
});
