import { defineRpc } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

// Paseo 的面板 ID 对每段分别 encodeURIComponent，不能直接拿来查询普通 Agent。
export function providerSubagentIds(streamId: string) {
  const match = /^provider:([^:]+):([^:]+)$/.exec(streamId);
  if (!match) return null;
  try {
    return { parentAgentId: decodeURIComponent(match[1]), subagentId: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

const cursor = z.object({ epoch: z.string(), seq: z.number().int().nonnegative() });
const input = z.object({
  parentAgentId: z.string().min(1),
  subagentId: z.string().min(1),
  direction: z.enum(["tail", "before"]),
  cursor: cursor.optional(),
  limit: z.number().int().min(1).max(200),
});
export type ChildPageRequest = z.output<typeof input>;
const row = z.object({
  // 条目内容已经由宿主的 DaemonClient 按它的协议版本校验，完整透传工具详情。
  item: z.custom<AgentTimelineItem>(v => v != null && typeof v === "object" && "type" in v && typeof v.type === "string"),
  timestamp: z.string(),
  seq: z.number().int().nonnegative(),
  seqStart: z.number().int().nonnegative().optional(),
  seqEnd: z.number().int().nonnegative().optional(),
});
export type ChildRow = z.output<typeof row>;
export const childTimelinePage = defineRpc({
  name: "grouping.subagent.timeline",
  input,
  output: z.object({
    epoch: z.string(),
    rows: z.array(row),
    hasOlder: z.boolean(),
    startCursor: cursor.nullable(),
    running: z.boolean().nullable(),
  }).nullable(),
});
