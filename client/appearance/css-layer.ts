import type { PluginI18n } from "@getpaseo/plugin/client";
import type { Preferences } from "../../shared/preferences";
import { isDarkColor, replyAccentColor } from "../look/colors";
import { currentStyleOptions, styleTokens, type StyleTokens } from "../look/tokens";
import { isPaseoDesktop } from "../platform";
import {
  COMPACT_QUERY,
  REPLY_CODE_BLOCK,
  REPLY_CODE_TEXT,
  REPLY_WRAP_BUTTON,
  REPLY_WRAP_OVERRIDE,
  watchReplyCodeWrap,
} from "./reply-code-wrap";

const STYLE_ID = "polish-css";
const SCHEME_ATTR = "data-polish-scheme";

// 与 Paseo SDK 的 TextWrap 图标一致；网页代码块按钮不经过 React Native。
const WRAP_ICON = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18M3 12h14a3.5 3.5 0 0 1 0 7h-4m3-3-3 3 3 3M3 19h6"/></svg>')}")`;

type Scheme = "dark" | "light";

// tsconfig 不包含 DOM lib（插件同时面向 iOS / Android / Web），这里声明最小所需 DOM 形状。
interface MinimalStyleDeclaration {
  backgroundColor: string;
  getPropertyValue(name: string): string;
}
interface MinimalElement {
  id?: string;
  textContent: string | null;
  firstElementChild: MinimalElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild(child: MinimalElement): void;
  remove(): void;
}
interface MinimalDocument {
  documentElement: MinimalElement;
  head: MinimalElement;
  body: MinimalElement | null;
  getElementById(id: string): MinimalElement | null;
  createElement(tag: string): MinimalElement;
}
interface MinimalMediaQueryList {
  matches: boolean;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}
interface MinimalObserver {
  observe(target: MinimalElement, options: Record<string, boolean | string[]>): void;
  disconnect(): void;
}
interface WebGlobals {
  document?: MinimalDocument;
  getComputedStyle?: (el: MinimalElement) => MinimalStyleDeclaration;
  matchMedia?: (query: string) => MinimalMediaQueryList;
  MutationObserver?: new (callback: () => void) => MinimalObserver;
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
}

function getWebGlobals(): WebGlobals {
  return globalThis as unknown as WebGlobals;
}

function detectScheme(g: WebGlobals): Scheme {
  const doc = g.document;
  if (doc && g.getComputedStyle) {
    const rootStyle = g.getComputedStyle(doc.documentElement);
    for (const prop of ["--colors-surface0", "--colors-background"]) {
      const dark = isDarkColor(rootStyle.getPropertyValue(prop));
      if (dark !== null) return dark ? "dark" : "light";
    }

    const rootEl = doc.getElementById("root");
    const candidates = [doc.body, rootEl, rootEl?.firstElementChild ?? null];
    for (const el of candidates) {
      if (!el) continue;
      const dark = isDarkColor(g.getComputedStyle(el).backgroundColor);
      if (dark !== null) return dark ? "dark" : "light";
    }
  }
  return g.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const MD = '[data-testid="assistant-message"]';

/** Markdown 元素在网页端是语义标签，复制副本上带 data-paseo-markdown-tag，两种都认。 */
function mdTag(tag: string): string {
  return `:is(${tag}, [data-paseo-markdown-tag="${tag}"])`;
}

/** 回复里 h1–h6 的字号（px）。正文是 15px，原生标题 24 / 21 / 18 / 17 / 15 / 15 太抢眼。 */
const HEADING_SIZES = [19, 17, 16, 15, 15, 15] as const;

const tableCell = `:is(th, td, [data-paseo-markdown-tag="th"], [data-paseo-markdown-tag="td"])`;

/**
 * 笔记风格的标题色：回复强调色往正文色渐变，h1 最浓，逐级更接近正文，H5、H6 同色。
 * 取代原先写死的 Blue Topaz 彩虹色，那组颜色和外观强调色、链接色互相打架。
 * 两端都是可读的文字色，混合后的对比度不低于两者中较低的一端。
 */
const HEADING_ACCENT_MIX = [100, 85, 70, 58, 46, 46] as const;

/** 笔记式 Markdown 排版（取自 Blue Topaz）：强调色渐变标题、强调色引用块、带表头底色的斑马表格、半透明代码底、加粗行内代码。 */
function notesMarkdown(t: StyleTokens): string {
  const headings = HEADING_ACCENT_MIX.map(
    (percent, index) => `
