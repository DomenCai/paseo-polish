# V2：插件分组引擎

目标：`mergeTools` 打开时，不依赖 Paseo 原生分组，由插件自己把工作过程合成工作组，做到原生做不到的三件事：运行中组头显示当前步骤、独立折叠的 “Thought ›”、插件自己的轮次折叠（保留全部回复段落 / 只留最后回复）。交互规格见 [design.md](design.md)「插件分组」，平台依据见 [paseo-facts.md](paseo-facts.md)。

## 文件归属

- V2 可以改：`client/grouping/**`、本文件。
- 只读：`client/preferences-store.ts`。
- `client/look/tokens.ts` 是 V1、V2 共用的形态 token 唯一来源（含工作行行高、`DETAIL_MAX_HEIGHT`），改动时同步两边文档。
- 设置页只改 V2 相关选项的文案和提示。
- `index.server.ts` 注册子代理时间线的只读 RPC；`server/subagent-timeline.ts` 负责读取宿主历史页。
- 入口：`client/grouping/index.ts` 的 `installGrouping(client)`。
- 只在 `mergeTools` 打开时注册 transformer 和 renderer；偏好切走时全部移除。

## 第 0 步：先做原型验证

以下几点决定方案能不能成立，已通过 Paseo 0.18.2 源码核对、本机真实会话时间线（`paseo logs`）及 `polish-v2` 本机安装验证确认：

1. **调用顺序与缓存**：
   - `APP/agent-stream/presentation.ts:187-198` 按先 `tail`（历史，默认 `phase="complete"`）后 `head`（实时，`assistantPhase="streaming"`）的顺序调用 `projectPluginTimelineItems`，同段内按数组时间正序（旧→新）逐条调用。`projection.ts:80-87` 会对 `status==="running"` 的 `tool_call` 和 `status==="loading"` 的 `reasoning` 传 `phase="streaming"`。
   - `projectionCache` 是 `WeakMap<TimelineItemTransform, WeakMap<StreamItem, ...>>`。动态增删 transformer 时，`evaluate.ts:213-228` 触发 `pluginRegistry.publish()` -> `useInstalledTimelineTransform` 生成新的函数引用，旧缓存整张失效并触发当前窗口全量重算。
   - **避免闪烁策略**：采用双 ID 交替注册（先 `add` 新代 ID 再同 tick 移除旧代 ID），无“空窗恢复原生行”的闪烁；仅在成员身份/组结构/轮次折叠状态改变时做 80ms 节流重算，组内输出与步骤更新通过按 `(kind, key)` 细粒度订阅 + 结构共享仅刷新发生变化的 1 行。
2. **移除无痕**：
   - `APP/plugins/timeline/projection.ts:126` 用 `items.flatMap(...)` 收集结果；返回 `{ items: [] }` 的源条目会直接从 `historyRows` / `head` 中剔除，后续 `layoutStream` 与 `getGapBetweenStreamItems` 完全看不到它，确认 **不占位、无间距**（视觉待界面确认）。
