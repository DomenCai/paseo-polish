import { useEffect, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type TextProps } from "react-native";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ToolCallDetail, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { workRowColors } from "../look/colors";
import { SKELETON_TOKENS } from "../look/tokens";
import { getPreferences, subscribePreferences } from "../preferences-store";
import type { Preferences } from "../../shared/preferences";

const FAILED_TOOL_CALL_KIND = "polish-failed-tool-call";
const FAILED_TOOL_CALL_TRANSFORMER_ID = "polish-native-failed-tool-call";

const failedToolCallSchema = z.object({
  callId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  errorText: z.string(),
  outputText: z.string().optional(),
});

type FailedToolCallData = z.output<typeof failedToolCallSchema>;

// 展开记忆：按 agentId:callId 保存在内存中，行被虚拟列表回收后重挂仍保持用户最后一次点击状态。
const expandedStateByKey = new Map<string, boolean>();

function truncateSingleLine(text: string, maxLength = 88): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLength) return oneLine;
  return `${oneLine.slice(0, maxLength - 1)}…`;
}

function formatUnknown(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (value instanceof Error) return value.message;
  if (typeof value === "object" && "message" in value && typeof value.message === "string") {
    return value.message.trim();
  }
  return JSON.stringify(value, null, 2);
}

function extractSummaryAndOutput(detail: ToolCallDetail): { summary: string; outputText?: string } {
  switch (detail.type) {
    case "shell": {
      const exitNote =
        detail.exitCode !== undefined && detail.exitCode !== null
          ? `exit ${detail.exitCode}`
          : "";
      const parts = [exitNote, detail.output?.trim()].filter(Boolean);
      return {
        summary: truncateSingleLine(detail.command),
        outputText: parts.length > 0 ? parts.join("\n") : undefined,
      };
    }
    case "read":
      return { summary: truncateSingleLine(detail.filePath), outputText: detail.content };
    case "edit":
      return {
        summary: truncateSingleLine(detail.filePath),
        outputText: detail.unifiedDiff ?? detail.newString,
      };
    case "write":
      return { summary: truncateSingleLine(detail.filePath), outputText: detail.content };
    case "search":
      return {
        summary: truncateSingleLine(detail.query),
        outputText: detail.content ?? detail.filePaths?.join("\n"),
      };
    case "fetch": {
      const statusLine = detail.code ? `HTTP ${detail.code}${detail.codeText ? ` ${detail.codeText}` : ""}` : "";
      const parts = [statusLine, detail.result?.trim()].filter(Boolean);
      return {
        summary: truncateSingleLine(detail.url),
        outputText: parts.length > 0 ? parts.join("\n") : undefined,
      };
    }
    case "worktree_setup":
      return {
        summary: truncateSingleLine(detail.branchName || detail.worktreePath),
        outputText: detail.log || undefined,
      };
    case "sub_agent":
      return {
        summary: truncateSingleLine(detail.description || detail.subAgentType || ""),
        outputText: detail.log,
      };
    case "plain_text":
      return {
        summary: truncateSingleLine(detail.label || detail.text || ""),
        outputText: detail.text,
      };
    case "plan":
      return { summary: truncateSingleLine(detail.text), outputText: detail.text };
    case "unknown": {
      let summary = "";
      if (detail.input && typeof detail.input === "object") {
        const record = detail.input as Record<string, unknown>;
        for (const key of ["command", "filePath", "file_path", "path", "query", "url", "pattern"]) {
          if (typeof record[key] === "string" && record[key].trim()) {
            summary = truncateSingleLine(record[key]);
            break;
          }
        }
      }
      const output = formatUnknown(detail.output);
      return { summary, outputText: output || undefined };
    }
  }
}

function toFailedRowData(item: Extract<ToolCallTimelineItem, { status: "failed" }>): FailedToolCallData {
  const { summary, outputText } = extractSummaryAndOutput(item.detail);
  const errorText = formatUnknown(item.error);
  return {
    callId: item.callId,
    toolName: item.name,
    summary,
    errorText,
    ...(outputText ? { outputText } : {}),
  };
}

function useSkeleton(): Preferences["skeleton"] {
  const [skeleton, setSkeleton] = useState<Preferences["skeleton"]>(() => getPreferences().skeleton);
  useEffect(
    () =>
      subscribePreferences((next) => {
        setSkeleton(next.skeleton);
      }),
    [],
  );
  return skeleton;
}

const MONO_FONT_FAMILY = Platform.select({
  ios: "Menlo",
  web: 'SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  default: "monospace",
});

// 标记 data-pmono，避免桌面端被 Paseo 全局 UI 字体规则覆写为无衬线字体。
const MONO_DATASET = { dataSet: { pmono: "" } } as unknown as Partial<TextProps>;