${MD} ${mdTag(`h${index + 1}`)} {
  color: color-mix(in oklab, var(--polish-accent) ${percent}%, var(--colors-foreground)) !important;
}`,
  ).join("\n");

  return `
${headings}

${MD} ${mdTag("blockquote")} {
  border-left: 5px solid var(--polish-accent) !important;
  border-radius: 0 ${t.controlRadius}px ${t.controlRadius}px 0 !important;
  background-color: color-mix(in srgb, var(--polish-accent) 8%, transparent) !important;
}

${MD} ${mdTag("table")} {
  border: 1px solid var(--polish-border-subtle) !important;
}

${MD} ${tableCell} {
  border-color: var(--polish-border-subtle) !important;
}

${MD} :is(td, [data-paseo-markdown-tag="td"]) {
  background-color: transparent !important;
}

${MD} :is(th, [data-paseo-markdown-tag="th"]) {
  background-color: color-mix(in srgb, var(--polish-accent) 10%, transparent) !important;
}

${MD} :is(${["tbody", "table"].map(mdTag).join(", ")}) > ${mdTag("tr")}:nth-child(odd):not(:has(th, [data-paseo-markdown-tag="th"])) {
  background-color: transparent !important;
}

${MD} :is(${["tbody", "table"].map(mdTag).join(", ")}) > ${mdTag("tr")}:nth-child(even):not(:has(th, [data-paseo-markdown-tag="th"])) {
  background-color: color-mix(in srgb, var(--colors-foreground, #c6c6c6) 4%, transparent) !important;
}

html[${SCHEME_ATTR}="dark"] ${MD} [data-paseo-markdown-tag="pre"] {
  background-color: rgb(0 0 0 / 28%) !important;
}

html[${SCHEME_ATTR}="light"] ${MD} [data-paseo-markdown-tag="pre"] {
  background-color: rgb(0 0 0 / 4%) !important;
}

${MD} :is(code, [data-paseo-markdown-tag="code"]):not([data-paseo-markdown-tag="pre"] *):not(pre *) {
  font-weight: 600 !important;
}
`;
}

/** 跟随外观时的回复强调色：宿主链接用的 accentBright（插件主题里等于 accent）。 */
const THEME_ACCENT = "var(--colors-accent-bright, var(--colors-accent))";

function buildCss(t: StyleTokens, wrapLines: boolean, accent: Record<Scheme, string>): string {
  // 输入框：核对 ComposerDock 源码后确认桌面端输入栏与消息列表垂直并排，消息不从下方滚过，故不加毛玻璃。
  // 不用分隔线时（舒展）靠更柔和的大阴影和留白区分，气泡也不描边。
  const soft = !t.dividers;
  const composerShadowDark = soft
    ? "inset 0 1px 0 rgb(255 255 255 / 5%), 0 14px 36px -14px rgb(0 0 0 / 60%)"
    : "inset 0 1px 0 rgb(255 255 255 / 6%), 0 14px 32px -18px rgb(0 0 0 / 75%)";
  const composerShadowLight = soft
    ? "inset 0 1px 0 rgb(255 255 255 / 80%), 0 6px 24px -6px rgb(0 0 0 / 8%), 0 1px 3px rgb(0 0 0 / 4%)"
    : "inset 0 1px 0 rgb(255 255 255 / 70%), 0 2px 6px rgb(0 0 0 / 6%)";
  const composerBorderDark = soft ? "rgb(255 255 255 / 7%)" : "rgb(255 255 255 / 9%)";
  const composerBorderLight = soft ? "rgb(0 0 0 / 7%)" : "rgb(0 0 0 / 10%)";

  const bubbleBorderDark = soft ? "transparent" : "rgb(255 255 255 / 7%)";
  const bubbleBorderLight = soft ? "transparent" : "rgb(0 0 0 / 6%)";

  const dividerDark = t.dividers ? "rgb(255 255 255 / 8%)" : "rgb(255 255 255 / 4%)";
  const dividerLight = t.dividers ? "rgb(0 0 0 / 8%)" : "rgb(0 0 0 / 4%)";
  const internalDividerDark = t.dividers ? "rgb(255 255 255 / 7%)" : "transparent";
  const internalDividerLight = t.dividers ? "rgb(0 0 0 / 7%)" : "transparent";

  // 文件链接判据（均限定在回复正文内，属性值比较不区分大小写）：
  // 1) file: 协议；
  // 2) 其余 href 非空，不以空白、# 开头，不含 ?，不是常见的非文件协议（http/https/mailto/tel/sms/geo/data/javascript），
  //    且不含 ://，覆盖显式相对路径、绝对路径与被识别的路径；排除名单不是完整分类，罕见协议可能误标（见文档已知限制）；
  //    以 / 开头时只有一段的命令（/review）与根目录文件在 CSS 里无法区分，退而要求含 . 或“:数字”行号。
  // 空白前缀含空格、Tab、换行与不换行空格（宿主解析时会 trim 掉，CSS 不会）。
  const nonFileHref = ["http:", "https:", "mailto:", "tel:", "sms:", "geo:", "data:", "javascript:", " ", "\\9 ", "\\a ", "\\a0 ", "#"]
    .map((prefix) => `[href^="${prefix}" i]`)
    .join(", ");
  // 含 ? 的目标多为查询链接，文件路径基本不含 ?（代价：/tmp/a.ts?raw=1 这类写法不加标签）；
  // /prompts:<名称> 是 Codex 自定义提示词命令的命名空间，含冒号但不是文件。
  // / 开头且不含点时，只认“冒号后紧跟数字”的行号写法（/repo/Dockerfile:5），排除 /caveman:caveman 这类命名空间命令。
  const lineSuffix = Array.from({ length: 10 }, (_, digit) => `[href*=":${digit}"]`).join(", ");
  const notWebLink = `[href]:not([href=""], ${nonFileHref}, [href*="://"], [href*="?"], [href^="/prompts:" i])`;
  const fileLink = `[data-testid="assistant-message"] a:is([href^="file:" i], ${notWebLink}:is(:not([href^="/"]), [href*="."], ${lineSuffix}))`;
  // 不是网页链接的链接：文件链接加宿主认出的命令链接（/prompts:、/caveman:caveman 等），配色上一起弱一档
  const appLink = `${MD} a:not([href*="://"], [href^="mailto:" i], [href^="tel:" i])`;
  const fileIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z'/%3E%3Cpath d='M14 2v6h6'/%3E%3C/svg%3E")`;

  const workRows = `:is([data-testid="tool-call-group"], [data-testid="tool-call-badge"], [data-testid="turn-summary"])`;
  // 只对组行和轮次摘要收起图标槽、补 ›。单条工具行保留原生图标槽：失败时那里是红色警告图标，
  // 宿主没有稳定的失败标记可供 CSS 区分，收起会让失败调用在收起状态下看不出来。
  const summaryRows = `:is([data-testid="tool-call-group"], [data-testid="turn-summary"])`;

  // 简约 Markdown 的表格：去掉原生表头底色、隔行底色、竖线与外框，只留行之间的横向细线
  const hairlineTables = `
${MD} ${mdTag("table")} {
  border-color: transparent !important;
  background-color: transparent !important;
}

${MD} ${mdTag("table")} :is(${["thead", "tbody", "tr"].map(mdTag).join(", ")}) {
  background-color: transparent !important;
  border-color: transparent !important;
}

${MD} ${tableCell} {
  background-color: transparent !important;
  border: 0 solid transparent !important;
  border-bottom: 1px solid var(--polish-border-subtle) !important;
}

${MD} :is(${["tbody", "table"].map(mdTag).join(", ")}) > ${mdTag("tr")}:last-child > ${tableCell} {
  border-bottom-color: transparent !important;
}
`;

  return `
/* Polish 桌面样式层。仅使用装饰属性与 data-testid/data-* 选择器。 */

html[${SCHEME_ATTR}="dark"] {
  --polish-accent: ${accent.dark};
  --polish-border-subtle: rgb(255 255 255 / 8%);
  --polish-border-focus: rgb(255 255 255 / 16%);
  --polish-row-hover: rgb(255 255 255 / 4.5%);
  --polish-fg-bright: var(--colors-foreground, #f3f4f6);
  --polish-code-border: rgb(255 255 255 / 7%);
  --polish-inline-code-bg: color-mix(in srgb, var(--colors-foreground, #ffffff) 7%, transparent);
  --polish-work-text: color-mix(in srgb, var(--colors-foreground, #f3f4f6) 55%, transparent);
  --polish-file-link-border: color-mix(in srgb, var(--colors-foreground, #ffffff) 18%, transparent);
  --polish-code-block-bg: color-mix(in srgb, var(--colors-surface2, #1f1f24) 84%, var(--colors-surface0, #09090b));
  --polish-composer-border: ${composerBorderDark};
  --polish-composer-shadow: ${composerShadowDark};
  --polish-bubble-border: ${bubbleBorderDark};
  --polish-divider: ${dividerDark};
  --polish-internal-divider: ${internalDividerDark};
  --polish-scrollbar: rgb(255 255 255 / 11%);
  --polish-scrollbar-hover: rgb(255 255 255 / 22%);
}

html[${SCHEME_ATTR}="light"] {
  --polish-accent: ${accent.light};
  --polish-border-subtle: rgb(0 0 0 / 8%);
  --polish-border-focus: rgb(0 0 0 / 16%);
  --polish-row-hover: rgb(0 0 0 / 3.5%);
  --polish-fg-bright: var(--colors-foreground, #14151a);
  --polish-code-border: rgb(0 0 0 / 7%);
  --polish-inline-code-bg: color-mix(in srgb, var(--colors-foreground, #14151a) 6%, transparent);
  --polish-work-text: color-mix(in srgb, var(--colors-foreground, #14151a) 60%, transparent);
  --polish-file-link-border: color-mix(in srgb, var(--colors-foreground, #14151a) 18%, transparent);
  --polish-code-block-bg: color-mix(in srgb, var(--colors-surface2, #ebedf0) 80%, var(--colors-surface0, #ffffff));
  --polish-composer-border: ${composerBorderLight};
  --polish-composer-shadow: ${composerShadowLight};
  --polish-bubble-border: ${bubbleBorderLight};
  --polish-divider: ${dividerLight};
  --polish-internal-divider: ${internalDividerLight};
  --polish-scrollbar: rgb(0 0 0 / 13%);
  --polish-scrollbar-hover: rgb(0 0 0 / 26%);
}

/* 1. 输入框（避开全屏模式） */
[data-testid="message-input-root"] > div:not([data-testid="composer-fullscreen"]) > div:first-child > div:first-child {
  border-radius: ${t.composerRadius}px !important;
  border-color: var(--polish-composer-border) !important;
  box-shadow: var(--polish-composer-shadow) !important;
  padding: ${t.composerPadding} !important;
  transition: border-color 180ms ease, box-shadow 180ms ease !important;
}

[data-testid="message-input-root"] > div:not([data-testid="composer-fullscreen"]) > div:first-child > div:first-child:focus-within {
  border-color: var(--polish-border-focus) !important;
}

/* 2. 用户消息气泡：去掉右上 2px 尖角，按排版风格设圆角与内边距 */
[data-testid="user-message"] > div > div:not([data-testid="user-message-trailing-row"]):has([data-message-text]),
[data-testid="user-message"] > div > div:not([data-testid="user-message-trailing-row"]):has(img) {
  border-radius: ${t.bubbleRadius}px !important;
  border-top-right-radius: ${t.bubbleRadius}px !important;
  padding: ${t.bubblePaddingVertical}px ${t.bubblePaddingHorizontal}px !important;
  border: 1px solid var(--polish-bubble-border) !important;
}

/* 3. 回复正文排版：都用无衬线（Paseo 界面字体），改行高；标题只比正文（15px）略大，原生是 1.6 / 1.4 / 1.2 倍 */
[data-testid="assistant-message"] :is(p, li, blockquote) {
  line-height: ${t.bodyLineHeight} !important;
}

${HEADING_SIZES.map((size, index) => `${MD} ${mdTag(`h${index + 1}`)} {
  font-size: ${size}px !important;
  line-height: 1.4 !important;
}`).join("\n\n")}
${t.notesMarkdown ? notesMarkdown(t) : hairlineTables}
/* 4. 代码块与行内代码 */
[data-testid="assistant-message"] [data-paseo-markdown-tag="pre"] {
  border-radius: ${t.controlRadius + 2}px !important;
  border: 1px solid var(--polish-code-border) !important;
  background-color: var(--polish-code-block-bg) !important;
  line-height: 1.55 !important;
}

[data-testid="assistant-message"] :is(code, [data-paseo-markdown-tag="code"]):not([data-paseo-markdown-tag="pre"] *):not(pre *) {
  border-radius: ${t.inlineRadius}px !important;
  border: 0 !important;
  background-color: var(--polish-inline-code-bg) !important;
  padding: 0.1em 0.35em !important;
  -webkit-box-decoration-break: clone !important;
  box-decoration-break: clone !important;
}

/* 4a. 代码块可以单独覆盖默认换行规则，按钮和原生复制控件留在滚动区之外。 */
${REPLY_CODE_BLOCK} {
  --polish-code-white-space: ${wrapLines ? "pre-wrap" : "pre"};
  --polish-code-word-wrap: ${wrapLines ? "anywhere" : "normal"};
}
${isPaseoDesktop() ? "" : `@media ${COMPACT_QUERY} {
  ${REPLY_CODE_BLOCK} {
    --polish-code-white-space: pre-wrap;
    --polish-code-word-wrap: anywhere;
  }
}`}
${REPLY_CODE_BLOCK}[${REPLY_WRAP_OVERRIDE}="on"] {
  --polish-code-white-space: pre-wrap;
  --polish-code-word-wrap: anywhere;
}
${REPLY_CODE_BLOCK}[${REPLY_WRAP_OVERRIDE}="off"] {
  --polish-code-white-space: pre;
  --polish-code-word-wrap: normal;
}
${REPLY_CODE_BLOCK} > ${REPLY_CODE_TEXT} {
  white-space: var(--polish-code-white-space) !important;
  overflow-wrap: var(--polish-code-word-wrap) !important;
  overflow-x: auto !important;
}
${REPLY_CODE_BLOCK} > [${REPLY_WRAP_BUTTON}] {
  position: absolute;
  inset-block-start: 4px;
  inset-inline-end: 34px;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 0;
  background: var(--polish-code-block-bg);
  color: var(--colors-foreground);
  opacity: .72;
  cursor: pointer;
}
${REPLY_CODE_BLOCK} > [${REPLY_WRAP_BUTTON}]::before {
  content: "";
  width: 16px;
  height: 16px;
  background-color: currentColor;
  -webkit-mask: ${WRAP_ICON} center / contain no-repeat;
  mask: ${WRAP_ICON} center / contain no-repeat;
}
${REPLY_CODE_BLOCK} > [${REPLY_WRAP_BUTTON}]:is(:hover, :focus-visible, [aria-pressed="true"]) {
  border-color: var(--polish-code-border);
  opacity: 1;
}
@media ${COMPACT_QUERY} {
  ${REPLY_CODE_BLOCK} > [${REPLY_WRAP_BUTTON}] {
    inset-inline-end: 44px;
    height: 32px;
    width: 32px;
  }
}
/* 4b. 链接用回复强调色。文件链接和命令链接（/prompts: 这类）一屏常有很多个，文字比网页链接弱一档（强调色混入正文色），
   悬停时恢复完整强调色；带 :// 或 mailto:、tel: 的网页链接保持完整强调色。
   颜色同时写到子元素上，盖过宿主写在内层文字上的链接色。 */
${MD} a, ${MD} a * {
  color: var(--polish-accent) !important;
}

${appLink}, ${appLink} * {
  color: color-mix(in oklab, var(--polish-accent) 55%, var(--colors-foreground)) !important;
}

${appLink}:hover, ${appLink}:hover * {
  color: var(--polish-accent) !important;
}

/* 文件链接小标签：透明底 + 细边框，padding 用 em 以随字号缩放，与行内代码同理，不进 tokens。 */
${fileLink} {
  border-radius: ${t.inlineRadius}px !important;
  border: 1px solid var(--polish-file-link-border) !important;
  padding: 0.1em 0.4em 0.1em 0.3em !important;
  -webkit-box-decoration-break: clone !important;
  box-decoration-break: clone !important;
}

${fileLink}::before {
  content: "";
  display: inline-block;
  width: 1em;
  height: 1em;
  margin-right: 0.3em;
  vertical-align: -0.15em;
  background-color: currentColor;
  opacity: 0.6;
  -webkit-mask: ${fileIcon} center / contain no-repeat;
  mask: ${fileIcon} center / contain no-repeat;
}

/* 标签自带边框，内部 code 去掉自己的底色、边框与内边距，避免叠层 */
${fileLink} :is(code, [data-paseo-markdown-tag="code"]):not([data-paseo-markdown-tag="pre"] *):not(pre *) {
  background-color: transparent !important;
  border: 0 !important;
  padding: 0 !important;
}

/* 5. 原生工具组行、单条工具行、折叠轮次摘要行：Claude 式灰字行 */
${workRows} > div:first-child {
  border-radius: ${t.controlRadius}px !important;
  transition: background-color 150ms ease, border-color 150ms ease !important;
}

${workRows} > div:first-child:hover {
  background-color: var(--polish-row-hover) !important;
}

/* 收起左侧 22px 图标槽（仅作用于含 SVG 的精确图标槽，失配时退回原生） */
${summaryRows} > div:first-child > [role="button"] > div:first-child:has(svg) {
  max-width: 0 !important;
  margin-right: 0 !important;
  opacity: 0 !important;
  overflow: hidden !important;
}

/* 末尾补 ›，展开时旋 90°；挂在 labelRow 末尾以便紧贴文案且不影响 shimmer */
${summaryRows} > div:first-child > [role="button"] > div:last-child::after {
  content: "›";
  margin-left: 6px;
  opacity: 0.5;
  font-size: 1.05em;
  line-height: 1;
  transition: opacity 150ms ease, transform 150ms ease;
}

${summaryRows} > div:first-child > [role="button"]:hover > div:last-child::after {
  opacity: 0.9;
}

${summaryRows} > div:first-child > [role="button"][aria-expanded="true"] > div:last-child::after {
  transform: rotate(90deg);
  opacity: 0.85;
}

/* 文字用正文色降透明度，与正文同色调（不加 !important，保留运行中 shimmer 的内联透明填充与动画） */
${workRows} > div:first-child :is(div, span) {
  color: var(--polish-work-text);
}

/* hover 时文字变亮（同样不加 !important） */
${workRows} > div:first-child:hover :is(div, span) {
  color: var(--polish-fg-bright);
  transition: color 150ms ease;
}

/* 展开的详情框边框与圆角 */
${workRows} > div:nth-child(2) {
  border-color: var(--polish-border-subtle) !important;
  border-bottom-left-radius: ${t.controlRadius}px !important;
  border-bottom-right-radius: ${t.controlRadius}px !important;
}

/* 6. 侧边栏分隔线与行过渡 */
div:has(> [data-testid="left-sidebar-resize-handle"]) {
  border-right-color: var(--polish-divider) !important;
}

[data-testid="workspace-explorer-sidebar"] {
  border-left-color: var(--polish-divider) !important;
}

[data-testid="sidebar-nav-separator"],
[data-testid="sidebar-footer-separator"] {
  border-bottom-color: var(--polish-internal-divider) !important;
}

[data-testid^="sidebar-workspace-row-"] {
  border-radius: ${t.controlRadius}px !important;
  transition: background-color 140ms ease !important;
}

/* 7. 全局细滚动条 */
* {
  scrollbar-width: thin;
  scrollbar-color: var(--polish-scrollbar) transparent;
}

*::-webkit-scrollbar {
  width: 6px;
  height: 6px;
  background: transparent;
}

*::-webkit-scrollbar-track,
*::-webkit-scrollbar-corner {
  background: transparent;
}

*::-webkit-scrollbar-thumb {
  border: 1.5px solid transparent;
  border-radius: 999px;
  background: var(--polish-scrollbar);
  background-clip: content-box;
}

*::-webkit-scrollbar-thumb:hover {
  background: var(--polish-scrollbar-hover);
  background-clip: content-box;
}
`;
}

export interface CssLayerController {
  sync(prefs: Pick<Preferences, "style" | "customStyle" | "cssLayer" | "wrapLines" | "replyAccent" | "customAccent">): void;
  dispose(): void;
}

export function createCssLayer(i18n: PluginI18n): CssLayerController {
  const g = getWebGlobals();
  const doc = g.document;
  if (!doc) {
    return { sync() {}, dispose() {} };
  }

  let active = false;
  // 每个 host 上的 Polish 各是一个实例，共处同一页面：样式元素各管各的，配色属性共用。
  let style: MinimalElement | null = null;
  let observer: MinimalObserver | null = null;
  let mediaQuery: MinimalMediaQueryList | null = null;
  let rafId: number | null = null;
  let replyWrap: ReturnType<typeof watchReplyCodeWrap> = null;

  // 按页面上的实际值比较：别的实例卸载时会删掉这个属性，这里要能补回来。
  const updateScheme = () => {
    const scheme = detectScheme(g);
    if (doc.documentElement.getAttribute(SCHEME_ATTR) === scheme) return;
    doc.documentElement.setAttribute(SCHEME_ATTR, scheme);
  };

  const scheduleSchemeUpdate = () => {
    if (rafId !== null) return;
    if (g.requestAnimationFrame) {
      rafId = g.requestAnimationFrame(() => {
        rafId = null;
        if (active) updateScheme();
      });
    } else {
      updateScheme();
    }
  };

  const startWatchingScheme = () => {
    if (observer) return;
    updateScheme();
    scheduleSchemeUpdate();

    if (g.MutationObserver) {
      observer = new g.MutationObserver(scheduleSchemeUpdate);
      observer.observe(doc.head, { childList: true, subtree: true, characterData: true });
      observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["style", "class", SCHEME_ATTR] });
      if (doc.body) {
        observer.observe(doc.body, { attributes: true, attributeFilter: ["style", "class"] });
      }
    }

    if (g.matchMedia) {
      mediaQuery = g.matchMedia("(prefers-color-scheme: dark)");
      mediaQuery.addEventListener("change", scheduleSchemeUpdate);
    }
  };

  const stopWatchingScheme = () => {
    if (rafId !== null && g.cancelAnimationFrame) {
      g.cancelAnimationFrame(rafId);
      rafId = null;
    }
    observer?.disconnect();
    observer = null;
    mediaQuery?.removeEventListener("change", scheduleSchemeUpdate);
    mediaQuery = null;
    doc.documentElement.removeAttribute(SCHEME_ATTR);
  };

  const removeStyle = () => {
    replyWrap?.dispose();
    replyWrap = null;
    style?.remove();
    style = null;
  };

  return {
    sync(prefs) {
      if (!prefs.cssLayer) {
        active = false;
        removeStyle();
        stopWatchingScheme();
        return;
      }

      active = true;
      startWatchingScheme();

      if (!style) {
        style = doc.createElement("style");
        style.id = STYLE_ID;
        doc.head.appendChild(style);
      }
      style.textContent = buildCss(styleTokens(currentStyleOptions(prefs)), prefs.wrapLines, {
        dark: replyAccentColor(prefs, "dark") ?? THEME_ACCENT,
        light: replyAccentColor(prefs, "light") ?? THEME_ACCENT,
      });
      if (replyWrap) replyWrap.setDefault(prefs.wrapLines);
      else replyWrap = watchReplyCodeWrap(i18n, prefs.wrapLines);
    },
    dispose() {
      active = false;
      removeStyle();
      stopWatchingScheme();
    },
  };
}
