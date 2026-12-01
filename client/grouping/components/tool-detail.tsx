import React, { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, copyText } from "@getpaseo/plugin/client/ui";
import type { ToolCallDetail, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { WorkRowColors } from "../../look/colors";
import type { SkeletonTokens } from "../../look/tokens";
import { formatErrorText } from "../summary";
import { ScrollBox } from "./scroll-box";

interface ToolDetailViewProps {
  call: ToolCallTimelineItem;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  colors: WorkRowColors;
  /** 输出区不限高：运行中的调用随输出长高；手机弹窗由弹窗自己滚动。 */
  unbounded: boolean;
}

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
});

const MAX_INLINE_CHARS = 8000;
const MAX_DIFF_LINES = 400;
/** 命令框最多这么高，超长的命令（heredoc 等）在框内滚动，不把输出挤出视野。 */
const HEAD_MAX_HEIGHT = 160;

interface DiffLine {
  kind: "context" | "add" | "remove" | "meta";
  text: string;
}

/** 顶部固定的命令框：命令、路径、查询、URL 这类「调用了什么」。 */
interface DetailHead {
  text: string;
  meta?: string;
  /** 有值时命令框右侧给「打开」，在 Paseo 文件面板打开该文件（与原生 Read/Edit/Write 行的按钮一致）。 */
  filePath?: string;
  line?: number;
}

/** 输出区的一段：同一调用有多段输出（搜索结果、子任务日志等）时用 label 区分。 */
type BodySection =
  | { kind: "text"; label?: string; text: string }
  | { kind: "diff"; lines: DiffLine[] }
  | { kind: "markdown"; text: string };

function parseUnifiedDiff(diff: string): DiffLine[] {
  return diff.split("\n").map((line) => {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "remove", text: line };
    return { kind: "context", text: line };
  });
}

function buildSimpleDiff(oldText: string | undefined, newText: string | undefined): DiffLine[] {
  const lines: DiffLine[] = [];
  if (oldText) {
    for (const line of oldText.split("\n")) lines.push({ kind: "remove", text: `- ${line}` });
  }
  if (newText) {
    for (const line of newText.split("\n")) lines.push({ kind: "add", text: `+ ${line}` });
  }
  return lines;
}

function truncateText(text: string): string {
  if (text.length <= MAX_INLINE_CHARS) return text;
  return `${text.slice(0, MAX_INLINE_CHARS)}\n… (${text.length - MAX_INLINE_CHARS} chars omitted)`;
}

