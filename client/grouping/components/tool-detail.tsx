import React, { useMemo, useState, type ReactNode, type RefObject } from "react";
import { Dimensions, Platform, Pressable, ScrollView, StyleSheet, Text, View, type TextStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText } from "@getpaseo/plugin/client/ui";
import type { ToolCallDetail, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { WorkRowColors } from "../../look/colors";
import { messages, type Translate } from "../../i18n";
import { COMPACT_WIDTH, isPaseoDesktop } from "../../platform";
import type { PathDisplay } from "../paths";
import { formatErrorText } from "../summary";
import { ScrollBox } from "./scroll-box";

interface ToolDetailViewProps {
  call: ToolCallTimelineItem;
  theme: PluginTheme;
  tokens: { controlRadius: number; wrapLines: boolean };
  colors: WorkRowColors;
  /** 内联时，运行中的调用随输出长高。 */
  unbounded?: boolean;
  /** 手机弹框负责竖向滚动，详情内部不用竖向滚动容器。 */
  inModal?: boolean;
  paths: PathDisplay;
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
const HEAD_ACTION_ICON_SIZE = 14;
const HEAD_ACTION_HIT_SLOP = 2;

function defaultsToWrap(inModal: boolean): boolean {
  if (Platform.OS === "ios") return !Platform.isPad;
  if (Platform.OS === "android") {
    const { width, height } = Dimensions.get("screen");
    // 短边不随旋转变化；手机横过来仍沿用手机默认值。
    return Math.min(width, height) < COMPACT_WIDTH;
  }
  return inModal && !isPaseoDesktop();
}

/** 网页端 Text 默认 pre-wrap，不换行要显式改成 pre（同 Paseo tool-call-details 的 scrollText）；原生在横向 ScrollView 里本来就不换行。 */
const NO_WRAP_TEXT = Platform.OS === "web" ? ({ whiteSpace: "pre", overflowWrap: "normal" } as unknown as TextStyle) : null;

/** 不换行时把输出包进横向滚动。 */
function LongLines({ wrap, children }: { wrap: boolean; children: React.ReactNode }) {
  if (wrap) return <>{children}</>;
  return (
    <ScrollView horizontal directionalLockEnabled nestedScrollEnabled showsHorizontalScrollIndicator>
      {children}
    </ScrollView>
  );
}

interface DiffLine {
  kind: "context" | "add" | "remove" | "meta";
  text: string;
}

/** 顶部固定的命令框：命令、路径、查询、URL 这类「调用了什么」。退出码、行号范围等元信息已在成员行上，这里不重复。 */
interface DetailHead {
  /** 显示的文字（路径已按 PathDisplay 缩写）。 */
  text: string;
  /** 复制的原文：完整绝对路径、未缩写的命令。 */
  copy: string;
}

function headOf(raw: string, shown: string): DetailHead {
  return { text: shown, copy: raw };
}

/** 输出区分段标题，对应翻译键 detail.<label>。 */
type SectionLabel = "matchedFiles" | "results" | "matches" | "actions" | "log";

/** 输出区的一段：同一调用有多段输出（搜索结果、子任务日志等）时用 label 区分。 */
type BodySection =
  | { kind: "text"; label?: SectionLabel; text: string }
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

function truncateText(text: string, t: Translate): string {
  if (text.length <= MAX_INLINE_CHARS) return text;
  return `${text.slice(0, MAX_INLINE_CHARS)}\n${t("detail.charsOmitted", { count: text.length - MAX_INLINE_CHARS })}`;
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

function textSection(label: SectionLabel | undefined, value: string | undefined | null): BodySection[] {
  return value ? [{ kind: "text", label, text: value }] : [];
}

/** 把一次调用拆成「顶部命令框」和「下方输出」。 */
function splitDetail(call: ToolCallTimelineItem, paths: PathDisplay): { head: DetailHead | null; body: BodySection[] } {
  const detail: ToolCallDetail = call.detail;
  switch (detail.type) {
    case "shell":
      return {
        head: detail.command ? headOf(`$ ${detail.command}`, `$ ${paths.text(detail.command)}`) : null,
        body: textSection(undefined, detail.output && paths.output(detail.output)),
      };

    case "read":
      return { head: headOf(detail.filePath, paths.path(detail.filePath)), body: textSection(undefined, detail.content) };

    case "edit": {
      const lines = detail.unifiedDiff
        ? parseUnifiedDiff(detail.unifiedDiff)
        : buildSimpleDiff(detail.oldString, detail.newString);
      return {
        head: headOf(detail.filePath, paths.path(detail.filePath)),
        body: lines.length > 0 ? [{ kind: "diff", lines }] : [],
      };
    }

    case "write":
      return {
        head: headOf(detail.filePath, paths.path(detail.filePath)),
        body: textSection(undefined, detail.content),
      };

    case "search": {
      return {
        head: headOf(detail.query, paths.text(detail.query)),
        body: [
          ...textSection("matchedFiles", detail.filePaths?.map((path) => paths.path(path)).join("\n")),
          ...textSection("results", detail.webResults?.map((r) => `${r.title}\n${r.url}`).join("\n\n")),
          ...textSection("matches", detail.content && paths.output(detail.content)),
        ],
      };
    }

    case "fetch":
      return {
        head: headOf(detail.url, detail.url),
        body: textSection(undefined, detail.result),
      };

    case "sub_agent":
      return {
        head: detail.description ? headOf(detail.description, detail.description) : null,
        body: [
          ...textSection(
            "actions",
            detail.actions
              ?.map((action) => `${action.index + 1}. ${action.toolName}${action.summary ? ` — ${action.summary}` : ""}`)
              .join("\n"),
          ),
          ...textSection("log", detail.log),
        ],
      };

    case "worktree_setup":
      return {
        head: headOf(
          `${detail.branchName} · ${detail.worktreePath}`,
          `${detail.branchName} · ${paths.path(detail.worktreePath)}`,
        ),
        body: textSection(undefined, detail.log),
      };

    case "plan":
      return { head: null, body: [{ kind: "markdown", text: detail.text }] };

    case "plain_text":
      return { head: null, body: textSection(undefined, detail.text) };

    case "unknown": {
      const input = stringifyUnknown(detail.input);
      return {
        head: input ? headOf(input, paths.text(input)) : null,
        body: textSection(undefined, stringifyUnknown(detail.output)),
      };
    }
  }
}

/** Read / Edit / Write 可在 Paseo 文件面板打开的目标（Read 带起始行），其他调用为 null。 */
export function openFileTarget(call: ToolCallTimelineItem): string | null {
  const detail = call.detail;
  if (detail.type === "read") return detail.offset !== undefined ? `${detail.filePath}:${detail.offset}` : detail.filePath;
  if (detail.type === "edit" || detail.type === "write") return detail.filePath;
  return null;
}

/**
 * 成员行右侧的「打开文件」图标，对照原生 Read / Edit / Write 行悬停时的按钮。
 * SDK 没有打开文件的接口：点图标时转发点击给 HiddenFileLink 里的 Markdown 文件链接，
 * 由 Paseo 自己的文件链接处理在文件面板打开。只在网页端可用（要点 DOM 里的 <a>）。
 */
export function OpenFileButton({
  linkHost,
  label,
  color,
  hoverColor,
}: {
  linkHost: RefObject<View | null>;
  label: string;
  color: string;
  hoverColor: string;
}) {
  const [hovered, setHovered] = useState(false);
  const open = () => {
    const host = linkHost.current as unknown as { querySelector(selector: string): { click(): void } | null } | null;
    host?.querySelector("a")?.click();
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={open}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      hitSlop={6}
    >
      <Icon name="FileSymlink" size={14} color={hovered ? hoverColor : color} />
    </Pressable>
  );
}

/**
 * OpenFileButton 转发点击的隐藏文件链接。必须放在行的 Pressable 外面：
 * 转发的 click 会沿 DOM 冒泡，落在行 Pressable 里会顺带触发它的 onPress，把行展开或收起。
 */
export function HiddenFileLink({ target, ref }: { target: string; ref: RefObject<View | null> }) {
  return (
    <View ref={ref} style={styles.hiddenLink}>
      <Markdown>{`[open](<${target}>)`}</Markdown>
    </View>
  );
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
    <Pressable onPress={handleCopy} hitSlop={HEAD_ACTION_HIT_SLOP} style={styles.headAction}>
      <Icon
        name={copied ? "Check" : "Copy"}
        size={HEAD_ACTION_ICON_SIZE}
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
  inModal,
  wrapButton,
}: {
  head: DetailHead;
  theme: PluginTheme;
  colors: WorkRowColors;
  radius: number;
  inModal: boolean;
  wrapButton: ReactNode;
}) {
  const command = (
    <Text selectable style={[styles.mono, { color: theme.colors.foreground, fontFamily: MONO_FONT }]}>
      {head.text}
    </Text>
  );
  return (
    <View
      style={[
        styles.head,
        { borderColor: theme.colors.border, backgroundColor: colors.hoverFill, borderRadius: radius },
      ]}
    >
      {inModal ? (
        <View style={styles.headText}>{command}</View>
      ) : (
        <ScrollView style={[styles.headText, styles.headScroll]} nestedScrollEnabled>
          {command}
        </ScrollView>
      )}
      <View style={styles.headActions}>
        {wrapButton}
        <CopyButton value={head.copy} theme={theme} />
      </View>
    </View>
  );
}

function DiffView({ lines, theme, wrap }: { lines: DiffLine[]; theme: PluginTheme; wrap: boolean }) {
  const { t } = useTranslation(messages);
  return (
    <View>
      <LongLines wrap={wrap}>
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
              <Text key={index} selectable style={[styles.mono, { color, fontFamily: MONO_FONT }, wrap ? null : NO_WRAP_TEXT]}>
                {line.text}
              </Text>
            );
          })}
        </View>
      </LongLines>
      {lines.length > MAX_DIFF_LINES ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
          {t("detail.moreLines", { count: lines.length - MAX_DIFF_LINES })}
        </Text>
      ) : null}
    </View>
  );
}