3. **副本对齐与严格归属判定**：
   - 普通 Agent 的副本读 `agents.ref(id).timeline`。Paseo 0.19.1 的 provider 子代理详情传给 renderer 的是 `provider:<编码后的父 ID>:<编码后的子 ID>`，它只标识面板，不是普通 Agent ID。Polish 通过本机 daemon 的 `fetchProviderSubagentTimeline(parentAgentId, subagentId)` 读取该子代理的历史页，在客户端按同一对 ID 接收 `agent.provider_subagents.update`。展开和分组仍用完整面板 ID 隔离；工作区路径取自父 Agent。宿主没有子代理查询能力时，保留可见条目。
   - 关键约束：`transform({ item, phase })` **不传 `agentId`**，只有 renderer 的 props 带 `agentId`。
   - **硬性不变量**：只有明确确认归属、内容一致、且所属容器头已在本代 transformer 中成功显示时才允许返回 `{ items: [] }`；否则保留原生行。
     - `tool_call`：仅在 `callId` 精确命中唯一副本时介入（未建副本时输出降级插件行用于拿 `agentId` 初始化副本）；命中 `hidden` 时仅当其容器头已在本代显示才返回 `[]`，否则返回 `undefined` 保留原生。
     - `assistant_message`：仅在 `turnFold=final`、具备 `messageId` 并精确命中对应段且副本文本 `=== item.text` 时介入（被其他条目隔开的同 ID 回复段各自独立）；未命中或失配返回 `undefined` 保留原生。
     - `reasoning`：
       - `phase==="complete"` 非空思考仅在副本文本 `=== item.text` 且唯一确定时介入，未命中直接返回 `undefined` 交给原生；空白完成态思考交给原生。
       - 宿主拆开的思考：在思考中途打开会话时，宿主把已收到的部分作为已结束思考放进 `tail`，后续 chunk 进 `head` 另起一条，两条不再合并（`APP/types/stream.ts` 的 `applyStreamEvent` 只对回复做 tail 续接，`appendThought` 只看 `head`）。副本与服务端一样合并成一条，所以全文精确匹配全部落空时再试一次拆分匹配（`ReplicaManager.lookupSplitReasoning`）：宿主文本是某条副本思考的严格前缀 → 沿用该条角色并记下切分点；宿主文本等于已记切分点的副本思考在切分点之后的部分 → 隐藏进同一容器。流式后半段同样用切分点之后的部分做前缀兼容。候选都必须唯一。
       - `phase==="streaming"` 不再交给原生（否则完成后原生行消失、界面会跳）。按副本里 loading 的非空思考与 `item.text` 前缀兼容（互为前缀）认归属：全部副本中恰好一条兼容，且其角色是 `hidden`、所属容器头已在本代登记，返回 `{ items: [] }`，由组头（或独立 Thought 行）显示运行中的 “Thinking…”；其余情况（空白、认不出、多条兼容、本身是组头、容器头本代未显示）返回插件自绘占位行 `polish-thinking-live`，只显示状态不显示内容。流式思考永不登记容器头；认错的后果通常只是输出期间多显示或少显示一行 “Thinking…”，完成后按全文精确匹配纠正；例外见「已知代价」里的同文风险。
     - **可疑失效整代重建（不做单个撤回）**：本代容器头登记集合代内只增不减，仅在新一代开始时清空重建；当出现可疑失效信号（完成态 `reasoning` 未命中且本代已登记思考头、完成态 `assistant_message` 未命中且本代已登记同 `messageId` 头、流式 `reasoning` 与本代已登记思考头全文完全相等、或已登记 `tool_call` 头校验失败）时，安排一次节流（80ms）整代重建。不用文本签名或 `item` 对象去重（`transform` 只拿到 `{ item, phase }`，没有行身份；宿主每次投影都经 `cloneAndFreeze` 新建对象，见 `projection.ts:89`，`WeakSet` 防不住重放）。改为区分“本代首轮回放”：新 transformer 的宿主缓存为空，同根、未挂起的视图会在同一同步批次里把当前全部行从头过一遍，结果与再重算一次完全相同，因此首轮回放（首个 `transform` 调用到其后的微任务）内的可疑事件不请求重算；此后到达的任何宿主行更新，只要构成可疑事件（即使文本与此前相同）都在一个节流周期内触发整代重算。同一组宿主输入不变时，一次重算后即停。已知代价：若同一代内不同视图的回放被宿主拆到不同任务，后到视图的回放会被当作新更新；已确认的情形是 Web 上被 `Freeze` 冻结的标签页恢复可见时会多做一次重算，随后停止。
   - **引导机制**：未建副本的会话通过首条未命中 `tool_call` 降级插件行挂载拿到 `agentId` 建立副本；工作组降级行（`g:<callId>`）收敛为正式行时，将用户点过的展开状态按点击先后序号迁移到正式键（始终以最近一次点击为准）。向上翻深历史时，降级行随 `oldestSeq` 推进按游标持续向前补齐直到命中或达到 25 页上限。
4. **实时跳动**：
   - 宿主订阅与插件 `timeline.subscribe` 并行到达，新调用可能早几毫秒进入 transformer。
   - 为避免在切会话或多 agent 并发时把 B 会话的首条调用误吸收到 A，不做跨 agent 乐观吸收；新调用先于副本到达时会短暂单独成行，待 `timeline.subscribe` 落位并经 80ms 节流重算后并入工作组（已在设置页提示该已知代价）。
5. **插件行间距**：
   - `APP/agent-stream/spacing.ts:15-45` 与 `APP/agent-stream/layout.ts:314-336` 给非末项插件行固定 `marginBottom: 16`（跨轮挂 `completedFooter` 或末项时为 `0`）。
   - 副本无法确定宿主此刻的实际布局状态，因此**不做任何负边距回收**，接受宿主插件行固定的 16px 底距。

