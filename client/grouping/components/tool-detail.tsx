import React, { useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import type { ToolCallDetail, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SkeletonTokens } from "../../look/tokens";
import { formatErrorText } from "../summary";

interface ToolDetailViewProps {
  call: ToolCallTimelineItem;
  theme: PluginTheme;
  tokens: SkeletonTokens;
  /** 桌面内嵌限高；Modal 内不设限高。 */
  inModal?: boolean;
}

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
});

const MAX_INLINE_CHARS = 8000;

interface DiffLine {
  kind: "context" | "add" | "remove" | "meta";
  text: string;
}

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

function truncateText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_INLINE_CHARS) return { text, truncated: false };
  return { text: `${text.slice(0, MAX_INLINE_CHARS)}\n… (${text.length - MAX_INLINE_CHARS} chars omitted)`, truncated: true };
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

function CodeBlock({
  label,
  content,
  theme,
  radius,
  maxHeight,
}: {
  label?: string;
  content: string;
  theme: PluginTheme;
  radius: number;
  maxHeight?: number;
}) {
  const [copied, setCopied] = useState(false);
  const { text } = useMemo(() => truncateText(content), [content]);

  const handleCopy = () => {
    void copyText(content)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  return (
    <View
      style={[
        styles.block,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderRadius: radius,
        },
      ]}
    >
      {label ? (
        <View style={[styles.blockHeader, { borderBottomColor: theme.colors.border }]}>
          <Text style={[styles.blockLabel, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
            {label}
          </Text>
          <Pressable onPress={handleCopy} hitSlop={6} style={styles.copyBtn}>
            <Icon
              name={copied ? "Check" : "Copy"}
              size={12}
              color={copied ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      ) : null}
      <ScrollView
        style={maxHeight ? { maxHeight } : undefined}
        nestedScrollEnabled
        horizontal={false}
      >
        <Text
          selectable
          style={[
            styles.mono,
            {
              color: theme.colors.foreground,
              fontFamily: MONO_FONT,
            },
          ]}
        >
          {text}
        </Text>
      </ScrollView>
    </View>
  );
}

function DiffBlock({
  filePath,
  lines,
  theme,
  radius,
  maxHeight,
}: {
  filePath: string;
  lines: DiffLine[];
  theme: PluginTheme;
  radius: number;
  maxHeight?: number;
}) {
  return (
    <View
      style={[
        styles.block,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderRadius: radius,
        },
      ]}
    >
      <View style={[styles.blockHeader, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.blockLabel, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
          {filePath}
        </Text>
      </View>
      <ScrollView style={maxHeight ? { maxHeight } : undefined} nestedScrollEnabled>
        {lines.slice(0, 400).map((line, index) => {
          const color =
            line.kind === "add"
              ? theme.colors.statusSuccess
              : line.kind === "remove"
                ? theme.colors.statusDanger
                : line.kind === "meta"
                  ? theme.colors.foregroundMuted
                  : theme.colors.foreground;
          return (
            <Text
              key={index}
              selectable
              style={[
                styles.diffLine,
                {
                  color,
                  fontFamily: MONO_FONT,
                },
              ]}
            >
              {line.text}
            </Text>
          );
        })}
        {lines.length > 400 ? (
          <Text style={[styles.metaHint, { color: theme.colors.foregroundMuted }]}>
            … {lines.length - 400} more lines
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function renderDetailBody(
  call: ToolCallTimelineItem,
  theme: PluginTheme,
  radius: number,
  maxHeight: number | undefined,
) {
  const detail: ToolCallDetail = call.detail;
  switch (detail.type) {
    case "shell": {
      const header =
        typeof detail.exitCode === "number"
          ? `Command · exit ${detail.exitCode}`
          : detail.cwd
            ? `Command · ${detail.cwd}`
            : "Command";
      return (
        <View style={styles.sectionStack}>
          {detail.command ? (
            <CodeBlock label={header} content={detail.command} theme={theme} radius={radius} maxHeight={100} />
          ) : null}
          {detail.output ? (
            <CodeBlock label="Output" content={detail.output} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : call.status === "running" ? (
            <Text style={[styles.metaHint, { color: theme.colors.foregroundMuted }]}>Running…</Text>
          ) : null}
        </View>
      );
    }

    case "read": {
      const range =
        detail.offset !== undefined
          ? ` (L${detail.offset}${detail.limit !== undefined ? `–${detail.offset + detail.limit}` : ""})`
          : "";
      return (
        <View style={styles.sectionStack}>
          <Text selectable style={[styles.pathLine, { color: theme.colors.foregroundMuted, fontFamily: MONO_FONT }]}>
            {detail.filePath}
            {range}
          </Text>
          {detail.content ? (
            <CodeBlock content={detail.content} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );
    }

    case "edit": {
      const lines = detail.unifiedDiff
        ? parseUnifiedDiff(detail.unifiedDiff)
        : buildSimpleDiff(detail.oldString, detail.newString);
      if (lines.length === 0) {
        return (
          <Text selectable style={[styles.pathLine, { color: theme.colors.foregroundMuted, fontFamily: MONO_FONT }]}>
            {detail.filePath}
          </Text>
        );
      }
      return (
        <DiffBlock
          filePath={detail.filePath}
          lines={lines}
          theme={theme}
          radius={radius}
          maxHeight={maxHeight}
        />
      );
    }

    case "write":
      return (
        <View style={styles.sectionStack}>
          <Text selectable style={[styles.pathLine, { color: theme.colors.foregroundMuted, fontFamily: MONO_FONT }]}>
            {detail.filePath}
          </Text>
          {detail.content ? (
            <CodeBlock label="Content" content={detail.content} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );

    case "search": {
      const metaParts: string[] = [];
      if (typeof detail.numFiles === "number") metaParts.push(`${detail.numFiles} files`);
      if (typeof detail.numMatches === "number") metaParts.push(`${detail.numMatches} matches`);
      if (detail.truncated) metaParts.push("truncated");
      return (
        <View style={styles.sectionStack}>
          <Text selectable style={[styles.pathLine, { color: theme.colors.foreground, fontFamily: MONO_FONT }]}>
            {detail.query}
            {metaParts.length > 0 ? `  ·  ${metaParts.join(", ")}` : ""}
          </Text>
          {detail.filePaths && detail.filePaths.length > 0 ? (
            <CodeBlock
              label="Matched files"
              content={detail.filePaths.join("\n")}
              theme={theme}
              radius={radius}
              maxHeight={maxHeight}
            />
          ) : null}
          {detail.webResults && detail.webResults.length > 0 ? (
            <CodeBlock
              label="Results"
              content={detail.webResults.map((r) => `${r.title}\n${r.url}`).join("\n\n")}
              theme={theme}
              radius={radius}
              maxHeight={maxHeight}
            />
          ) : null}
          {detail.content ? (
            <CodeBlock label="Matches" content={detail.content} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );
    }

    case "fetch":
      return (
        <View style={styles.sectionStack}>
          <Text selectable style={[styles.pathLine, { color: theme.colors.foreground, fontFamily: MONO_FONT }]}>
            {detail.url}
            {typeof detail.code === "number" ? ` · ${detail.code}` : ""}
          </Text>
          {detail.result ? (
            <CodeBlock label="Response" content={detail.result} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );

    case "sub_agent":
      return (
        <View style={styles.sectionStack}>
          {detail.description ? (
            <Text style={[styles.metaText, { color: theme.colors.foreground }]}>{detail.description}</Text>
          ) : null}
          {detail.actions && detail.actions.length > 0 ? (
            <CodeBlock
              label="Actions"
              content={detail.actions
                .map((action) => `${action.index + 1}. ${action.toolName}${action.summary ? ` — ${action.summary}` : ""}`)
                .join("\n")}
              theme={theme}
              radius={radius}
              maxHeight={140}
            />
          ) : null}
          {detail.log ? (
            <CodeBlock label="Log" content={detail.log} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );

    case "worktree_setup":
      return (
        <View style={styles.sectionStack}>
          <Text selectable style={[styles.pathLine, { color: theme.colors.foregroundMuted, fontFamily: MONO_FONT }]}>
            {detail.branchName} · {detail.worktreePath}
          </Text>
          {detail.log ? (
            <CodeBlock label="Setup log" content={detail.log} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );

    case "plan":
      return (
        <View style={styles.markdownWrap}>
          <Markdown>{detail.text}</Markdown>
        </View>
      );

    case "plain_text":
      return detail.text ? (
        <CodeBlock
          label={detail.label || call.name}
          content={detail.text}
          theme={theme}
          radius={radius}
          maxHeight={maxHeight}
        />
      ) : null;

    case "unknown": {
      const inputStr = stringifyUnknown(detail.input);
      const outputStr = stringifyUnknown(detail.output);
      return (
        <View style={styles.sectionStack}>
          {inputStr ? (
            <CodeBlock label="Input" content={inputStr} theme={theme} radius={radius} maxHeight={140} />
          ) : null}
          {outputStr ? (
            <CodeBlock label="Output" content={outputStr} theme={theme} radius={radius} maxHeight={maxHeight} />
          ) : null}
        </View>
      );
    }
  }
}

/** 第三层工具调用详情视图，桌面就地展开和手机 Modal 共用。 */
export function ToolDetailView({ call, theme, tokens, inModal = false }: ToolDetailViewProps) {
  const errorText = call.status === "failed" ? formatErrorText(call.error) : "";
  const radius = Math.max(6, tokens.controlRadius - 2);
  const maxHeight = inModal ? undefined : 240;

  return (
    <View style={styles.container}>
      {errorText ? (
        <View
          style={[
            styles.errorBanner,
            {
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
              borderRadius: radius,
            },
          ]}
        >
          <Text selectable style={[styles.errorText, { color: theme.colors.statusDanger, fontFamily: MONO_FONT }]}>
            {errorText}
          </Text>
        </View>
      ) : null}
      {renderDetailBody(call, theme, radius, maxHeight)}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
    paddingTop: 6,
    paddingBottom: 4,
  },
  sectionStack: {
    gap: 6,
  },
  block: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  blockHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  blockLabel: {
    flex: 1,
    fontSize: 11,
    fontWeight: "500",
  },
  copyBtn: {
    padding: 2,
  },
  mono: {
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  diffLine: {
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 10,
  },
  pathLine: {
    fontSize: 12,
    lineHeight: 17,
  },
  metaText: {
    fontSize: 13,
    lineHeight: 18,
  },
  metaHint: {
    fontSize: 12,
    lineHeight: 16,
    paddingHorizontal: 4,
  },
  errorBanner: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
  },
  markdownWrap: {
    paddingHorizontal: 2,
  },
});
