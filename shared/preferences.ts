import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// 插件全部偏好的唯一来源。V1、V2 共用；改字段需两边同步，并同步 docs/design.md「设置项」。
export const preferencesSchema = z.object({
  /** 界面骨架：决定 CSS 层和插件自绘行的形态（圆角、密度、正文排版），与配色无关。 */
  skeleton: z.enum(["t3", "claude", "blue-topaz"]).default("t3"),
  /** 桌面/网页 CSS 修饰层的总开关；iOS/Android 上本来就不生效。 */
  cssLayer: z.boolean().default(true),
  /** 工具调用合并方式：native = Paseo 原生分组；plugin = 插件分组引擎（V2，实验性）。 */
  grouping: z.enum(["native", "plugin"]).default("native"),
  /** 思考过程：grouped = 并入工具组；separate = 单独折叠成 “Thought ›” 行。仅 grouping=plugin 生效。 */
  thinking: z.enum(["grouped", "separate"]).default("grouped"),
  /** 轮次折叠：claude = 保留全部回复段落；codex = 一轮完成后只留最后回复。仅 grouping=plugin 生效。 */
  turnFold: z.enum(["claude", "codex"]).default("claude"),
  /** 失败的工具调用单独成行显示。 */
  surfaceFailures: z.boolean().default(false),
});

export type Preferences = z.output<typeof preferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = preferencesSchema.parse({});

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: preferencesSchema,
});

/**
 * 设置只能在组件里用 useSettings 读；transformer、CSS 安装器这类组件外代码
 * 通过这条订阅拿到当前值和后续变更（见 client/preferences-store.ts）。
 */
export const preferencesWatch = defineSubscription({
  name: "preferences.watch",
  input: z.object({}),
  event: preferencesSchema,
});