## 架构

### 目录结构（`client/grouping/`）

- `types.ts`：时间线副本条目、工作组、独立思考段、折叠轮次及行级订阅状态类型。
- `replica.ts`：按 `agentId` 单例的时间线副本（`AgentReplica`）与严格归属查询管理器（`ReplicaManager`）。
  - 引用计数与去重：该 agent 有任意插件行挂载时持有，全部卸载后延迟 5s 释放；同一 agent、同一 epoch 只保留一个在途尾拉请求（首屏 20 行同时挂载只发 1 次尾拉）；`disposeAll()` 之后丢弃所有晚到响应、不再发任何请求或新建订阅。
  - 并发与一致性：`tailRequestId` + `epochGeneration` 单调计数器确保 `replacement` 不会被旧尾拉覆盖；相邻的同 `messageId` 片段（含尾页与实时片段重叠或刚好相邻交接）按连续 `liveChunks` 无损合并，被其他条目隔开的同 ID 回复段各自独立成条；尾页最后一条思考在 agent 运行中标记为仍在流式（副本在思考中途才建立时，后续 chunk 并进这一条，与服务端投影保持一致；宿主这时反而会拆成两条，见上面的拆分匹配）；无论尾页合并还是纯实时流出现 seq 缺口，均保留已有片段并复用单在途请求发起追赶尾拉（最多 5 次），追平前由原文一致校验与容器门禁保证原文与成员不被隐藏；请求失败记录 `console.warn` 并按指数退避（最多 3 次）重试。
  - 深历史连续补齐：`oldestSeq` 变化驱动未命中降级行按游标持续 `direction: "before"` 补齐（上限 25 页）。
  - 按行订阅（`useReplicaRow`）：按 `(kind, key)` 独立注册监听，配合 `model.ts` 结构共享，仅通知实际发生变化的行。
- `model.ts`：纯函数分段引擎（`compileGroupingModel`）。
  - 轮次切分严格对齐宿主 `continuesTimelineTurn` 与 `isTimelineTurnTrigger`：同一 `turnId` 内插入 steer `user_message` 留在同一轮，不拆分也不复用 `turn:<id>`。
  - `thinking=separate` 时思考单独成段、相邻多段合并；`thinking=grouped` 时思考并入工作组。
  - `turnFold=final` 时跳过空白思考与无 `messageId` 的回复再选 `turn_head`，有可折叠条目的已完成轮次生成一个摘要，最后一条回复与进行中轮次永不接管。
  - 稳定键：工作组键永远取首个成员标识（首成员是 `tool_call` 取 `g:<callId>`，首成员是 `reasoning` 取 `gt:<firstSeq>`），后续追加不同类型成员不改变组键；支持传入 `previous` 复用未变更行对象引用。
- `summary.ts`：工具分类计数、单省略号运行中当前步骤文案（`Running npm test…`）、完成汇总文案、Codex 轮次摘要及基于全文的双 32 位哈希指纹。
- `expansion.ts`：模块内存里的 `Map<agentId, Map<rowKey, { expanded, seq }>>`（桌面就地展开与手机端 `Modal` 共用，支持按单调点击序号比较的 `migrateExpanded`，始终以最近一次点击为准）及本机实时流式思考时长观察表。
- `components/`：
  - `shimmer-text.tsx`：跨平台 `Animated.Text` 运行中微光动画。
  - `tool-detail.tsx`：第三层详情视图（shell、read、edit diff、write 明确标注“写入内容”、search、fetch、sub_agent、worktree_setup、plan、unknown JSON、错误横幅）。
  - `rows.tsx`：5 个宿主 Renderer（`polish-work-group`、`polish-thinking`、`polish-thinking-live`、`polish-failed-tool`、`polish-turn-summary`），使用按行订阅 `useReplicaRow` 与统一展开记忆，不加负边距。
    - `polish-thinking-live` 占位行直接复用运行中的 `ThinkingBlock`（不可点击），与运行中组头、运行中独立 Thought 行同高同字号同闪光文案；挂载时通过 `useReplicaRow` 持有并按需创建该 agent 的副本，做法与 `tool_call` 降级行一致。
    - 手机触控：`layout.compact` 时所有可点的插件自绘行（组头、组成员、思考、轮次摘要）用 `hitSlop` 外扩到不少于 44pt，不改视觉行高；文案一律 `numberOfLines={1}` 省略，不换行撑高。