function BodySectionView({ section, theme, wrap }: { section: BodySection; theme: PluginTheme; wrap: boolean }) {
  const { t } = useTranslation(messages);
  const truncated = useMemo(() => (section.kind === "text" ? truncateText(section.text, t) : ""), [section, t]);
  if (section.kind === "diff") return <DiffView lines={section.lines} theme={theme} wrap={wrap} />;
  if (section.kind === "markdown") return <Markdown>{section.text}</Markdown>;
  return (
    <View>
      {section.label ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>{t(`detail.${section.label}`)}</Text>
      ) : null}
      <LongLines wrap={wrap}>
        <Text selectable style={[styles.mono, { color: theme.colors.foreground, fontFamily: MONO_FONT }, wrap ? null : NO_WRAP_TEXT]}>
          {truncated}
        </Text>
      </LongLines>
    </View>
  );
}

/**
 * 第三层工具调用详情，桌面就地展开和手机弹窗共用。
 * 命令（路径、查询）固定在顶部的细框里，带很弱的底色；输出在下面，无框无底色，超出限高时只有输出区滚动。
 */
export function ToolDetailView({ call, theme, tokens, colors, unbounded, inModal = false, paths }: ToolDetailViewProps) {
  const { t } = useTranslation(messages);
  const { head, body } = useMemo(() => splitDetail(call, paths), [call, paths]);
  const [wrapOverride, setWrapOverride] = useState<boolean>();
  const wrap = wrapOverride ?? (defaultsToWrap(inModal) || tokens.wrapLines);
  const errorText = call.status === "failed" ? formatErrorText(call.error) : "";
  const radius = Math.max(6, tokens.controlRadius - 2);
  const controlsWrap = errorText !== "" || body.some((section) => section.kind !== "markdown");
  const wrapButton = controlsWrap ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("detail.wrap")}
      accessibilityHint={t(wrap ? "detail.disableWrap" : "detail.enableWrap")}
      accessibilityState={{ selected: wrap }}
      onPress={() => setWrapOverride(!wrap)}
      hitSlop={HEAD_ACTION_HIT_SLOP}
      style={[styles.headAction, wrap ? { backgroundColor: colors.hairline } : null]}
    >
      <Icon name="TextWrap" size={HEAD_ACTION_ICON_SIZE} color={theme.colors.foregroundMuted} />
    </Pressable>
  ) : null;
  const output = errorText !== "" || body.length > 0 ? (
    <View style={styles.body}>
      {errorText ? (
        <LongLines wrap={wrap}>
          <Text selectable style={[styles.mono, { color: theme.colors.statusDanger, fontFamily: MONO_FONT }, wrap ? null : NO_WRAP_TEXT]}>
            {errorText}
          </Text>
        </LongLines>
      ) : null}
      {body.map((section, index) => (
        <BodySectionView key={index} section={section} theme={theme} wrap={wrap} />
      ))}
    </View>
  ) : null;

  return (
    <View style={styles.container}>
      {head ? (
        <HeadBox head={head} theme={theme} colors={colors} radius={radius} inModal={inModal} wrapButton={wrapButton} />
      ) : wrapButton ? (
        <View style={styles.outputHeader}>{wrapButton}</View>
      ) : null}
      {output ? (
        inModal ? output : <ScrollBox unbounded={unbounded}>{output}</ScrollBox>
      ) : call.status === "running" ? (
        <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>{t("detail.running")}</Text>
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
  headText: {
    flex: 1,
    minWidth: 0,
    paddingTop: 5,
  },
  headScroll: {
    maxHeight: HEAD_MAX_HEIGHT,
  },
  outputHeader: {
    alignItems: "flex-end",
    paddingHorizontal: 10,
  },
  headActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  headAction: {
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
    width: 22,
    height: 22,
  },
  hiddenLink: {
    display: "none",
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
