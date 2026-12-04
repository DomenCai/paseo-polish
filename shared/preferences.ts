import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { recentWindows } from "./sidebar/sections";
import { statuses } from "./sidebar/tree";

// 插件全部偏好的唯一来源。改字段需同步 docs/design.md「设置项」。

/** 排版风格的五个可调项；三套预设就是这五项的固定组合（见 client/look/tokens.ts）。 */
/** 十六进制颜色：#rgb 或 #rrggbb。 */
export const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export const styleOptionsSchema = z.object({
  /** 回复正文行高：紧凑 1.55 / 标准 1.6 / 宽松 1.68。 */
  lineHeight: z.enum(["tight", "standard", "relaxed"]),
  /** 输入框、气泡、控件、行内代码的圆角档位。 */
  radius: z.enum(["small", "medium", "large"]),
  /** 工作行行高、输入框和气泡内边距。 */
  density: z.enum(["compact", "relaxed"]),
  /** 区域之间用细线分隔；关掉后靠留白和明暗区分，输入框阴影更柔、气泡不描边。 */
  dividers: z.boolean(),
  /** 回复的 Markdown：plain = 表格只留横线；notes = 彩色标题、强调色引用块、斑马纹表格、加粗行内代码。 */
  markdown: z.enum(["plain", "notes"]),
});

export type StyleOptions = z.output<typeof styleOptionsSchema>;

/** 侧边栏行上可开关的显示字段。 */
export const sidebarFields = ["project", "host", "branch", "path", "time"] as const;
export type SidebarField = (typeof sidebarFields)[number];

/** 侧边栏三块共用的显示设置；分组方式、过滤和折叠状态按设备保存，见 shared/sidebar/settings.ts。 */
export const sidebarPreferencesSchema = z.object({
  /** 最近块的时间窗口。 */
  recentWindow: z.enum(recentWindows).default("24h"),
  /** 最近块默认显示的条数，超出时底部「显示全部（M）」。 */
  recentLimit: z.number().int().min(1).max(20).default(5),
  /** 行上显示的字段。树形里已由分组体现的机器、项目名另外自动省略。 */
  fields: z
    .object({
      project: z.boolean().default(true),
      host: z.boolean().default(true),
      /** 分支名，含未提交标记 * 和 ↑↓。 */
      branch: z.boolean().default(true),
      path: z.boolean().default(false),
      time: z.boolean().default(true),
    })
    .prefault({}),
  /** 在行和折叠分组上显示状态图标的状态；空闲（done）默认不显示。 */
  statusIcons: z.array(z.enum(statuses)).default(["needs_input", "attention", "failed", "running"]),
});

export type SidebarPreferences = z.output<typeof sidebarPreferencesSchema>;

export const preferencesSchema = z.object({
  /** 排版风格：紧凑 / 舒展 / 笔记三套预设或自定义，与配色无关。 */
  style: z.enum(["compact", "comfortable", "notes", "custom"]).default("compact"),
  /** 自定义排版的值。第一次选「自定义」时用当时预设的值填上，之后在预设之间切换也保留。 */
  customStyle: styleOptionsSchema.optional(),
  /**
   * 回复强调色：链接、笔记风格的标题渐变、引用块竖线和表头。theme = 跟随 设置 → 外观；预设色和 custom 按主机保存，
   * 所有设备看同一台主机时一致。只在笔记、自定义风格下可选，紧凑和舒展始终跟随外观。
   */
  replyAccent: z.enum(["theme", "blue", "cyan", "green", "purple", "orange", "pink", "custom"]).default("theme"),
  /** replyAccent=custom 时的颜色，亮暗外观共用一个值。 */
  customAccent: z.string().regex(HEX_COLOR).default("#7aa2f7"),
  /** 桌面/网页 CSS 修饰层的总开关；iOS/Android 上本来就不生效。 */
  cssLayer: z.boolean().default(true),
  /** 代码块与工具输出是否自动换行；false = 不换行、横向滚动。代码块部分由 CSS 层实现，工具输出部分只在插件分组下生效。 */
  wrapLines: z.boolean().default(false),
  /** 合并工具调用：true = 插件分组引擎（实验性）；false = Paseo 原生分组。 */
  mergeTools: z.boolean().default(false),
  /** 缩短路径：workspace 内的文件显示相对路径，home 下显示 ~；命令里只换 home。仅 mergeTools 生效，复制仍是原文。 */
  shortenPaths: z.boolean().default(true),
  /** 工作组展开后的容器：rail = 左侧细竖线、成员行带图标；card = 细边框卡片、行间分隔线、不带图标。仅 mergeTools 生效。 */
  expandStyle: z.enum(["rail", "card"]).default("rail"),
  /** 思考过程：grouped = 并入工具组；separate = 单独折叠成 “Thought ›” 行。仅 mergeTools 生效。 */
  thinking: z.enum(["grouped", "separate"]).default("grouped"),
  /** 轮次折叠：keep = 保留全部回复段落；final = 一轮完成后只留最后回复。仅 mergeTools 生效。 */
  turnFold: z.enum(["keep", "final"]).default("keep"),
  /** 侧边栏（插件侧边栏视图）的显示设置。 */
  sidebar: sidebarPreferencesSchema.prefault({}),
});

export type Preferences = z.output<typeof preferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = preferencesSchema.parse({});

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 2,
  schema: preferencesSchema,
  // v1 的字段（skeleton、grouping、turnFold 的取值）全部改了名，旧值不迁移，回到默认。
  // 新增带默认值的字段（如 sidebar）不升版本：v2 的旧值缺这些字段时由 schema 补默认，其余字段原样保留。
  migrate: () => ({}),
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
