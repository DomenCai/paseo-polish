import type { PluginTheme } from "@getpaseo/plugin";
import { categoryColors, type Category, type CategoryColor } from "../../shared/sidebar/settings";
import type { Status } from "../../shared/sidebar/tree";

// 亮暗底色上都看得清的中间色。
export const CATEGORY_HEX: Record<CategoryColor, string> = {
  gray: "#8b8f98",
  red: "#e5484d",
  orange: "#f76b15",
  yellow: "#d6a80b",
  green: "#30a46c",
  teal: "#12a594",
  blue: "#3e83f8",
  purple: "#8e4ec6",
  pink: "#d6409f",
};

// 没有分类的项目按 key 稳定地取一个颜色；灰色留给「灰」分类。
const TILE_PALETTE = categoryColors.filter((color) => color !== "gray").map((color) => CATEGORY_HEX[color]);

function hash(text: string): number {
  let value = 5381;
  for (let index = 0; index < text.length; index += 1) value = ((value << 5) + value + text.charCodeAt(index)) >>> 0;
  return value;
}

export interface Tile {
  letter: string;
  color: string;
}

/** 项目首字母色块：颜色优先取所属分类，没有分类就按项目 key 取色板。 */
export function projectTile(name: string, key: string, category: Category | undefined): Tile {
  return {
    letter: (Array.from(name.trim())[0] ?? "?").toUpperCase(),
    color: category ? CATEGORY_HEX[category.color] : TILE_PALETTE[hash(key) % TILE_PALETTE.length],
  };
}

export function statusColor(status: Status, theme: PluginTheme): string {
  switch (status) {
    case "needs_input":
      return theme.colors.statusWarning;
    case "failed":
      return theme.colors.statusDanger;
    case "attention":
      return theme.colors.accent;
    case "running":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 行尾时间：当天显示 HH:mm，其余显示 MM-dd（本地时间）。 */
export function shortTime(time: number, now: number): string {
  if (!time) return "";
  const date = new Date(time);
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
