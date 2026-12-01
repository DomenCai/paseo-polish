import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Preferences } from "../../shared/preferences";
import { isDarkColor, REPLY_ACCENT_PRESETS } from "../look/colors";

type Accent = Preferences["replyAccent"];

interface AccentSwatchesProps {
  theme: PluginTheme;
  value: Accent;
  customAccent: string;
  /** 每个圆的无障碍名称（跟随外观、蓝……自定义）。 */
  labelOf(accent: Accent): string;
  onChange(accent: Accent): void;
}

const SIZE = 22;
const RING = 2;
const GAP = 2;

/**
 * 回复强调色的色圆：跟随外观用当前外观的强调色，预设按当前明暗取对应值，自定义显示自定义色并带 # 标记。
 * 选中的圆外面套一圈正文色细环。
 */
export function AccentSwatches({ theme, value, customAccent, labelOf, onChange }: AccentSwatchesProps) {
  const scheme = (isDarkColor(theme.colors.surface0) ?? true) ? "dark" : "light";
  const swatches: { accent: Accent; color: string }[] = [
    { accent: "theme", color: theme.colors.accent },
    ...Object.entries(REPLY_ACCENT_PRESETS).map(([accent, colors]) => ({ accent: accent as Accent, color: colors[scheme] })),
    { accent: "custom", color: customAccent },
  ];
  return (
    <View style={styles.row}>
      {swatches.map(({ accent, color }) => (
        <Pressable
          key={accent}
          accessibilityRole="radio"
          accessibilityLabel={labelOf(accent)}
          accessibilityState={{ checked: accent === value }}
          onPress={() => onChange(accent)}
          style={[styles.ring, { borderColor: accent === value ? theme.colors.foreground : "transparent" }]}
        >
          <View style={[styles.dot, { backgroundColor: color }]}>
            {accent === "custom" ? (
              <Text style={[styles.mark, { color: isDarkColor(color) ? "#ffffff" : "#000000" }]}>#</Text>
            ) : null}
          </View>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 4,
  },
  ring: {
    width: SIZE + 2 * (RING + GAP),
    height: SIZE + 2 * (RING + GAP),
    borderRadius: 999,
    borderWidth: RING,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: SIZE,
    height: SIZE,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  mark: {
    fontSize: 12,
    fontWeight: "700",
  },
});
