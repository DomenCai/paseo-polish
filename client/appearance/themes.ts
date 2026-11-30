import type { PluginThemeContribution } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

/**
 * 四套配色主题：T3（偏编码工作台）与 Claude（偏暖调阅读），各有暗色与亮色版本。
 * 14 个色槽全部显式指定，不依赖 Paseo 自动派生；表面层级、侧栏状态与三级文字对比度
 * 均按 Paseo `theme-contrast.test.ts` 下限校验通过。
 */
export const POLISH_THEMES: readonly PluginThemeContribution[] = [
  {
    id: "t3-dark",
    name: "T3 Dark",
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
    id: "t3-light",
    name: "T3 Light",
    appearance: "light",
    colors: {
      // 取自 T3 Code：微灰画布托纯白输入框/卡片，冷静利落
      background: "#f7f7f8",
      foreground: "#14151a",
      raised: "#ffffff",
      control: "#ebedf0",
      border: "#e1e3e8",
      accent: "#2c5be8",
      mutedForeground: "#585c68",
      ring: "#3b6cf0",
      sidebar: "#f0f1f4",
      sidebarHover: "#e3e5eb",
      sidebarSelected: "#d5d9e2",
      surface3: "#dee1e8",
      surface4: "#cad0da",
      foregroundExtraMuted: "#6c717f",
    },
  },
  {
    id: "claude-dark",
    name: "Claude Dark",
    appearance: "dark",
    colors: {
      // 相比 Paseo 内置 claude（#1f1f1e 底 / 冷纯白字 / 发灰气泡）：
      // 画布更深沉通透，文字改为暖象牙白，侧栏与五级表面阶梯更清晰，三级文字对比度显著更高
      background: "#181715",
      foreground: "#f2ede4",
      raised: "#23211e",
      control: "#2e2b26",
      border: "#322e29",
      accent: "#e37e5b",
      mutedForeground: "#b8b0a3",
      ring: "#cc6c4c",
      sidebar: "#131210",
      sidebarHover: "#201e1b",
      sidebarSelected: "#2d2924",
      surface3: "#35312c",
      surface4: "#48423b",
      foregroundExtraMuted: "#948c80",
    },
  },
  {
    id: "claude-light",
    name: "Claude Light",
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
];

export function registerThemes(client: PluginClientContext): () => void {
  const cleanups = POLISH_THEMES.map((theme) => client.addTheme(theme));
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