- `index.ts`：`installGrouping(client)` 入口，互斥启停、双 ID 交替节流重算与全量重算窗口标记（`beginFullRecomputePass`）。

### 复杂度与长会话实测

- **实时更新**：
  - `tool_call` 按 `indexByCallId` 查表原地更新为 $O(1)$；
  - 实时流式文本按 seq 缓冲合并（`appendUniqueChunk`）对单条内尚未合并的 chunk 列表做去重与排序，复杂度为 $O(k \log k)$（$k$ 为单条实时流式收到的 chunk 数，每次尾页合并后重置）；
  - 每次更新后 `compileGroupingModel` 执行单遍线性扫描 $O(W)$（$W$ 为当前副本已拉取条数，首屏 `limit=150`）并做结构共享复用未变更行。
- **文本指纹与长度成本**：已完成思考与需要折叠的回复按 `item` 对象引用在 `WeakMap` 中缓存全文双 32 位哈希指纹（`cachedItemTextFingerprint`）。单条首次计算耗时 $O(L)$（$L$ 为该条文本字符长度），后续条目引用不变时为 $O(1)$；transformer 对完成态思考查表时对传入 `item.text` 计算一次 $O(L)$ 哈希并做 $O(L)$ 全文相等校验（宿主已对未变 `StreamItem` 缓存 transformer 输出，仅在首次或重算时执行）。
- **逐字流式压测结果**（730 条长会话：600 个工具调用 + 100 段思考 + 10 轮，20 个工作组同时订阅，连续 100 次流式输出更新）：
  - 单次更新平均耗时：`0.22ms/tick`；
  - 每次更新通知重渲染的行数：`1.00` 行（仅当前流式输出的 1/20 组，其余 19 个历史组 0 次重渲染）；
  - 触发宿主 transformer 重算次数：`0` 次。
- **宿主重算触发**：仅当 `structuralSignature`（组结构、分页合并、文本缺口追平或轮次完成折叠状态）变化时按 80ms 节流触发一次 $O(N)$ 重算。

## 工作行样式（2026-12-01 定稿）

规格见 design.md「插件分组 → 工作组展开后」和「工作行的字号与颜色」。落在 `components/rows.tsx`、`summary.ts`、`client/look/tokens.ts`（`expandStyle`）和 `client/look/colors.ts`（`workRowColors`）：

- **字号**：组头、成员行、思考行、轮次摘要统一 14px；右侧元信息 12px。现有的 13 / 12.5 / 11.5 / 12px 全部收掉。
- **字重**：成员行动词去掉 `fontWeight: "500"`，和对象同字重。
- **颜色**：文字用 `theme.colors.foreground` 降透明度（暗色约 55%，亮色约 60%），hover / 展开时变成 `foreground`；动词、对象、元信息、图标、`›` 同一颜色；`statusDanger` 只用在失败图标和失败标记上（卡片样式不带图标，失败成员行末尾加红色 “failed” 文字）。不再用 `foregroundMuted`。
- **展开容器**：按偏好 `expandStyle`（竖线 / 卡片）分两种，与排版风格无关。
  - `card`（Claude）：透明底、1px 细边框（颜色同 CSS 层的细边）、`controlRadius` 圆角，成员行之间 hairline 分隔线，成员行不显示图标。
  - `rail`（T3、Blue Topaz）：无底无框，左侧一条 1px 细竖线，成员行带 13px 图标。
  - 两种都去掉现在的 `surface1` 填充底色。三层展开里第三层的调用详情（命令输出、diff 等代码块）仍可保留 `surface1` 底，它是内容不是容器。
- **成员行文字**：有 `detail.description` 时显示描述，否则「动词 + 对象」。Paseo 0.18.2 只有 `sub_agent` 带 `description`，`shell` 没有（见 design.md），所以命令行仍是「Run + 命令」。不要自己从命令里猜描述。
- **思考标题**：`summary.ts` 生成思考行标题时去掉 Markdown 标记（`**`、`__`、行首 `#`、反引号），现在 Codex 思考会显示成 `**Checking signature deduplication** **Designing determ…**`。
- 手机端 Modal 里的成员行同样按这套字号和颜色。

## 已知代价

