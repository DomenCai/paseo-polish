import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { workRowColors } from "../../look/colors";
import { CLAMP_MAX_HEIGHT } from "../../look/tokens";
import { useExpanded } from "../expansion";

/**
 * 展开内容的“超长折叠”：不使用内部滚动，避免与聊天外层滚动嵌套。
 * 实测内容高度超过 CLAMP_MAX_HEIGHT 时，用 overflow:hidden 裁到阈值，底部给 Show more / Show less。
 * 状态按 agentId + 行稳定键记在展开记忆里（键后缀 `#more`），卸载重挂后保持。
 * disabled（例如运行中的组）时完全不裁切，内容随增长自然变高。
 */
export function ClampedContent({
  agentId,
  rowKey,
  theme,
  disabled = false,
  children,
}: {
  agentId: string;
  rowKey: string;
  theme: PluginTheme;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const [showAll, toggleShowAll] = useExpanded(agentId, `${rowKey}#more`);
  const [contentHeight, setContentHeight] = useState(0);

  const overflowing = contentHeight > CLAMP_MAX_HEIGHT;
  const clipped = !disabled && overflowing && !showAll;

  return (
    <View>
      <View style={clipped ? { maxHeight: CLAMP_MAX_HEIGHT, overflow: "hidden" } : undefined}>
        {/* 内层不收缩，onLayout 量到的始终是内容自然高度 */}
        <View
          style={{ flexShrink: 0 }}
          onLayout={(event) => setContentHeight(event.nativeEvent.layout.height)}
        >
          {children}
        </View>
      </View>
      {!disabled && overflowing ? (
        <Pressable
          accessibilityRole="button"
          onPress={toggleShowAll}
          hitSlop={6}
          style={{ paddingVertical: 4, paddingHorizontal: 6, alignSelf: "flex-start" }}
        >
          <Text style={{ fontSize: 14, lineHeight: 20, color: workRowColors(theme).text }}>
            {showAll ? "Show less" : "Show more"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
