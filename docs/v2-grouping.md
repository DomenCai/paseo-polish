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

以下几点决定方案能不能成立，已通过 Paseo 0.18.2 源码核对、本机真实会话时间线（`paseo logs`）及 `polish-v2` 本机安装验证确认：

1. **调用顺序与缓存**：
   - `APP/agent-stream/presentation.ts:187-198` 按先 `tail`（历史，默认 `phase="complete"`）后 `head`（实时，`assistantPhase="streaming"`）的顺序调用 `projectPluginTimelineItems`，同段内按数组时间正序（旧→新）逐条调用。`projection.ts:80-87` 会对 `status==="running"` 的 `tool_call` 和 `status==="loading"` 的 `reasoning` 传 `phase="streaming"`。
   - `projectionCache` 是 `WeakMap<TimelineItemTransform, WeakMap<StreamItem, ...>>`。动态增删 transformer 时，`evaluate.ts:213-228` 触发 `pluginRegistry.publish()` -> `useInstalledTimelineTransform` 生成新的函数引用，旧缓存整张失效并触发当前窗口全量重算。
   - **避免闪烁策略**：采用双 ID 交替注册（先 `add` 新代 ID 再同 tick 移除旧代 ID），无“空窗恢复原生行”的闪烁；仅在成员身份/组结构/轮次折叠状态改变时做 80ms 节流重算，组内输出与步骤更新由 renderer 订阅副本原地 $O(1)$ 刷新。长会话下几百条纯 Map 查找 + 对象构造耗时亚毫秒级（实际桌面滚动流畅度待界面确认）。
2. **移除无痕**：
   - `APP/plugins/timeline/projection.ts:126` 用 `items.flatMap(...)` 收集结果；返回 `{ items: [] }` 的源条目会直接从 `historyRows` / `head` 中剔除，后续 `layoutStream` 与 `getGapBetweenStreamItems` 完全看不到它，确认 **不占位、无间距**（视觉待界面确认）。
3. **副本对齐与 `agentId` 引导**：
   - 关键约束：`transform({ item, phase })` **不传 `agentId`**，只有 renderer 的 props 带 `agentId`。
   - **引导机制**：未建副本的 agent 首次渲染时，未命中索引的 `tool_call` / `reasoning` 产出带原始快照的降级插件行；任意一条挂载后 renderer 拿到 `agentId`，立即建立该 agent 的时间线副本并触发一次节流重算，整页收敛为分组形态。
   - **精确对齐**：实测真实会话（Codex `exec-<uuid>`、Gemini `call_<digits>`），`tool_call` 用 `callId` $O(1)$ 对齐；`assistant_message` 优先用 `messageId` $O(1)$ 对齐，无 `messageId` 时降级文本匹配；`reasoning` 无 id，采用“文本指纹 + 同微任务重算顺序游标 + 尾部流式前缀互相包含”三级匹配，空白思考直接忽略。向上翻历史遇到副本未覆盖条目时，由降级行按需触发 `direction: "before"` 向前分页补齐。
4. **实时跳动**：
   - 宿主订阅与插件 `timeline.subscribe` 并行到达，新调用可能早几毫秒进入 transformer。
   - **消抖方案**：当全局仅有 1 个运行中的活跃副本且其尾部正处于开放工作组时，新到达的流式 `tool_call`（非独立失败行）直接乐观吸收进该组尾部，原地更新组头当前步骤并令 transformer 返回 `{ items: [] }`，待 `timeline.subscribe` 送达同 `callId` 后无感落位，零跳动、零重算。多 agent 同时运行时为避免跨 agent 误归属，退回“短暂停留单行再并入”（实际视觉观感待界面确认）。
5. **插件行间距**：
   - `APP/agent-stream/spacing.ts:15-45` 把所有 `kind==="plugin"` 行视为非工作行，只要 `belowItem !== null` 且无 `completedFooter`，宿主就在 `StreamItemWrapper` 上给它固定 `marginBottom: 16`；列表末项底下固定为 `0`。
   - **安全回收方案**：绝不对末项或 `user_message` 上方使用负边距；利用副本已知的下一条可见行类型（`belowKind`），仅当 `hasVisibleBelow === true` 时在容器底部温和回收：下方为另一工作行时回收到 4px（`marginBottom: -12`），下方为 `assistant_message` 时回收到 6px（`marginBottom: -10`），其余为 `0`（实际视觉间距待界面确认）。

## 架构

### 目录结构（`client/grouping/`）

- `types.ts`：时间线副本条目、工作组、独立思考段、独立失败行、折叠轮次及角色索引类型。
- `replica.ts`：按 `agentId` 单例的时间线副本与全局查询管理器（`ReplicaManager`）。
  - 引用计数：该 agent 有任意插件行挂载时持有，全部卸载后延迟 5s 释放（避免滚动/重算瞬间闪断）。
  - `timeline.refetch({ direction: "tail", projection: "projected", limit: 150, wholeTurns: true })` 拉当前窗口，并用 `timeline.subscribe` 接实时事件（增量合并同 `callId` 工具、拼接流式 `reasoning` 与同 `messageId` 回复，处理 `turn_started/completed/failed/canceled`、`subscription_restored` 补拉与 `replacement` 重建）。
  - 向上翻历史遇到副本未覆盖条目时，按需以 `direction: "before", limit: 200, wholeTurns: true` 向前分页补齐。
  - 单活跃运行中 agent 且尾部为开放工作组时，对先于 `timeline.subscribe` 到达的流式 `tool_call` 做乐观吸收，消除单行跳动。
