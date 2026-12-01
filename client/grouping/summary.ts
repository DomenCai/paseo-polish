import type { ToolCallDetail, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { Translate } from "../i18n";
import type { PathDisplay } from "./paths";
import type { FoldedTurnPart, WorkMember } from "./types";

const SEARCH_NAME_PATTERN = /(?:^|[_.:/])(?:web_search|llm_context|grep|glob|search)$/i;

export interface WorkCounts {
  editedFiles: Set<string>;
  readFiles: Set<string>;
  commandCount: number;
  searchCount: number;
  otherToolCount: number;
  thoughtCount: number;
  failedCount: number;
  intermediateReplyCount: number;
}

export function createEmptyCounts(): WorkCounts {
  return {
    editedFiles: new Set(),
    readFiles: new Set(),
    commandCount: 0,
    searchCount: 0,
    otherToolCount: 0,
    thoughtCount: 0,
    failedCount: 0,
    intermediateReplyCount: 0,
  };
}

export function accumulateToolCall(counts: WorkCounts, call: ToolCallTimelineItem): void {
  if (call.status === "failed") {
    counts.failedCount += 1;
  }
  const detail = call.detail;
  const normalizedName = call.name.trim().toLowerCase();
  if (detail.type === "edit" || detail.type === "write") {
    counts.editedFiles.add(detail.filePath || call.callId);
  } else if (detail.type === "shell") {
    counts.commandCount += 1;
  } else if (detail.type === "read") {
    counts.readFiles.add(detail.filePath || call.callId);
  } else if (detail.type === "search" || SEARCH_NAME_PATTERN.test(normalizedName)) {
    counts.searchCount += 1;
  } else {
    counts.otherToolCount += 1;
  }
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

function buildActionParts(counts: WorkCounts, t: Translate): string[] {
  const parts: string[] = [];
  if (counts.editedFiles.size > 0) parts.push(t("work.editedFiles", { count: counts.editedFiles.size }));
  if (counts.commandCount > 0) parts.push(t("work.commands", { count: counts.commandCount }));
  if (counts.readFiles.size > 0) parts.push(t("work.readFiles", { count: counts.readFiles.size }));
  if (counts.searchCount > 0) parts.push(t("work.searches", { count: counts.searchCount }));
  if (counts.otherToolCount > 0) parts.push(t("work.otherTools", { count: counts.otherToolCount }));
  return parts;
}

/** 统计一组成员（工具调用 + 思考）。 */
export function countMembers(members: readonly WorkMember[]): WorkCounts {
  const counts = createEmptyCounts();
  for (const member of members) {
    if (member.kind === "tool_call") accumulateToolCall(counts, member.call);
    else counts.thoughtCount += 1;
  }
  return counts;
}

/** 生成工作组完成后的汇总文案，如 “Ran 5 commands, read 3 files”。 */
export function formatWorkSummary(counts: WorkCounts, t: Translate): string {
  const parts = buildActionParts(counts, t);
  if (parts.length === 0) return t(counts.thoughtCount > 0 ? "work.thought" : "work.worked");
  return capitalize(parts.join(t("work.separator")));
}

/** 统计折叠轮次里的工作、思考与中间回复。 */
export function countTurnParts(parts: readonly FoldedTurnPart[]): WorkCounts {
  const counts = createEmptyCounts();
  for (const part of parts) {
    if (part.kind === "work_group") {
      const groupCounts = countMembers(part.members);
      for (const file of groupCounts.editedFiles) counts.editedFiles.add(file);
      for (const file of groupCounts.readFiles) counts.readFiles.add(file);
      counts.commandCount += groupCounts.commandCount;
      counts.searchCount += groupCounts.searchCount;
      counts.otherToolCount += groupCounts.otherToolCount;
      counts.thoughtCount += groupCounts.thoughtCount;
      counts.failedCount += groupCounts.failedCount;
    } else if (part.kind === "thinking") {
      counts.thoughtCount += 1;
    } else {
      counts.intermediateReplyCount += 1;
    }
  }
  return counts;
}

/** 生成轮次折叠（只留最后回复）的汇总文案，如 “Worked · edited 2 files, ran 5 commands”。 */
export function formatTurnSummary(counts: WorkCounts, t: Translate): string {
  const actionParts = buildActionParts(counts, t);
  if (actionParts.length > 0) return t("turn.actions", { actions: actionParts.join(t("work.separator")) });
  if (counts.intermediateReplyCount > 0) {
    return counts.thoughtCount > 0
      ? t("turn.thoughtAndUpdates", { count: counts.intermediateReplyCount })
      : t("turn.replies", { count: counts.intermediateReplyCount });
  }
  return t(counts.thoughtCount > 0 ? "work.thought" : "work.worked");
}

export function shortPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * 去掉行内 Markdown 标记，供工作行单行预览用（如 Codex 思考标题 `**Checking …**`）。
 * 只处理粗体 / 斜体记号、行首 # 与引用符、反引号，不做完整 Markdown 解析。
 */
export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`+/g, "");
}

export function singleLine(text: string, maxLength = 64, appendEllipsis = true): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  const slice = compact.slice(0, maxLength - 1).replace(/[….\s]+$/, "");
  return appendEllipsis ? `${slice}…` : slice;
}

/** 保证文案末尾只有一个省略号，避免截断后再拼接产生 “……”。 */
function withSingleEllipsis(text: string): string {
  const trimmed = text.replace(/(?:…|\.{3})+$/, "").trimEnd();
  return `${trimmed}…`;
}

/** 运行中组头显示的“当前步骤”文案。 */
export function describeCurrentStep(member: WorkMember, t: Translate, paths: PathDisplay): string {
  if (member.kind === "reasoning") {
    return t("work.thinking");
  }
  const { call } = member;
  const detail = call.detail;
  switch (detail.type) {
    case "shell":
      return detail.command
        ? withSingleEllipsis(t("step.running", { target: singleLine(paths.text(detail.command), 56, false) }))
        : t("step.runningCommand");
    case "read":
      return detail.filePath ? withSingleEllipsis(t("step.reading", { path: shortPath(detail.filePath) })) : t("step.readingFile");
    case "edit":
      return detail.filePath ? withSingleEllipsis(t("step.editing", { path: shortPath(detail.filePath) })) : t("step.editingFile");
    case "write":
      return detail.filePath ? withSingleEllipsis(t("step.writing", { path: shortPath(detail.filePath) })) : t("step.writingFile");
    case "search":
      return detail.query
        ? withSingleEllipsis(t("step.searching", { query: singleLine(detail.query, 44, true) }))
        : t("step.searchingAny");
    case "fetch":
      return detail.url
        ? withSingleEllipsis(t("step.fetching", { url: singleLine(detail.url, 48, false) }))
        : t("step.fetchingUrl");
    case "worktree_setup":
      return detail.branchName
        ? withSingleEllipsis(t("step.settingUp", { branch: detail.branchName }))
        : t("step.settingUpWorktree");
    case "sub_agent":
      return detail.description
        ? withSingleEllipsis(singleLine(detail.description, 56, false))
        : withSingleEllipsis(t("step.running", { target: detail.subAgentType || t("step.subAgent") }));
    case "plan":
      return t("step.updatingPlan");
    case "plain_text":
      return detail.label
        ? withSingleEllipsis(singleLine(detail.label, 56, false))
        : withSingleEllipsis(t("step.running", { target: call.name }));
    case "unknown":
      return withSingleEllipsis(t("step.running", { target: call.name }));
  }
}

export interface ToolRowPresentation {
  icon: string;
  verb: string;
  target: string;
  meta: string | null;
  /** 工具自带的一句话描述；目前 Paseo 只给 sub_agent 保留了 description。 */
  description: string | null;
}

/** 工作行上显示的文字：有描述用描述，否则「动词 + 对象」。 */
export function toolRowLabel(info: ToolRowPresentation): string {
  if (info.description) return info.description;
  return info.target ? `${info.verb} ${info.target}` : info.verb;
}

/** 单条工具调用的紧凑展示文案（组内展开行、失败行、详情弹窗标题共用）。 */
export function describeToolCall(call: ToolCallTimelineItem, t: Translate, paths: PathDisplay): ToolRowPresentation {
  const detail: ToolCallDetail = call.detail;
  switch (detail.type) {
    case "shell": {
      const exitMeta =
        typeof detail.exitCode === "number" && detail.exitCode !== 0
          ? t("tool.exitCode", { code: detail.exitCode })
          : null;
      return {
        icon: "Terminal",
        verb: t("tool.run"),
        target: singleLine(paths.text(detail.command || call.name), 72),
        meta: exitMeta,
        description: null,
      };
    }
    case "read": {
      const range =
        detail.offset !== undefined
          ? detail.limit !== undefined
            ? `L${detail.offset}–${detail.offset + detail.limit}`
            : `L${detail.offset}`
          : null;
      return {
        icon: "FileText",
        verb: t("tool.read"),
        target: shortPath(detail.filePath) || call.name,
        meta: range,
        description: null,
      };
    }
    case "edit":
      return {
        icon: "Pencil",
        verb: t("tool.edit"),
        target: shortPath(detail.filePath) || call.name,
        meta: null,
        description: null,
      };
    case "write":
      return {
        icon: "FilePlus",
        verb: t("tool.write"),
        target: shortPath(detail.filePath) || call.name,
        meta: null,
        description: null,
      };
    case "search": {
      const meta =
        typeof detail.numMatches === "number"
          ? t("tool.matches", { count: detail.numMatches })
          : typeof detail.numFiles === "number"
            ? t("tool.files", { count: detail.numFiles })
            : null;
      return {
        icon: "Search",
        verb: t(detail.toolName === "glob" ? "tool.find" : "tool.search"),
        target: singleLine(paths.text(detail.query || call.name), 64),
        meta,
        description: null,
      };
    }
    case "fetch":
      return {
        icon: "Globe",
        verb: t("tool.fetch"),
        target: singleLine(detail.url || call.name, 64),
        meta: typeof detail.code === "number" ? String(detail.code) : null,
        description: null,
      };
    case "worktree_setup":
      return {
        icon: "GitBranch",
        verb: t("tool.worktree"),
        target: detail.branchName || shortPath(detail.worktreePath) || call.name,
        meta: null,
        description: null,
      };
    case "sub_agent":
      return {
        icon: "Bot",
        verb: detail.subAgentType || t("tool.agent"),
        target: singleLine(detail.description || call.name, 64),
        meta: detail.actions?.length ? t("tool.steps", { count: detail.actions.length }) : null,
        description: detail.description ? singleLine(detail.description, 72) : null,
      };
    case "plan":
      return {
        icon: "ListChecks",
        verb: t("tool.plan"),
        target: singleLine(detail.text, 64),
        meta: null,
        description: null,
      };
    case "plain_text":
      return {
        icon: "Wrench",
        verb: detail.label || call.name,
        target: detail.text ? singleLine(detail.text, 64) : "",
        meta: null,
        description: null,
      };
    case "unknown": {
      const target = extractUnknownSummary(detail.input);
      return {
        icon: "Wrench",
        verb: call.name,
        target,
        meta: null,
        description: null,
      };
    }
  }
}

function extractUnknownSummary(input: unknown): string {
  if (typeof input === "string") return singleLine(input, 60);
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  for (const key of ["path", "filePath", "command", "query", "url", "title", "description", "Prompt"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return singleLine(val, 60);
  }
  return "";
}

export function formatErrorText(error: unknown): string {
  if (error === null || error === undefined) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

export function formatDurationMs(durationMs: number | null, t: Translate): string | null {
  if (durationMs === null || durationMs < 1000) return null;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return t("duration.seconds", { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? t("duration.minutesSeconds", { minutes, seconds }) : t("duration.minutes", { minutes });
}

const fingerprintByItem = new WeakMap<object, string>();

/** 基于规范化全文的双 32 位哈希指纹（长度 + 64 位十六进制），区分首尾相同但中间不同的文本。 */
export function textFingerprint(text: string): string {
  const normalized = text.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x5381;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = (Math.imul(h2, 33) ^ code) >>> 0;
  }
  return `${normalized.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** 按条目对象引用缓存已完成思考的全文指纹，条目未变更时 O(1) 复用。 */
export function cachedItemTextFingerprint(item: { text: string }): string {
  const cached = fingerprintByItem.get(item);
  if (cached !== undefined) return cached;
  const computed = textFingerprint(item.text);
  fingerprintByItem.set(item, computed);
  return computed;
}
