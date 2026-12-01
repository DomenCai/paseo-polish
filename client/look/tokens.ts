import type { Preferences, StyleOptions } from "../../shared/preferences";

/**
 * 排版风格的形态 token：桌面 CSS 层和插件自绘行共用同一份，保证两条路径长得一样。
 * 颜色不在这里——一律取 PluginTheme（插件行）或宿主 CSS 变量（CSS 层），以跟随亮/暗主题。
 * 回复正文都用无衬线（跟随 Paseo 界面字体）。
 */
export interface StyleTokens {
  /** 回复正文行高倍数。 */
  bodyLineHeight: number;
  /** 输入框圆角（px）。 */
  composerRadius: number;
  /** 输入框内边距（CSS padding）。 */
  composerPadding: string;
  /** 用户消息气泡圆角（px）。 */
  bubbleRadius: number;
  /** 用户消息气泡上下、左右内边距（px）。 */
  bubblePaddingVertical: number;
  bubblePaddingHorizontal: number;
  /** 控件圆角（px），工作行 hover 底色、展开详情框等使用。 */
  controlRadius: number;
  /** 行内代码与文件链接标签的圆角（px）。 */
  inlineRadius: number;
  /** 工作行（工具组、思考、单条工具）的行高（px）。 */
  workRowHeight: number;
  /** 展开后组内成员行（单条工具、组内思考）的行高（px）。对照 Claude app 展开列表，比组头略松。 */
  memberRowHeight: number;
  /** 区域是否用细线分隔；否则靠明暗与留白。 */
  dividers: boolean;
  /** 回复用笔记式 Markdown（取自 Blue Topaz）。 */
  notesMarkdown: boolean;
}

/**
 * 宽屏内联展开的具体内容（单条调用详情、思考等）的最大高度（px），超出在框内滚动。
 * 约 480px 是半屏多，足够看清一段内容又不会把聊天顶出视口。
 */
export const DETAIL_MAX_HEIGHT = 480;

/**
 * 三套预设，取材自 T3 Code（紧凑）、Claude app（舒展）、Obsidian 主题 Blue Topaz（笔记）。
 * 初始值来自 docs/design.md「排版风格」一节。
 */
export const STYLE_PRESETS: Record<Exclude<Preferences["style"], "custom">, StyleOptions> = {
  compact: { lineHeight: "tight", radius: "medium", density: "compact", dividers: true, markdown: "plain" },
  comfortable: { lineHeight: "relaxed", radius: "large", density: "relaxed", dividers: false, markdown: "plain" },
  notes: { lineHeight: "standard", radius: "small", density: "compact", dividers: true, markdown: "notes" },
};

const LINE_HEIGHTS: Record<StyleOptions["lineHeight"], number> = { tight: 1.55, standard: 1.6, relaxed: 1.68 };

// 小圆角取 Blue Topaz 原主题的 3 / 5 / 7px 阶梯
const RADII: Record<StyleOptions["radius"], Pick<StyleTokens, "composerRadius" | "bubbleRadius" | "controlRadius" | "inlineRadius">> = {
  small: { composerRadius: 10, bubbleRadius: 7, controlRadius: 5, inlineRadius: 3 },
  medium: { composerRadius: 16, bubbleRadius: 12, controlRadius: 8, inlineRadius: 4 },
  large: { composerRadius: 22, bubbleRadius: 18, controlRadius: 10, inlineRadius: 4 },
};

const DENSITIES: Record<
  StyleOptions["density"],
  Pick<StyleTokens, "composerPadding" | "bubblePaddingVertical" | "bubblePaddingHorizontal" | "workRowHeight" | "memberRowHeight">
> = {
  compact: { composerPadding: "12px 14px 10px", bubblePaddingVertical: 10, bubblePaddingHorizontal: 14, workRowHeight: 28, memberRowHeight: 30 },
  relaxed: { composerPadding: "14px 16px 12px", bubblePaddingVertical: 12, bubblePaddingHorizontal: 16, workRowHeight: 32, memberRowHeight: 34 },
};

/** 当前生效的五项：预设取固定组合，自定义取用户存的值（选自定义时设置页已同时写入）。 */
export function currentStyleOptions(prefs: Pick<Preferences, "style" | "customStyle">): StyleOptions {
  return prefs.style === "custom" ? (prefs.customStyle ?? STYLE_PRESETS.compact) : STYLE_PRESETS[prefs.style];
}

export function styleTokens(options: StyleOptions): StyleTokens {
  return {
    bodyLineHeight: LINE_HEIGHTS[options.lineHeight],
    ...RADII[options.radius],
    ...DENSITIES[options.density],
    dividers: options.dividers,
    notesMarkdown: options.markdown === "notes",
  };
}
