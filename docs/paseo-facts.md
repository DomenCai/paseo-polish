# Paseo 平台事实

开发 Polish 时依赖的 Paseo 行为，均已对照源码核实。源码基准：`/Users/caidongmeng/Documents/Personal/paseo-plugin/reference/paseo`，提交 `5ef84c6bc`（2026-11-30，0.18.2）；本机安装的是 0.18.1。下文 `APP/` 指 `reference/paseo/packages/app/src/`，`PLUGIN/` 指 `reference/paseo/packages/plugin/src/`。Paseo 升级后，先重核与本插件相关的条目。

插件 API 总文档：`reference/paseo/public-docs/plugins/reference.md`。插件限制清单（基于 0.12–0.14，部分已过时）：`reference/better-paseo/docs/plugin-sdk-limitations.md`。

## 外观

- **配色主题**：`client.addTheme({ id, name, appearance: "light" | "dark", colors })`，14 个十六进制颜色（background、foreground、raised、control、border、accent、mutedForeground、ring、sidebar、sidebarHover、sidebarSelected、surface3、surface4、foregroundExtraMuted），Paseo 自动派生其他色。全平台生效。示例：`reference/paseo/plugin-examples/catppuccin/index.client.ts`；文档：reference.md「Contribute a theme」。
- **形态 token 写死**：圆角、间距、字号、字重在 `APP/styles/theme.ts:555-620`（BORDER_RADIUS sm2 / base4 / md6 / lg8 / xl12 / 2xl16，FONT_SIZE base14 / content15），插件 API 改不了。
- **内置主题**：`APP/styles/theme.ts:790-842`，包括 claude（`#1f1f1e` 底、`#d97757` 强调）、zinc、midnight、ghostty、pureBlack。
- **原生外观设置**已覆盖 UI 字体、代码字体、字号、内容宽度（`APP/screens/settings/appearance/appearance-section.tsx:116,178-199`）。CSS 层不要和这些设置抢。
- **全局字体锁**：`APP/appearance/apply-root-font.web.ts:12` 注入 `:is(#root, #overlay-root) *:not([data-pmono]):not([data-pmono] *){font-family:var(--paseo-ui-font);}`。给正文换衬线体时，优先级要压过这条规则，同时排除 `[data-pmono]`、`code`、`pre`。
- **没有亮/暗标记**：没找到 Paseo 在 `<html>` 上标记当前亮/暗的代码，CSS 层要自己判断（例如读背景色亮度）后写一个自己的属性。

## 网页 / 桌面 CSS 抓手

插件客户端代码和 App 在同一个页面运行，可以往 `document.head` 注入 `<style>`（beautiful-chat 的 `client/components/frosted.ts` 用过）。iOS / Android 没有 DOM，CSS 层不生效。React Native Web 会把 `testID` 输出为 `data-testid`，App 里约有 1000 个。

| 目标 | testID 与位置 | 注意 |
|---|---|---|
| 用户消息 | `user-message`（`APP/components/message.tsx:573`） | 气泡是子节点，带 sender 时子节点顺序会变；用 `[data-message-text]` 或排除 `user-message-trailing-row` 来定位，别写死 `:first-child` |
| 用户气泡样式 | `APP/components/message.tsx:333-340` | surface3 底、2xl 圆角、右上 sm(2px)、上下内边距 16 |
| 回复 | `assistant-message`（`APP/components/message.tsx:1339`） | |
| 正文行高 | `APP/components/markdown/styles.ts:22` | `fontSize * 1.4` |
| 输入框 | `message-input-root`（`APP/composer/input/input.tsx:2388`） | 画边框圆角的 inputWrapper 在它下面两层，没有 testID；全屏时多一层 `composer-fullscreen`（`APP/composer/input/presentation.tsx:87`）；桌面没开阴影 |
| 工具组行 | `tool-call-group`（`APP/tool-calls/detail-level/overview/view.tsx`） | |
| 单条工具行 | `tool-call-badge` | 只有 1 条调用时不成组，走这里 |
| 徽章样式 | `ExpandableBadge`（`APP/components/message.tsx:1985`，样式约 1028-1063） | 本身无底色，边框透明；左侧图标位宽 22 |
| 运行中闪光 | `APP/components/message.tsx:150-210` | 网页用 CSS keyframes `paseo-toolcall-shimmer` |
| 侧边栏工作区行 | `sidebar-workspace-row-<key>`（`APP/components/sidebar-workspace-list.tsx:1197`） | |

## 时间线：原生行为

- **聊天显示设置**：`APP/hooks/use-settings/storage.ts:51,175`，三档 `full` / `collapseToolCalls` / `collapseTurns`，**默认 collapseTurns**。中文文案在 `APP/i18n/resources/zh-CN.ts:2676`（完整 / 折叠工具调用 / 折叠轮次）。插件不能写这个设置。
- **原生分组**：`APP/tool-calls/detail-level/grouping.ts`。
  - `isGroupableToolCall`（68-78）只认 `kind === "tool_call"` 和 `thought`；插件行（`kind: "plugin"`）不参与分组。
  - 连续 2 条以上才成组（115 行附近 `run.calls.length > 1`）。
  - 打开“始终展开推理过程”（`autoExpandReasoning`）后，思考不进组，而是全文展开。
