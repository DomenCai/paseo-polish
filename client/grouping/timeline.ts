import type { PluginClientContext } from "@getpaseo/plugin/client";
import { childTimelinePage, providerSubagentIds } from "../../shared/subagent-timeline";

type AgentTimeline = ReturnType<PluginClientContext["paseo"]["agents"]["ref"]>["timeline"];
type AgentPage = Awaited<ReturnType<AgentTimeline["refetch"]>>;
export type TimelinePage = Pick<AgentPage, "epoch" | "startCursor" | "hasOlder"> & {
  entries: Pick<AgentPage["entries"][number], "item" | "timestamp" | "seqStart" | "seqEnd" | "turnId">[];
  agent?: { status: string } | null;
  window?: { maxSeq: number } | null;
  error?: string | null;
};
export type TimelineEvent = Parameters<Parameters<AgentTimeline["subscribe"]>[0]>[0];
export interface GroupingTimeline {
  refetch(options: {
    direction: "before" | "tail"; cursor?: NonNullable<AgentPage["startCursor"]>;
    limit: number; wholeTurns: true; projection: "projected";
  }): Promise<TimelinePage | null>;
  subscribe(listener: (event: TimelineEvent) => void): (() => void) & { ready: Promise<void> };
}

export function groupingTimeline(client: PluginClientContext, streamId: string): GroupingTimeline {
  const ids = providerSubagentIds(streamId);
  if (!ids) return client.paseo.agents.ref(streamId).timeline;

  let subscribed: Promise<void>;
  let liveRunning: boolean | undefined;
  return {
    async refetch({ direction, limit, cursor }) {
      // 先建立实时订阅再拉快照，避免打开详情的瞬间漏掉一条更新。
      await subscribed;
      const page = await client.rpc(childTimelinePage, { ...ids, direction, limit, ...(cursor ? { cursor } : {}) });
      if (!page) return null;
      const running = liveRunning ?? page.running;
      return {
        epoch: page.epoch, startCursor: page.startCursor, hasOlder: page.hasOlder,
        agent: running == null ? null : { status: running ? "running" : "idle" },
        entries: page.rows.map(row => ({
          item: row.item, timestamp: row.timestamp,
          seqStart: row.seqStart ?? row.seq, seqEnd: row.seqEnd ?? row.seq,
        })),
      };
    },
    subscribe(listener) {
      const feed = client.paseo.observeEvents(["agent.provider_subagents.update"]);
      let initial = true;
      const stop = feed.subscribe({
        snapshot({ subscriptionId }) {
          liveRunning = undefined;
          if (!initial) listener({ agentId: streamId, subscriptionId, event: { type: "subscription_restored" } });
          initial = false;
        },
        update(message) {
          if (message.type !== "agent.provider_subagents.update") return;
          const update = message.payload;
          if (update.kind === "upsert") {
            const child = update.subagent;
            if (child.parentAgentId !== ids.parentAgentId || child.id !== ids.subagentId) return;
            liveRunning = child.status === "running";
            listener({ agentId: streamId, timestamp: child.updatedAt, event: {
              type: liveRunning ? "turn_started" : "turn_completed", provider: child.provider,
            } });
          } else if (update.kind === "timeline" && update.parentAgentId === ids.parentAgentId && update.subagentId === ids.subagentId) {
            listener({ agentId: streamId, epoch: update.epoch, seq: update.seq, timestamp: update.timestamp,
              event: { type: "timeline", provider: update.provider, item: update.item } });
          }
        },
      });
      const ready = feed.ready.then(() => {});
      // 实时订阅失败仍可显示历史。
      subscribed = ready.catch(() => {});
      return Object.assign(() => {
        stop();
        void feed.release().catch(error => console.warn("[polish-v2] child timeline release failed", error));
      }, { ready });
    },
  };
}
