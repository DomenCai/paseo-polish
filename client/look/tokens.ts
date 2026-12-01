import type { Preferences } from "../../shared/preferences";

/**
 * 骨架的形态 token：桌面 CSS 层和插件自绘行共用同一份，保证两条路径长得一样。
 * 颜色不在这里——一律取 PluginTheme（插件行）或宿主 CSS 变量（CSS 层），以跟随亮/暗主题。
 * 初始值来自 docs/design.md「骨架」一节。三套骨架的回复正文都用无衬线（跟随 Paseo 界面字体）。
 */
export interface SkeletonTokens {
  /** 回复正文行高倍数。 */
  bodyLineHeight: number;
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
  /** 区域是否用细线分隔（T3、Blue Topaz）还是靠明暗与留白（Claude）。 */
  hairlineDividers: boolean;
  /**
   * 插件分组的工作组展开后的容器：
   * card = 透明底加细边框的卡片、成员行之间分隔线、不带图标（对照 Claude Code）；
   * rail = 无底无框、左侧一条细竖线、成员行带小图标（对照 Codex）。
   */
  expandStyle: "card" | "rail";
}

/**
 * 展开内容的最大显示高度（px）。超过时裁切并显示 Show more，而不是内部滚动：
 * 嵌套竖向滚动在平板等客户端上与聊天外层滚动冲突。约 480px 约半屏多，
 * 足够看清一段内容又不会把聊天顶出视口。
 */
export const CLAMP_MAX_HEIGHT = 480;

export const SKELETON_TOKENS: Record<Preferences["skeleton"], SkeletonTokens> = {
  t3: {
    bodyLineHeight: 1.55,
    composerRadius: 16,
    bubbleRadius: 12,
    bubblePaddingVertical: 10,
    controlRadius: 8,
    inlineRadius: 4,
    workRowHeight: 28,
    memberRowHeight: 30,
    hairlineDividers: true,
    expandStyle: "rail",
  },
  claude: {
    bodyLineHeight: 1.68,
    composerRadius: 22,
    bubbleRadius: 18,
    bubblePaddingVertical: 12,
    controlRadius: 10,
    inlineRadius: 4,
    workRowHeight: 32,
    memberRowHeight: 34,
    hairlineDividers: false,
    expandStyle: "card",
  },
  // Blue Topaz 原主题的圆角阶梯是 3 / 5 / 7 / 15px，这里取小圆角；密度与 T3 相同。
  "blue-topaz": {
    bodyLineHeight: 1.6,
    composerRadius: 10,
    bubbleRadius: 7,
    bubblePaddingVertical: 10,
    controlRadius: 5,
    inlineRadius: 3,
    workRowHeight: 28,
    memberRowHeight: 30,
    hairlineDividers: true,
    expandStyle: "rail",
  },
};
