import React from "react";
import { ScrollView, View } from "react-native";
import { DETAIL_MAX_HEIGHT } from "../../look/tokens";

/**
 * 宽屏内联展开的具体内容（单条调用详情、思考、失败行、折叠轮次里的中间回复）：
 * 最高 DETAIL_MAX_HEIGHT，超出部分在框内滚动，不再给 Show more / Show less。
 * 运行中的工具、流式思考（disabled）不限高，随内容长高，跟随底部时最新输出始终可见。
 * 手机（compact）走 Modal，本身就是一层滚动，不经过这里。
 */
export function ScrollBox({ disabled = false, children }: { disabled?: boolean; children: React.ReactNode }) {
  if (disabled) return <View>{children}</View>;
  return (
    <ScrollView style={{ maxHeight: DETAIL_MAX_HEIGHT }} nestedScrollEnabled>
      {children}
    </ScrollView>
  );
}
