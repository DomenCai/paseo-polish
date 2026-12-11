import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// 侧边栏的两份设置：分类与规则存在主机上、所有设备共用；分组方式、过滤和折叠状态按设备保存。
// 最近窗口、条数、显示字段和圆点属于 host 偏好，见 shared/preferences.ts 的 `sidebar`。

export const categoryColors = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
export type CategoryColor = (typeof categoryColors)[number];

export const categorySchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(40),
  emoji: z.string().max(16).default(""),
  color: z.enum(categoryColors).catch("gray").default("gray"),
});
export type Category = z.infer<typeof categorySchema>;

export const ruleKinds = ["remote", "path", "host"] as const;
export type RuleKind = (typeof ruleKinds)[number];

export const ruleSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(ruleKinds),
  pattern: z.string().trim().min(1).max(300),
  categoryId: z.string().min(1),
});
export type Rule = z.infer<typeof ruleSchema>;

export const library = defineSettings({
  id: "library",
  scope: "host",
  version: 1,
  schema: z.object({
    categories: z.array(categorySchema).max(50).default([]),
    // 有序：从上到下第一条匹配的规则决定项目的分类。
    rules: z.array(ruleSchema).max(200).default([]),
    // projectKey → categoryId，优先于所有规则。
    manual: z.record(z.string(), z.string()).default({}),
  }),
});
export type Library = z.infer<typeof library.schema>;

export const presets = ["host-project", "category-project", "project", "host", "flat"] as const;
export type Preset = (typeof presets)[number];

/** 侧边栏的三块，从上到下。 */
export const blocks = ["pinned", "recent", "all"] as const;
export type Block = (typeof blocks)[number];

/** 过滤存「隐藏了哪些」：新出现的分类、机器、项目默认可见，空数组表示全部显示。 */
export const hiddenSchema = z.object({
  categories: z.array(z.string()).default([]),
  hosts: z.array(z.string()).default([]),
  projects: z.array(z.string()).default([]),
});
export type Hidden = z.infer<typeof hiddenSchema>;

export const view = defineSettings({
  id: "view",
  scope: "device",
  version: 1,
  schema: z.object({
    preset: z.enum(presets).catch("host-project").default("host-project"),
    showAllProjects: z.boolean().default(false),
    hidden: hiddenSchema.prefault({}),
    // 树形里折叠的分组 ID。
    collapsed: z.array(z.string()).max(2000).default([]),
    // 折叠的块。
    collapsedBlocks: z.array(z.enum(blocks)).catch([]).default([]),
  }),
});
export type ViewSettings = z.infer<typeof view.schema>;
