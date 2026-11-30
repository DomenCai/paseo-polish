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
   - **避免闪烁策略**：采用双 ID 交替注册（先 `add` 新代 ID 再同 tick 移除旧代 ID），无“空窗恢复原生行”的闪烁；仅在成员身份/组结构/轮次折叠状态改变时做 80ms 节流重算，组内输出与步骤更新通过按 `(kind, key)` 细粒度订阅 + 结构共享仅刷新发生变化的 1 行。
2. **移除无痕**：
   - `APP/plugins/timeline/projection.ts:126` 用 `items.flatMap(...)` 收集结果；返回 `{ items: [] }` 的源条目会直接从 `historyRows` / `head` 中剔除，后续 `layoutStream` 与 `getGapBetweenStreamItems` 完全看不到它，确认 **不占位、无间距**（视觉待界面确认）。
3. **副本对齐与严格归属判定**：
   - 关键约束：`transform({ item, phase })` **不传 `agentId`**，只有 renderer 的 props 带 `agentId`。
   - **硬性不变量**：只有明确确认“当前 agent 的当前条目”归属时才允许返回 `{ items: [] }`；跨多 agent 命中、同 agent 多条同文本且角色不一致（非全量重算周期或非唯一流式条目）、或副本尚未覆盖时，一律降级显示单条插件行（对 `assistant_message` 返回 `undefined` 留给原生），绝不跨 agent 吸收或误隐藏。
   - **引导机制**：未建副本的会话通过首条降级插件行挂载拿到 `agentId` 建立副本；`turnFold=codex` 下仅有连续多段回复、没有工具与非空思考的会话，由 `assistant_message` transformer 保持原生返回的同时触发节流的后台发现（扫描最近会话尾页）激活副本。向上翻深历史时，降级行随 `oldestSeq` 推进按游标持续向前补齐直到命中或 `hasOlder=false`。
4. **实时跳动**：
   - 宿主订阅与插件 `timeline.subscribe` 并行到达，新调用可能早几毫秒进入 transformer。
   - 为避免在切会话或多 agent 并发时把 B 会话的首条调用误吸收到 A，不做跨 agent 乐观吸收；新调用先于副本到达时会短暂单独成行，待 `timeline.subscribe` 落位并经 80ms 节流重算后并入工作组（已在设置页提示该已知代价）。
5. **插件行间距**：
   - `APP/agent-stream/spacing.ts:15-45` 与 `APP/agent-stream/layout.ts:314-336`：插件行在 `belowItem !== null` 且无 `completedFooter` 时宿主给 `marginBottom: 16`；列表末项或跨轮挂 `completedFooter` 时 `gapBelow=0`。
   - **安全回收方案**：仅当副本确认 `hasVisibleBelow && belowInSameTurn`（与下方可见项同属一轮，保证无 `completedFooter`）且下方为 `work` 或 `assistant` 时才温和回收（`-12` / `-10`）；跨轮、末项或下方为 `user`/`other` 时一律不回收。

## 架构

### 目录结构（`client/grouping/`）

- `types.ts`：时间线副本条目、工作组、独立思考段、独立失败行、折叠轮次、行级订阅状态及同轮间距元数据类型。
- `replica.ts`：按 `agentId` 单例的时间线副本（`AgentReplica`）与严格归属查询管理器（`ReplicaManager`）。
  - 引用计数：该 agent 有任意插件行挂载时持有，全部卸载后延迟 5s 释放。
  - 并发与一致性：`tailRequestId` + `epochGeneration` 单调计数器丢弃过时响应，确保 `replacement` 不会被旧尾拉覆盖；`applyTailPage` 合并时保留同 epoch 中 `seqStart > pageMaxSeq` 与更新的同 `callId` 实时事件；请求失败记录 `console.warn` 并按指数退避（最多 3 次）重试，重连或再次挂载可恢复。
  - 深历史连续补齐：`oldestSeq` 变化驱动未命中降级行按游标持续 `direction: "before"` 补齐（上限 25 页）。
  - 按行订阅（`useReplicaRow`）：按 `(kind, key)` 独立注册监听，配合 `model.ts` 结构共享，仅通知实际发生变化的行。
