# V2：插件分组引擎

目标：`grouping=plugin` 时，不依赖 Paseo 原生分组，由插件自己把工作过程合成工作组，做到原生做不到的三件事：运行中组头显示当前步骤、独立折叠的 “Thought ›”、插件自己的 Claude / Codex 轮次折叠。交互规格见 [design.md](design.md)「插件分组」，平台依据见 [paseo-facts.md](paseo-facts.md)。

## 文件归属

- V2 可以改：`client/grouping/**`、本文件。
- 只读：`client/look/tokens.ts`（形态 token 归 V1）、`client/preferences-store.ts`。
- 设置页只改 V2 相关选项的文案和提示。
- 不改：`index.client.tsx`、`index.server.ts`、`shared/preferences.ts`。
- 入口：`client/grouping/index.ts` 的 `installGrouping(client)`。
- 只在 `grouping=plugin` 时注册 transformer 和 renderer；偏好切走时全部移除。与 V1 的失败上浮按 `grouping` 互斥。

## 第 0 步：先做原型验证

以下几点决定方案能不能成立，先用最小原型在本机 Paseo 上验证，再写完整功能：

1. **调用顺序与缓存**：transformer 对历史和实时 item 的调用顺序；结果按 item 引用缓存后，重新注册 transformer 能否稳定触发全量重算，代价多大（长会话下的耗时）。
2. **移除无痕**：返回 `{ items: [] }` 的行确实不占位、无间距。
3. **副本对齐**：插件自取的时间线副本和宿主正在渲染的 item 怎么一一对上。`tool_call` 有 `callId`；`reasoning` 只有 `text`，要用顺序加文本（含流式前缀）对齐，并处理空文本、重复文本。
4. **实时跳动**：新调用到达时，副本可能比宿主慢，那一刻它会先单独成行再被收进组。这种跳动是否可接受，能否靠“副本没确认前默认归入上一组”来消掉。
5. **插件行间距**：插件行底下固定 16px（`APP/agent-stream/spacing.ts`），而原生工作行之间是 0、工作行到回复是 4。组行要怎样贴近原生间距；末项底下为 0，不能用会吃掉上一行的负边距。

原型结论写回本文件后，再继续下面的任务。

## 架构

### 时间线副本（`client/grouping/replica`）

- 按 agentId 单例、引用计数：该 agent 有插件行挂载时持有，全部卸载后释放。
- `timeline.refetch({ direction: "tail", wholeTurns: true, ... })` 拿当前窗口，再 `timeline.subscribe` 接实时事件。
- 收到 `subscription_restored` 时补拉；收到 `replacement` 时整份重建。
- 宿主往上翻历史时，transformer 会遇到副本里没有的 item，这时按需向前分页补齐。
- 可参考 `reference/better-paseo/client/state/agent-timeline-page-reader.ts`。

### 分段模型（`client/grouping/model`）

- 以用户消息为界切轮次；轮次内以回复（`assistant_message`）为界切工作段。
- 工作段由 `tool_call` 和 `reasoning`（`thinking=grouped` 时）组成，每段是一个工作组。
- `thinking=separate` 时，思考单独成段，相邻的多段思考合并成一行。
- `surfaceFailures` 开启时，失败调用结束当前组并单独成行。
- todo、error、notification、compaction 保持原生，不纳入工作组。
- 每个组有稳定键（取组内第一个成员的 callId 或位置），供展开记忆使用。
- 组状态：运行中（有成员在 running）、完成、含失败；运行中的“当前步骤”取最新一个 running 成员。
- 汇总文案按类别计数（编辑文件数、命令数、读取文件数、搜索数、其他），可参考原生 `APP/tool-calls/detail-level/overview/model.ts` 的分类。

### Transformer

- `tool_call` / `reasoning`：查分段模型。是组头就返回一行组行（data 里只放 agentId 和组键）；是组内成员就返回 `{ items: [] }`。
- `assistant_message`：仅在 `turnFold=codex` 时介入。完成轮次里最后一条回复之前的中间回复返回 `[]`；最后一条回复返回 `undefined`，留给原生渲染（保留 Markdown、Fork、复制）。
- `turnFold=codex` 的轮次摘要行，由该轮第一个被折叠的 item 转换产出，挂在用户消息下方。
- 模型变化导致某个 item 的身份（组头、成员、被折叠）改变时，节流重新注册 transformer 触发重算。只是组内计数或当前步骤变了，不重算，由 renderer 订阅副本实时刷新。

### Renderer

- **组行**（`useSyncExternalStore` 订阅副本，按组键读实时数据）：
  - 运行中、未展开：当前步骤 + shimmer。
  - 运行中、已展开：逐条实时列表，新调用持续追加。
  - 完成、未展开：汇总文案 + `›`。
  - 展开后，每个成员一行，可再点开看详情。
- **成员详情**（第三层）：shell 显示命令、输出和退出码；read 显示路径和片段；edit / write 显示 diff；search 显示查询和结果数；其他工具显示参数和结果。
  - 手机（`layout.compact`）上详情用宿主 `Modal`，桌面就地展开。
  - 可借鉴 beautiful-chat 的工具卡片（MIT，复制时注明出处），但样式按骨架 token 重做，保持克制。
- **思考行**：“Thought ›”，展开用 `Markdown` 显示全文。
  - 时长只在本机实时看流时记录（参考 `reference/better-paseo/client/components/reasoning-trace.tsx`），历史回放不显示秒数。
- **轮次摘要行**（Codex）：“Worked · edited 2 files, ran 5 commands ›”，展开后就地显示整轮：中间回复用 `Markdown`，工作组和思考用上面的行组件。
- 所有行的颜色来自 renderer props 的 `theme`，形态来自 `SKELETON_TOKENS[getPreferences().skeleton]`。

### 展开记忆（`client/grouping/expansion`）

- 模块内存里的 `Map<agentId, Map<rowKey, boolean>>`，组行、成员行、思考行、轮次摘要行共用。
- 默认收起；用户点过之后严格按点过的状态，运行→完成不改变它，行重新挂载后保持。
- 不要求跨 App 重启保留。

## 已知代价（要在设置提示或 README 里如实写）

- 每个打开的 agent 多一份时间线拉取和订阅。
- 新调用到达时可能有短暂的“先单独成行再收进组”的跳动（以原型结论为准）。
- 被移除的组成员和被折叠的中间回复，Ctrl+F 搜不到。
- 原生“聊天显示”必须设为「完整」，否则原生折叠轮次会把插件行折成计数为 0 的摘要。设置页已有提示。

## 验收

- `npm run typecheck` 通过。
- 本机 Mac 桌面实测一个真实编码会话（含连续 shell、读写文件、思考、一次失败调用、多段回复）：
  - 运行中：组头显示当前步骤；运行中点开后逐条实时追加；完成后没点开的组显示汇总，点开过的保持展开。
  - `thinking` 两种模式、`turnFold` 两种模式、`surfaceFailures` 开关的效果都符合 design.md。
  - 三层展开都能用；滚出屏幕再滚回来，展开状态保持。
  - 长会话（几百个工具调用）里翻历史不卡、不错位。
- 切回 `grouping=native` 后，所有插件行消失，原生分组恢复。
- iOS：同一会话能显示组行和思考行，详情用 Modal 打开，不报错。