function FailedToolCallRow({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<FailedToolCallData>) {
  const skeleton = useSkeleton();
  const tokens = SKELETON_TOKENS[skeleton];
  const { callId, toolName, summary, errorText, outputText } = item.data;
  const stateKey = `${agentId}:${callId}`;

  const [expanded, setExpanded] = useState(() => expandedStateByKey.get(stateKey) ?? false);
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    setExpanded(expandedStateByKey.get(stateKey) ?? false);
  }, [stateKey]);

  const toggle = () => {
    setExpanded((prev) => {
      const next = !prev;
      expandedStateByKey.set(stateKey, next);
      return next;
    });
  };

  const title = summary ? `失败：${toolName} ${summary}` : `失败：${toolName}`;
  const hasDetails = Boolean(errorText || outputText);
  const rowColors = workRowColors(theme);

  return (
    <View style={styles.container}>
      <Pressable
        onPress={toggle}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={[
          styles.header,
          {
            minHeight: tokens.workRowHeight,
            borderRadius: tokens.controlRadius,
            backgroundColor: hovered || expanded ? rowColors.hoverFill : "transparent",
          },
        ]}
      >
        <Icon name="CircleAlert" size={14} color={theme.colors.statusDanger} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[
            styles.title,
            {
              color: hovered || expanded ? theme.colors.foreground : theme.colors.statusDanger,
            },
          ]}
        >
          {title}
        </Text>
        <Text
          style={[
            styles.chevron,
            {
              color: rowColors.text,
              transform: [{ rotate: expanded ? "90deg" : "0deg" }],
            },
          ]}
        >
          ›
        </Text>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.details,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderRadius: tokens.controlRadius,
            },
          ]}
        >
          {errorText ? (
            <View style={styles.section}>
              <Text style={[styles.sectionLabel, { color: theme.colors.statusDanger }]}>错误</Text>
              <ScrollView style={styles.detailScroll} nestedScrollEnabled>
                <Text
                  selectable
                  {...MONO_DATASET}
                  style={[styles.monoText, { color: theme.colors.foreground }]}
                >
                  {errorText}
                </Text>
              </ScrollView>
            </View>
          ) : null}

          {outputText ? (
            <View style={styles.section}>
              <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>输出</Text>
              <ScrollView style={styles.detailScroll} nestedScrollEnabled>
                <Text
                  selectable
                  {...MONO_DATASET}
                  style={[styles.monoText, { color: theme.colors.foregroundMuted }]}
                >
                  {outputText}
                </Text>
              </ScrollView>
            </View>
          ) : null}

          {!hasDetails ? (
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              无更多错误或输出信息
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginVertical: 2,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  title: {
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 20,
  },
  chevron: {
    fontSize: 15,
    lineHeight: 16,
    marginLeft: 2,
  },
  details: {
    marginTop: 4,
    padding: 10,
    borderWidth: 1,
    gap: 10,
  },
  section: {
    gap: 4,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  detailScroll: {
    maxHeight: 220,
  },
  monoText: {
    fontFamily: MONO_FONT_FAMILY,
    fontSize: 12,
    lineHeight: 18,
  },
  emptyText: {
    fontSize: 12,
  },
});

export interface FailedToolCallController {
  sync(prefs: Pick<Preferences, "grouping" | "surfaceFailures">): void;
  dispose(): void;
}

export function createFailedToolCallController(
  client: PluginClientContext,
): FailedToolCallController {
  const removeRenderer = client.addTimelineRenderer({
    kind: FAILED_TOOL_CALL_KIND,
    version: 1,
    schema: failedToolCallSchema,
    Component: FailedToolCallRow,
  });

  let removeTransformer: (() => void | Promise<void>) | null = null;
  let desiredEnabled = false;
  let disposed = false;
  let syncToken = 0;

  const registerTransformer = () => {
    if (removeTransformer) return;
    removeTransformer = client.addTimelineTransformer({
      id: FAILED_TOOL_CALL_TRANSFORMER_ID,
      query: { itemType: "tool_call" },
      transform({ item }) {
        if (item.status !== "failed") return undefined;
        return {
          items: [
            {
              type: "plugin",
              id: `polish-failed:${item.callId}`,
              kind: FAILED_TOOL_CALL_KIND,
              version: 1,
              data: toFailedRowData(item),
            },
          ],
        };
      },
    });
  };

  const unregisterTransformer = () => {
    if (!removeTransformer) return;
    const cleanup = removeTransformer;
    removeTransformer = null;
    void cleanup();
  };

  return {
    sync(prefs) {
      // 仅在原生分组且开启失败上浮时注册；grouping=plugin 时由 V2 接管，严禁同时注册。
      // 注销同步执行，注册延后到当前偏好广播的微任务之后，确保从 plugin 切回 native 时
      // V2 的同步注销先完成，注册表不会出现两者并存的中间态。
      const shouldEnable = prefs.grouping === "native" && prefs.surfaceFailures;
      desiredEnabled = shouldEnable;
      syncToken += 1;

      if (!shouldEnable) {
        unregisterTransformer();
        return;
      }

      if (removeTransformer) return;
      const scheduledToken = syncToken;
      void Promise.resolve().then(() => {
        if (disposed || !desiredEnabled || scheduledToken !== syncToken) return;
        registerTransformer();
      });
    },
    dispose() {
      disposed = true;
      desiredEnabled = false;
      syncToken += 1;
      unregisterTransformer();
      void removeRenderer();
    },
  };
}