- **组标签**：`APP/tool-calls/detail-level/overview/label.ts`、`overview/model.ts`，例如 “Edited 2 files and ran 3 commands”；思考不计入摘要；运行中 `isLoading` 加 shimmer。
- **组展开**：`overview/view.tsx`。桌面就地展开（最高 400px，自动滚到最新一步）；手机（compact）打开底部面板。展开状态保存在每个 agent 的 store 里（`ToolCallExpansionContext`），见 `reference/paseo/docs/agent-stream-disclosure.md`。
- **折叠轮次**：`APP/agent-stream/turn-collapse/model.ts`。
  - 完成的轮次把最后一条回复之前的所有内容收进用户消息下的一行摘要；进行中的轮次不折。
  - `summarizeTurn` 只统计原生的 `tool_call` / `thought`，所以工具行被插件替换后，摘要计数为 0；整轮只有工具调用加最终回复时，**根本不会折叠**。
  - `staysVisibleWhenCollapsed` 只保留 turn trigger 和 compaction。
  - `getAssistantReply`（`APP/types/stream.ts:814`）能识别被插件替换的回复行，把它当作“最后回复”。
- **回复行 footer**：`APP/agent-stream/turn-footer.tsx` 对插件替换的回复也显示复制、Fork、耗时（测试 `turn-footer.browser.test.tsx:174`）。
- **rewind** 写在 `UserMessage` 组件里（`APP/components/message.tsx:525-534`），替换 `user_message` 后就没有了。
- **行间距**：`APP/agent-stream/spacing.ts:21-45`。工作行之间间距 0；工作行与回复之间 4；插件行不算工作行，底下固定 16（SPACING[4]）；列表最后一项底下 0。

## 插件 API

- **Transformer**（`PLUGIN/client/contracts.ts:338-352`）：`transform({ item, phase })` 一次只看到一个 item，看不到前后的行。
  - 返回 `undefined` 保留原行，返回 `{ items: [] }` 移除该行（不占位、无间距），返回 `{ items: [...] }` 替换成插件行。
  - 结果按源 item 引用缓存；新增或移除 transformer 时会重算全部（better-paseo 限制清单第 4 条）。
  - `phase` 是 `"streaming"` 或 `"complete"`；工具调用状态变化会带来新的 item 引用，因此会重新 transform。
- **Renderer**：props 是 `{ agentId, item, timestamp, theme, host, layout }`，没有 navigation，也没有 workspace。
- **时间线条目**（`reference/paseo/packages/protocol/src/agent-types.ts:355-443`）：
  - `tool_call`：`callId`、`name`、`detail`、`status`（running / completed / failed / canceled）、`error`、`metadata`。
  - `reasoning`：只有 `text`，没有 id，也没有时长。
- **自取时间线**：`paseo.agents.ref(id).timeline.refetch({ direction, cursor, limit, projection, wholeTurns })` 和 `.subscribe(handler)`（`reference/paseo/packages/client/src/index.ts:304-375`）。
  - subscribe 只推实时事件，重连后先收到 `subscription_restored`，漏掉的历史要自己 refetch。
  - `replacement` 事件表示旧的 epoch 作废。
  - better-paseo 的分页读取可参考 `reference/better-paseo/client/state/agent-timeline-page-reader.ts`。
- **设置**：`defineSettings({ id, scope: "host" | "device", version, schema })`，在服务端用 `registerSettings` 注册。
  - 客户端只能在组件里用 `useSettings` 读；组件外代码要靠订阅（本插件是 `preferences.watch`，见 `client/preferences-store.ts`）。
  - 订阅处理器必须同步返回，返回 promise 会在它结束时关闭订阅。
- **宿主 UI**（`@getpaseo/plugin/client/ui`）：`Markdown`（只接受字符串 children）、`Modal`、`Icon`（Lucide 名字）、`StreamedText`，以及 `SettingsSection` / `SettingsCard` / `SettingsSelect` / `SettingsSwitch` / `SettingsRow` 等。
- **可 import 的模块**：只有 `react`、`react-native`、`zod`、`@tanstack/react-query` 和 `@getpaseo/plugin*`，没有 SVG 库（better-paseo 限制清单第 12 条）。
- **Ctrl+F**：只有原始消息文本里也能匹配到时，才会命中替换行；被移除的行搜不到。

## 冲突插件

better-paseo（`reference/better-paseo/index.client.tsx:57-283`）会替换 tool_call、reasoning、todo、user_message、assistant_message、notification、error、compaction。和 Polish 同时启用会抢同一类行，使用 Polish 前要卸载它或关掉“优化对话时间线”。