function stringifyUnknown(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function textSection(label: string | undefined, value: string | undefined | null): BodySection[] {
  return value ? [{ kind: "text", label, text: value }] : [];
}

/** 把一次调用拆成「顶部命令框」和「下方输出」。 */
function splitDetail(call: ToolCallTimelineItem): { head: DetailHead | null; body: BodySection[] } {
  const detail: ToolCallDetail = call.detail;
  switch (detail.type) {
    case "shell":
      return {
        head: detail.command
          ? {
              text: `$ ${detail.command}`,
              meta: typeof detail.exitCode === "number" && detail.exitCode !== 0 ? `exit ${detail.exitCode}` : undefined,
            }
          : null,
        body: textSection(undefined, detail.output),
      };

    case "read": {
      const range =
        detail.offset !== undefined
          ? `L${detail.offset}${detail.limit !== undefined ? `–${detail.offset + detail.limit}` : ""}`
          : undefined;
      return {
        head: { text: detail.filePath, meta: range, filePath: detail.filePath, line: detail.offset },
        body: textSection(undefined, detail.content),
      };
    }

    case "edit": {
      const lines = detail.unifiedDiff
        ? parseUnifiedDiff(detail.unifiedDiff)
        : buildSimpleDiff(detail.oldString, detail.newString);
      return {
        head: { text: detail.filePath, filePath: detail.filePath },
        body: lines.length > 0 ? [{ kind: "diff", lines }] : [],
      };
    }

    case "write":
      return {
        head: { text: detail.filePath, filePath: detail.filePath },
        body: textSection(undefined, detail.content),
      };

    case "search": {
      const metaParts: string[] = [];
      if (typeof detail.numFiles === "number") metaParts.push(`${detail.numFiles} files`);
      if (typeof detail.numMatches === "number") metaParts.push(`${detail.numMatches} matches`);
      if (detail.truncated) metaParts.push("truncated");
      return {
        head: { text: detail.query, meta: metaParts.join(", ") || undefined },
        body: [
          ...textSection("Matched files", detail.filePaths?.join("\n")),
          ...textSection("Results", detail.webResults?.map((r) => `${r.title}\n${r.url}`).join("\n\n")),
          ...textSection("Matches", detail.content),
        ],
      };
    }

    case "fetch":
      return {
        head: { text: detail.url, meta: typeof detail.code === "number" ? String(detail.code) : undefined },
        body: textSection(undefined, detail.result),
      };

    case "sub_agent":
      return {
        head: detail.description ? { text: detail.description } : null,
        body: [
          ...textSection(
            "Actions",
            detail.actions
              ?.map((action) => `${action.index + 1}. ${action.toolName}${action.summary ? ` — ${action.summary}` : ""}`)
              .join("\n"),
          ),
          ...textSection("Log", detail.log),
        ],
      };

    case "worktree_setup":
      return {
        head: { text: `${detail.branchName} · ${detail.worktreePath}` },
        body: textSection(undefined, detail.log),
      };

    case "plan":
      return { head: null, body: [{ kind: "markdown", text: detail.text }] };

    case "plain_text":
      return { head: null, body: textSection(undefined, detail.text) };

    case "unknown": {
      const input = stringifyUnknown(detail.input);
      return {
        head: input ? { text: input } : null,
        body: textSection(undefined, stringifyUnknown(detail.output)),
      };
    }
  }
}

/** Markdown 的路径链接走 Paseo 自己的文件链接处理，点击在文件面板打开；SDK 没有直接打开文件的接口。 */
function fileLinkMarkdown(filePath: string, line: number | undefined): string {
  return `[打开](<${filePath}${line !== undefined ? `:${line}` : ""}>)`;
}

function CopyButton({ value, theme }: { value: string; theme: PluginTheme }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(value)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };
  return (
    <Pressable onPress={handleCopy} hitSlop={6} style={styles.headButton}>
      <Icon
        name={copied ? "Check" : "Copy"}
        size={12}
        color={copied ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
}

function HeadBox({
  head,
  theme,
  colors,
  radius,
}: {
  head: DetailHead;
  theme: PluginTheme;
  colors: WorkRowColors;
  radius: number;
}) {
  return (
    <View
      style={[
        styles.head,
        { borderColor: theme.colors.border, backgroundColor: colors.hoverFill, borderRadius: radius },
      ]}
    >
      <ScrollView style={styles.headScroll} nestedScrollEnabled>
        <Text selectable style={[styles.mono, { color: theme.colors.foreground, fontFamily: MONO_FONT }]}>
          {head.text}
        </Text>
      </ScrollView>
      {head.meta ? (
        <Text numberOfLines={1} style={[styles.headMeta, { color: theme.colors.foregroundMuted }]}>
          {head.meta}
        </Text>
      ) : null}
      {head.filePath ? (
        <View style={styles.headLink}>
          <Markdown>{fileLinkMarkdown(head.filePath, head.line)}</Markdown>
        </View>
      ) : null}
      <CopyButton value={head.text} theme={theme} />
    </View>
  );
}

function DiffView({ lines, theme }: { lines: DiffLine[]; theme: PluginTheme }) {
  return (
    <View>
      {lines.slice(0, MAX_DIFF_LINES).map((line, index) => {
        const color =
          line.kind === "add"
            ? theme.colors.statusSuccess
            : line.kind === "remove"
              ? theme.colors.statusDanger
              : line.kind === "meta"
                ? theme.colors.foregroundMuted
                : theme.colors.foreground;
        return (
          <Text key={index} selectable style={[styles.mono, { color, fontFamily: MONO_FONT }]}>
            {line.text}
          </Text>
        );
      })}
      {lines.length > MAX_DIFF_LINES ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
          … {lines.length - MAX_DIFF_LINES} more lines
        </Text>
      ) : null}
    </View>
  );
}

function BodySectionView({ section, theme }: { section: BodySection; theme: PluginTheme }) {
  const truncated = useMemo(() => (section.kind === "text" ? truncateText(section.text) : ""), [section]);
  if (section.kind === "diff") return <DiffView lines={section.lines} theme={theme} />;
  if (section.kind === "markdown") return <Markdown>{section.text}</Markdown>;
  return (
    <View>
      {section.label ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>{section.label}</Text>
      ) : null}
      <Text selectable style={[styles.mono, { color: theme.colors.foreground, fontFamily: MONO_FONT }]}>
        {truncated}
      </Text>
    </View>
  );
}

/**
 * 第三层工具调用详情，桌面就地展开和手机弹窗共用。
 * 命令（路径、查询）固定在顶部的细框里，带很弱的底色；输出在下面，无框无底色，超出限高时只有输出区滚动。
 */
export function ToolDetailView({ call, theme, tokens, colors, unbounded }: ToolDetailViewProps) {
  const { head, body } = useMemo(() => splitDetail(call), [call]);
  const errorText = call.status === "failed" ? formatErrorText(call.error) : "";
  const radius = Math.max(6, tokens.controlRadius - 2);
  const hasBody = errorText !== "" || body.length > 0;

  return (
    <View style={styles.container}>
      {head ? <HeadBox head={head} theme={theme} colors={colors} radius={radius} /> : null}
      {hasBody ? (
        <ScrollBox unbounded={unbounded}>
          <View style={styles.body}>
            {errorText ? (
              <Text selectable style={[styles.mono, { color: theme.colors.statusDanger, fontFamily: MONO_FONT }]}>
                {errorText}
              </Text>
            ) : null}
            {body.map((section, index) => (
              <BodySectionView key={index} section={section} theme={theme} />
            ))}
          </View>
        </ScrollBox>
      ) : call.status === "running" ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>Running…</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
    paddingTop: 6,
    paddingBottom: 4,
  },
  head: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  headScroll: {
    flex: 1,
    minWidth: 0,
    maxHeight: HEAD_MAX_HEIGHT,
  },
  headMeta: {
    flexShrink: 0,
    fontSize: 11,
    lineHeight: 17,
  },
  headLink: {
    flexShrink: 0,
  },
  headButton: {
    paddingVertical: 2,
  },
  body: {
    gap: 8,
    paddingHorizontal: 10,
  },
  mono: {
    fontSize: 12,
    lineHeight: 17,
  },
  sectionLabel: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "500",
  },
});
