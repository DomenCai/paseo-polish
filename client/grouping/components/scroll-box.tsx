import React, { useEffect, useRef } from "react";
import { ScrollView } from "react-native";
import { DETAIL_MAX_HEIGHT } from "../../look/tokens";

/**
 * 宽屏内联展开的具体内容（单条调用详情、思考、Codex 折叠轮次里的中间回复）：
 * 最高 DETAIL_MAX_HEIGHT，超出部分在框内滚动，不给 Show more / Show less。
 * unbounded（运行中的工具、流式思考、手机上的中间回复）时不限高，随内容长高。
 * 始终是同一个 ScrollView，只切换限高，运行结束时详情不会卸载重挂（选区、滚动位置保留）；
 * 从不限高切到限高时滚到末尾，让刚才看着的最新输出留在视野里。
 */
export function ScrollBox({ unbounded = false, children }: { unbounded?: boolean; children: React.ReactNode }) {
  const ref = useRef<ScrollView>(null);
  const wasUnbounded = useRef(unbounded);

  useEffect(() => {
    if (wasUnbounded.current && !unbounded) {
      requestAnimationFrame(() => ref.current?.scrollToEnd({ animated: false }));
    }
    wasUnbounded.current = unbounded;
  }, [unbounded]);

  return (
    <ScrollView
      ref={ref}
      style={unbounded ? undefined : { maxHeight: DETAIL_MAX_HEIGHT }}
      scrollEnabled={!unbounded}
      nestedScrollEnabled
    >
      {children}
    </ScrollView>
  );
}
