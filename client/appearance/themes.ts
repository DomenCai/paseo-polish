import type { PluginText, PluginThemeContribution } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "../i18n";

/**
 * 四套配色主题，界面名 深墨、暖纸、炭灰、素白，分别取材自 T3 Code 暗色、Claude 亮色、Blue Topaz 暗色和亮色。
 * Claude 暗色由 Paseo 内置的 `claude` 主题承担，T3 不做亮色（见 docs/design.md「配色」）。
 * 14 个色槽全部显式指定，不依赖 Paseo 自动派生；表面层级、侧栏状态与三级文字对比度
 * 均按 Paseo `theme-contrast.test.ts` 下限校验通过。
 */
export const POLISH_THEMES: readonly PluginThemeContribution<PluginText>[] = [
  {
    id: "t3-dark",
    name: messages.message("theme.ink"),
    appearance: "dark",
    colors: {
      // 取自 T3 Code：近纯黑画布 + 微抬升卡片，冷中性层级分明，不发灰
      background: "#09090b",
      foreground: "#f3f4f6",
      raised: "#141418",
      control: "#1f1f25",
      border: "#25252d",
      accent: "#7b9cff",
      mutedForeground: "#a3a7b4",
      ring: "#6384ed",
      sidebar: "#050506",
      sidebarHover: "#16161b",
      sidebarSelected: "#23232b",
      surface3: "#282831",
      surface4: "#3a3a46",
      foregroundExtraMuted: "#828696",
    },
  },
  {
    id: "claude-light",
    name: messages.message("theme.warmPaper"),
    appearance: "light",
    colors: {
      // Claude 暖米白纸感画布 + 象牙白输入框 + 暖燕麦气泡 + 陶土橙强调
      background: "#f6f3ec",
      foreground: "#221f1b",
      raised: "#fdfcf9",
      control: "#ebe6db",
      border: "#e1dacd",
      accent: "#b04826",
      mutedForeground: "#615a50",
      ring: "#c45c3a",
      sidebar: "#eee9df",
      sidebarHover: "#e1dbce",
      sidebarSelected: "#d4ccbe",
      surface3: "#ddd6c7",
      surface4: "#cabfa9",
      foregroundExtraMuted: "#726a5f",
    },
  },
  {
    id: "blue-topaz-dark",
    name: messages.message("theme.charcoal"),
    appearance: "dark",
    colors: {
      // 取自 Obsidian 主题 Blue Topaz（MIT，Copyright (c) 2020 whyt-byte）：中性炭灰画布 + 更深的侧栏 + 青蓝强调。
      // 原主题灰阶跨度小，surface3 / surface4 与侧栏状态按对比度下限拉开
      background: "#202020",
      foreground: "#c6c6c6",
      raised: "#282828",
      control: "#2f2f2f",
      border: "#343434",
      accent: "#2d82cd",
      mutedForeground: "#8a8a8a",
      ring: "#3b8fd9",
      sidebar: "#151515",
      sidebarHover: "#1f1f1f",
      sidebarSelected: "#2b2b2b",
      surface3: "#363636",
      surface4: "#484848",
      foregroundExtraMuted: "#7c7c7c",
    },
  },
  {
    id: "blue-topaz-light",
    name: messages.message("theme.plainWhite"),
    appearance: "light",
    colors: {
      // 取自 Blue Topaz 亮色：白底、近白侧栏、浅灰细边、亮青蓝强调。
      // 原次要文字 #7f7f7f 在白底上只有约 4:1，加深到 #666；强调色略压暗，保证按钮上的白字可读
      background: "#ffffff",
      foreground: "#0e0e0e",
      raised: "#fafafa",
      control: "#f0f0f0",
      border: "#dddddd",
      accent: "#2a86d6",
      mutedForeground: "#666666",
      ring: "#2f93e4",
      sidebar: "#f7f7f7",
      sidebarHover: "#ebebeb",
      sidebarSelected: "#dcdcdc",
      surface3: "#e4e4e4",
      surface4: "#cfcfcf",
      foregroundExtraMuted: "#767676",
    },
  },
];

export function registerThemes(client: PluginClientContext): () => void {
  const cleanups = POLISH_THEMES.map((theme) => client.addTheme(theme));
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
