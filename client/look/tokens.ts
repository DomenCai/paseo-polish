import type { Preferences } from "../../shared/preferences";

/**
 * 骨架的形态 token：V1 的 CSS 层和 V2 的自绘行共用同一份，保证两条路径长得一样。
 * 颜色不在这里——一律取 PluginTheme（插件行）或宿主 CSS 变量（CSS 层），以跟随亮/暗主题。
 * 数值归 V1 调校；V2 只读不改。初始值来自 docs/design.md「骨架」一节。
 */
export interface SkeletonTokens {
  /** 回复正文行高倍数。 */
  bodyLineHeight: number;
  /** 回复正文字体；null = 跟随 Paseo 的界面字体。 */
  bodyFontFamily: string | null;
  /** 输入框圆角（px）。 */
  composerRadius: number;
  /** 用户消息气泡圆角（px）。 */
  bubbleRadius: number;
  /** 用户消息气泡上下内边距（px）。 */
  bubblePaddingVertical: number;
  /** 控件圆角（px），工具组行 hover 底色、展开详情框等使用。 */
  controlRadius: number;
  /** 行内代码与文件链接标签的圆角（px）。 */
  inlineRadius: number;
  /** 工作行（工具组、思考、单条工具）的行高（px）。 */
  workRowHeight: number;
  /** 展开后组内成员行（单条工具、组内思考）的行高（px）。对照 Claude app 展开列表，比组头略松。 */
  memberRowHeight: number;
  /** 区域是否用细线分隔（T3）还是靠明暗与留白（Claude）。 */
  hairlineDividers: boolean;
}

/**
 * 展开内容的最大显示高度（px）。超过时裁切并显示 Show more，而不是内部滚动：
 * 嵌套竖向滚动在平板等客户端上与聊天外层滚动冲突。约 480px 约半屏多，
 * 足够看清一段内容又不会把聊天顶出视口。
 */
export const CLAMP_MAX_HEIGHT = 480;

const SERIF_STACK = '"Iowan Old Style", "Charter", "Georgia", "Songti SC", serif';

export const SKELETON_TOKENS: Record<Preferences["skeleton"], SkeletonTokens> = {
  t3: {
    bodyLineHeight: 1.55,
    bodyFontFamily: null,
    composerRadius: 16,
    bubbleRadius: 12,
    bubblePaddingVertical: 10,
    controlRadius: 8,
    inlineRadius: 4,
    workRowHeight: 28,
    memberRowHeight: 30,
    hairlineDividers: true,
  },
  claude: {
    bodyLineHeight: 1.68,
    bodyFontFamily: SERIF_STACK,
    composerRadius: 22,
    bubbleRadius: 18,
    bubblePaddingVertical: 12,
    controlRadius: 10,
    inlineRadius: 4,
    workRowHeight: 32,
    memberRowHeight: 34,
    hairlineDividers: false,
  },
};
