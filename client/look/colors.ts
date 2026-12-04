import type { PluginTheme } from "@getpaseo/plugin";
import type { Preferences } from "../../shared/preferences";

/** 解析 `#rgb` / `#rrggbb` / `rgb()` / `rgba()`，返回 0–1 的通道值与透明度；无法解析返回 null。 */
export function parseRgbChannels(color: string): [number, number, number, number] | null {
  const trimmed = color.trim();
  if (!trimmed || trimmed === "transparent") return null;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const raw = hex[1];
    const full = raw.length === 3 ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : raw;
    return [
      Number.parseInt(full.slice(0, 2), 16) / 255,
      Number.parseInt(full.slice(2, 4), 16) / 255,
      Number.parseInt(full.slice(4, 6), 16) / 255,
      1,
    ];
  }

  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(
    trimmed,
  );
  if (!rgb) return null;
  return [
    Number(rgb[1]) / 255,
    Number(rgb[2]) / 255,
    Number(rgb[3]) / 255,
    rgb[4] === undefined ? 1 : Number(rgb[4]),
  ];
}

/** 按相对亮度判断颜色是否属于暗色；透明或无法解析时返回 null。 */
export function isDarkColor(color: string): boolean | null {
  const rgba = parseRgbChannels(color);
  if (!rgba || rgba[3] < 0.05) return null;
  const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * toLinear(rgba[0]) + 0.7152 * toLinear(rgba[1]) + 0.0722 * toLinear(rgba[2]);
  return luminance < 0.35;
}

function withAlpha(color: string, alpha: number): string {
  const rgba = parseRgbChannels(color);
  if (!rgba) return color;
  const [r, g, b] = rgba.map((c) => Math.round(c * 255));
  return `rgba(${r}, ${g}, ${b}, ${alpha * rgba[3]})`;
}

/**
 * 工作行的配色（docs/design.md「工作行的字号与颜色」）：正文色降透明度，和正文同色调、更暗；
 * hover / 展开时用正文色。不用主题的次要文字色，它在部分配色里偏冷，和正文摆在一起不协调。
 * 细线与 CSS 层的 `--polish-border-subtle` 同值。
 */
export interface WorkRowColors {
  text: string;
  textActive: string;
  hairline: string;
  hoverFill: string;
}

export function workRowColors(theme: PluginTheme): WorkRowColors {
  const dark = isDarkColor(theme.colors.surface0) ?? true;
  return {
    text: withAlpha(theme.colors.foreground, dark ? 0.55 : 0.6),
    textActive: theme.colors.foreground,
    hairline: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)",
    hoverFill: dark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.035)",
  };
}

/**
 * 回复强调色的预设，暗色值在 #09090b / #202020 / #282c34 上、亮色值在白底与暖纸底上对比度都不低于 4.5:1。
 */
export const REPLY_ACCENT_PRESETS = {
  blue: { dark: "#7aa2f7", light: "#2a62c9" },
  cyan: { dark: "#4fc1d1", light: "#0b7285" },
  green: { dark: "#6fcf97", light: "#1f7a4a" },
  purple: { dark: "#b39df5", light: "#6a48cf" },
  orange: { dark: "#ec9a76", light: "#b04826" },
  pink: { dark: "#ef8fb6", light: "#b4306b" },
} as const satisfies Record<Exclude<Preferences["replyAccent"], "theme" | "custom">, Record<"dark" | "light", string>>;

/** 回复强调色在某个明暗下的取值；null 表示跟随外观。紧凑、舒展始终跟随外观。 */
export function replyAccentColor(
  prefs: Pick<Preferences, "style" | "replyAccent" | "customAccent">,
  scheme: "dark" | "light",
): string | null {
  if (prefs.style !== "notes" && prefs.style !== "custom") return null;
  if (prefs.replyAccent === "theme") return null;
  if (prefs.replyAccent === "custom") return prefs.customAccent;
  return REPLY_ACCENT_PRESETS[prefs.replyAccent][scheme];
}

function mix(color: string, target: number, amount: number): string {
  const rgba = parseRgbChannels(color);
  if (!rgba) return color;
  const [r, g, b] = rgba.slice(0, 3).map((c) => Math.round((c + (target - c) * amount) * 255));
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * 插件侧边栏的配色。底色叠加用半透明黑 / 白，任何主题上都是同一个明暗台阶；
 * 文字层级同工作行，用正文色降透明度而不是主题的次要文字色。
 * 暗色的台阶比亮色略大：暗底上 4% 的白几乎看不出。
 */
export interface SidebarColors {
  dark: boolean;
  /** 行 hover、按钮 hover 的圆角底色。 */
  hoverFill: string;
  /** 当前打开的工作区所在行。 */
  selectedFill: string;
  /** 标题。 */
  title: string;
  /** 元信息、块标题、时间。 */
  meta: string;
  /** 分隔点、计数、折叠箭头等最弱一级。 */
  faint: string;
  menuSurface: string;
  menuBorder: string;
  menuShadow: string;
  /** 菜单行 hover、打开二级时的底色。 */
  menuHover: string;
  menuDivider: string;
}

export function sidebarColors(theme: PluginTheme): SidebarColors {
  const dark = isDarkColor(theme.colors.surface0) ?? true;
  return {
    dark,
    hoverFill: dark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.04)",
    selectedFill: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.075)",
    title: withAlpha(theme.colors.foreground, dark ? 0.88 : 0.9),
    meta: withAlpha(theme.colors.foreground, dark ? 0.5 : 0.55),
    faint: withAlpha(theme.colors.foreground, dark ? 0.3 : 0.32),
    menuSurface: theme.colors.surface1,
    menuBorder: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.1)",
    menuShadow: dark ? "rgba(0, 0, 0, 0.6)" : "rgba(0, 0, 0, 0.18)",
    menuHover: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.05)",
    menuDivider: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)",
  };
}

/** 首字母色块：同色系的浅底与文字。暗色把文字提亮、底更透，亮色把文字压深。 */
export function tileColors(color: string, dark: boolean): { fill: string; text: string } {
  return dark
    ? { fill: withAlpha(color, 0.2), text: mix(color, 1, 0.3) }
    : { fill: withAlpha(color, 0.14), text: mix(color, 0, 0.2) };
}