- `model.ts`：纯函数分段引擎（`compileGroupingModel`）。
  - 按 `turnId` / `user_message` 切轮次，轮次内以 `assistant_message`、原生保留行（`todo`、`error`、`notification`、`compaction`）及 `surfaceFailures` 失败调用为界切工作组；`agentMessage.event === "message"` 留给宿主按用户消息渲染。
  - `thinking=separate` 时思考单独成段，相邻多段合并为一行；`thinking=grouped` 时思考并入工作组。
  - `turnFold=codex` 时，已完成轮次在最后一条回复之前的所有工作过程与中间回复收进一行轮次摘要；进行中的轮次与最后一条回复永不接管。
  - 稳定键：有工具调用的工作组取首个 `callId`（`g:<callId>`），纯思考段取 `t:<seqStart>`，失败行取 `f:<callId>`，轮次取 `turn:<turnId>` 或 `turn-seq:<seqStart>`。
  - 输出紧凑的 `structuralSignature`（仅编码影响 transformer 角色映射的结构变化），并预计算每个可见插件行下方的邻居类型（`hasVisibleBelow` / `belowKind`）供安全间距回收。
- `summary.ts`：工具分类计数、运行中当前步骤文案（`Running npm test…`）、完成汇总文案（`Ran 5 commands, read 3 files`）、Codex 轮次摘要（`Worked · edited 2 files, ran 5 commands`）及轻量文本指纹。
- `expansion.ts`：
  - 展开记忆：模块内存里的 `Map<agentId, Map<rowKey, boolean>>` + 按 key 细粒度订阅（`useExpanded`），工作组、成员行、思考行、失败行、轮次摘要行共用。默认收起，只按用户点击更新，运行→完成不改写，卸载再挂载保持。
  - 思考时长观察：仅在本机实时观察到流式思考时记录起止时间戳，历史回放不显示秒数。
- `components/`：
  - `shimmer-text.tsx`：基于 `Animated.Text` 的运行中微光动画，全平台一致。
  - `tool-detail.tsx`：第三层详情视图（shell 命令/退出码/输出与复制、read 路径与内容、edit diff、write 内容、search 查询与结果、fetch、sub_agent、worktree_setup、plan Markdown、unknown JSON、失败错误横幅）。
  - `rows.tsx`：4 个宿主 Renderer（`polish-work-group`、`polish-thinking`、`polish-failed-tool`、`polish-turn-summary`），桌面就地展开（运行中展开自动滚动到底部最新调用），手机（`layout.compact`）第三层详情用宿主 `Modal` 打开；颜色读 `theme`，形态读 `SKELETON_TOKENS[skeleton]`。
- `index.ts`：`installGrouping(client)` 入口。
  - 仅在 `grouping=plugin` 时注册 4 个 renderer 与对应 transformer（`tool_call`、`reasoning`，仅 `turnFold=codex` 时注册 `assistant_message`）；切回 `native` 时全部移除并释放副本。
  - 仅在 `structuralSignature` 变化或偏好变更时，以 80ms 节流并用双 ID（`-a` / `-b`）交替注册新代再移除旧代，触发宿主重算且无空窗闪烁。

### 复杂度与长会话性能

- **实时工具/流式更新**：副本通过 `indexByCallId` 实现 $O(1)$ 原地更新，文本 chunk 尾部追加 $O(1)$。
- **分段模型编译**：`compileGroupingModel` 为单遍线性扫描 $O(W)$（$W$ 为当前副本已加载条数，首屏 `limit=150`）。实测 730 条长会话（600 个工具调用 + 100 段思考 + 10 轮）平均编译耗时约 `0.33ms`。
- **宿主重算触发**：组内输出/状态/当前步骤/计数变化不改变 `structuralSignature`，触发 **0 次** transformer 重算，仅由对应组头通过 `useSyncExternalStore` 做 $O(1)$ 局部重渲染；只有组结构、分页合并或轮次完成折叠变化时才做 80ms 节流全量重算（$O(N)$，$N$ 为宿主已挂载窗口条数）。

## 已知代价

- 每个打开的 agent 会多一份时间线拉取（首屏 150 条）与实时订阅。
- 多 agent 同时运行且均处于流式工具调用时，新调用到达可能有短暂的“先单行再并入组”跳动；单活跃 agent 场景已通过乐观吸收消除。
- 被移除的组成员和 Codex 模式被折叠的中间回复，原生 Ctrl+F 搜不到。
- 原生“聊天显示”必须设为「完整」，否则原生折叠轮次会把插件行折成计数为 0 的摘要（设置页已有提示）。

## 验收

- `npm run typecheck` 通过。
- 本机 Mac 桌面实测一个真实编码会话（含连续 shell、读写文件、思考、一次失败调用、多段回复）：
  - 运行中：组头显示当前步骤；运行中点开后逐条实时追加；完成后没点开的组显示汇总，点开过的保持展开。
  - `thinking` 两种模式、`turnFold` 两种模式、`surfaceFailures` 开关的效果都符合 design.md。
  - 三层展开都能用；滚出屏幕再滚回来，展开状态保持。
  - 长会话（几百个工具调用）里翻历史不卡、不错位。
- 切回 `grouping=native` 后，所有插件行消失，原生分组恢复。
- iOS：同一会话能显示组行和思考行，详情用 Modal 打开，不报错。