- `model.ts`：纯函数分段引擎（`compileGroupingModel`）。
  - 轮次切分严格对齐宿主 `continuesTimelineTurn` 与 `isTimelineTurnTrigger`：同一 `turnId` 内插入 steer `user_message` 留在同一轮，不拆分也不复用 `turn:<id>`。
  - `thinking=separate` 时思考单独成段、相邻多段合并；`thinking=grouped` 时思考并入工作组。
  - `turnFold=codex` 时跳过空白思考再选 `turn_head`，保证已完成轮次必有唯一可展开摘要，最后一条回复与进行中轮次永不接管。
  - 稳定键：工作组键永远取首个成员标识（首成员是 `tool_call` 取 `g:<callId>`，首成员是 `reasoning` 取 `gt:<firstSeq>`），后续追加不同类型成员不改变组键；支持传入 `previous` 复用未变更行对象引用。
- `summary.ts`：工具分类计数、单省略号运行中当前步骤文案（`Running npm test…`）、完成汇总文案、Codex 轮次摘要及轻量文本指纹。
- `expansion.ts`：模块内存里的 `Map<agentId, Map<rowKey, boolean>>`（桌面就地展开与手机端 `Modal` 全部走此记忆）及本机实时流式思考时长观察表。
- `components/`：
  - `shimmer-text.tsx`：跨平台 `Animated.Text` 运行中微光动画。
  - `tool-detail.tsx`：第三层详情视图（shell、read、edit diff、write 明确标注“写入内容”、search、fetch、sub_agent、worktree_setup、plan、unknown JSON、错误横幅）。
  - `rows.tsx`：4 个宿主 Renderer（`polish-work-group`、`polish-thinking`、`polish-failed-tool`、`polish-turn-summary`），均使用按行订阅 `useReplicaRow` 与统一展开记忆。
- `index.ts`：`installGrouping(client)` 入口，互斥启停、双 ID 交替节流重算与全量重算窗口标记（`beginFullRecomputePass`）。

### 复杂度与长会话实测

- **实时工具/流式更新**：副本通过 `indexByCallId` 实现 $O(1)$ 原地更新，文本 chunk 尾部追加 $O(1)$；每次更新后 `compileGroupingModel` 执行单遍线性扫描 $O(W)$（$W$ 为当前副本已拉取条数，首屏 `limit=150`）并做结构共享复用未变更行。
- **逐字流式压测结果**（730 条长会话：600 个工具调用 + 100 段思考 + 10 轮，20 个工作组同时订阅，连续 100 次流式输出更新）：
  - 单次更新平均耗时：`0.22ms/tick`；
  - 每次更新通知重渲染的行数：`1.00` 行（仅当前流式输出的 1/20 组，其余 19 个历史组 0 次重渲染）；
  - 触发宿主 transformer 重算次数：`0` 次。
- **宿主重算触发**：仅当 `structuralSignature`（组结构、分页合并或轮次完成折叠状态）变化时按 80ms 节流触发一次 $O(N)$ 重算。

## 已知代价

- 每个打开的会话会多一份时间线拉取（首屏 150 条）与实时订阅。
- 新工具调用先于插件订阅到达时，可能短暂单独成行再收进工作组。
- 被收起的组成员、思考和 Codex 模式被折叠的中间回复，原生 Ctrl+F 搜不到。
- 原生“聊天显示”必须设为「完整」，否则原生折叠轮次会把插件行折成计数为 0 的摘要（以上四项均已在设置页 V2 选项提示中说明）。

## 验收

- `npm run typecheck` 通过。
- 本机 Mac 桌面实测一个真实编码会话（含连续 shell、读写文件、思考、一次失败调用、多段回复）：
  - 运行中：组头显示当前步骤；运行中点开后逐条实时追加；完成后没点开的组显示汇总，点开过的保持展开。
  - `thinking` 两种模式、`turnFold` 两种模式、`surfaceFailures` 开关的效果都符合 design.md。
  - 三层展开都能用；滚出屏幕再滚回来，展开状态保持。
  - 长会话（几百个工具调用）里翻历史不卡、不错位。
- 切回 `grouping=native` 后，所有插件行消失，原生分组恢复。
- iOS：同一会话能显示组行和思考行，详情用 Modal 打开，不报错。