- 每个打开的会话会额外拉取一次时间线（首屏 150 条）并保持实时订阅；不会扫描未打开的其他会话。
- 新工具调用先于插件订阅到达时，可能短暂单独成行再收进工作组。
- 流式思考输出期间的归属判断只看前缀兼容，可能认错：只有部分会话建了副本时，另一会话的思考可能在输出期间被误隐藏（完成后按全文精确匹配纠正）；认不出时显示一行 “Thinking…” 占位而不是思考内容。前缀一度冲突时多出的占位行，冲突解除后要等该源行再次更新或整代重算才消失。用户很少在输出期间看思考，所以接受这一点，换取完成时界面不跳动。
- 副本的思考合并规则与服务端时间线投影一致：末条是同一轮的思考就并入，不看它是否已结束。宿主在思考中途打开会话时会拆成两条，靠拆分匹配认回；切分点按副本条目的 `seqStart` 记，若副本重拉后该条只有虚拟序号变成真实序号，后半段在下一次整代重算前会显示为 “Thinking…” 占位。
- 从可疑容器头失效事件到整代重算完成之间（一个节流周期，约 80ms），可能短暂出现“头已退回原生、成员仍隐藏”。
- 跨插话（steer）的同一回复可能不折叠（副本按段切分、原文保持可见）。
- 没有工具调用的会话没有 `tool_call` 降级行，但流式思考占位行同样会拿到 `agentId` 建立副本；纯回复会话仍不建副本。没有工具和思考时，Codex 风与 Claude 风本来就没有区别，所以不算代价；只有一轮里出现多段回复时两者才不同，该情形很少见，且未建副本时保持原生显示（Claude 风效果）。
- 剩余极小概率风险：当两个会话出现完全相同的完成态思考文本且其中一个尚未建立副本时，该条完成态思考可能按已建副本会话的角色处理，被误藏后插件不会自行恢复（原文仍在宿主历史里，切回原生分组可见）。
- 手机 compact 下工作行用 `hitSlop` 把点击区补到 44pt：原生端相邻成员的外扩区会重叠（各行仍可点中，但不独占 44pt）；React Native Web 不支持 `hitSlop`，手机网页只有视觉行高。
- 深历史分页单次打开最多连续向前补拉 25 页（约 5000 条），更早的历史行保持单条降级显示，不影响继续浏览。
- 被收起的组成员、思考和 Codex 模式被折叠的中间回复，原生 Ctrl+F 搜不到。
- 插件行底距保持宿主固定的 16px，不做负边距回收。
- 插件自绘行的展开没有接入宿主的展开定位机制（`useDisclosureHold`，见 `reference/paseo/docs/agent-stream-disclosure.md`）：插件 SDK 没有开放它。展开长工具组时组头可能不停在原位，Android 上展开内容可能在首帧盖住下一行；150ms 淡入只处理透明度，不补偿位置。
- 原生“聊天显示”必须设为「完整」，否则原生折叠轮次会把插件行折成计数为 0 的摘要（已在设置页 V2 选项提示中说明）。

## 验收

- `npm run typecheck` 通过。
- 本机 Mac 桌面实测一个真实编码会话（含连续 shell、读写文件、思考、一次失败调用、多段回复）：
  - 运行中：组头显示当前步骤；运行中点开后逐条实时追加；完成后没点开的组显示汇总，点开过的保持展开。
  - `thinking` 两种模式、`turnFold` 两种模式的效果都符合 design.md；失败调用留在组内，带失败标记，组头显示 “N failed”。
  - 三层展开都能用；滚出屏幕再滚回来，展开状态保持。
  - 工作行：两种展开样式下截图，和 Claude Code、Codex 的展开样式并排对比；字号统一、层级只靠颜色，思考标题不出现 `**`。
  - 工作组展开不限高、150ms 淡入；宽屏下具体内容（单条调用详情、思考、中间回复）超过 480px 在框内滚动，没有 Show more；运行中的工具和流式思考不限高，运行结束后详情框不重挂、滚到末尾。手机上单条调用和思考都弹出卡片，弹框是唯一的竖向滚动区。工具详情顶部的「换行」只控制当前调用的文本、diff 和错误；手机默认换行，桌面和宽屏平板沿用设置。
  - 长会话（几百个工具调用）里翻历史不卡、不错位。
- 关闭合并工具调用后，所有插件行消失，原生分组恢复。
- iOS：同一会话能显示组行和思考行，详情用 Modal 打开，不报错。
