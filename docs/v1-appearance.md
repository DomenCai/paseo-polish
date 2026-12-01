# V1：外观与原生分组美化

目标：在不替换任何核心时间线行的前提下，让 Paseo 在 Mac 桌面上第一眼就像 T3 Code、Claude app 或 Blue Topaz；iOS 上至少换上新配色。改动范围见 design.md「用户已定的决定（2026-12-01）」第 1 条。设计依据见 [design.md](design.md)，源码依据见 [paseo-facts.md](paseo-facts.md)。

## 文件归属

- V1 可以改：`client/appearance/**`、`client/look/**`、本文件。
- 设置页 `client/settings/settings-screen.tsx` 只改 V1 相关选项的文案和提示。
- 不改：`index.client.tsx`、`index.server.ts`、`shared/preferences.ts`、`client/preferences-store.ts`、`client/grouping/**`。确实需要改时，先和 V2 对齐。
- 2026-12-01 这一轮（第三套骨架、配色调整、工作行字号与颜色）在主分支一次改完，可以同时改 `shared/preferences.ts`、`client/grouping/**` 和设置页，不再按 V1 / V2 分线。
- 入口：`client/appearance/index.ts` 的 `installAppearance(client)`，返回 cleanup。
- 读偏好：`getPreferences()` / `subscribePreferences()`（`client/preferences-store.ts`）。

## 任务

### 1. 四套配色

用 `client.addTheme` 注册 T3 Dark、Claude Light、Blue Topaz Dark、Blue Topaz Light，十四个颜色都给出，不依赖 Paseo 派生。主题始终注册，不跟着偏好变。各套的取色来源和关键色值见 design.md「配色」。
- 从 `POLISH_THEMES` 里删掉 T3 Light 和 Claude Dark。
- Blue Topaz 两套按 design.md 的色值落到 14 个色槽，再按对比度下限微调（亮色次要文字要加深，`surface3` / `surface4` 要拉开）。
- 暗色重点打磨：surface 层级要能分辨，sidebar 的 hover / selected 要清楚，三级文字（foregroundExtraMuted）要够对比。可以参考 `APP/styles/theme-contrast.test.ts` 的对比度下限。

### 2. 桌面 CSS 修饰层

- 只在 `typeof document !== "undefined"` 时安装，往 `document.head` 写一个 `<style id="polish-css">`。
- 内容由 `skeleton` 决定；`cssLayer=false` 时整块移除。偏好变化时重写。
- 自己判断当前亮/暗（Paseo 不在 `<html>` 上标记），写到 `<html data-polish-scheme="dark|light">`，CSS 里的细边、高光、阴影、滚动条按它分支。
- 形态数值一律来自 `client/look/tokens.ts`；颜色用 Paseo 的 CSS 变量或 `color-mix`，以便跟随主题。

**红线**（改坏了也只能是“退回原生样式”，不能白屏或错位）：
- 只改装饰属性：`border-*`、`border-radius`、`box-shadow`、`background-color`、`backdrop-filter`、`color`（仅工作行文字和 Blue Topaz 标题）、`font-weight`（仅 Blue Topaz 行内代码）、`line-height`、`letter-spacing`、`padding`（仅气泡、输入框、行内代码、文件链接标签和 Blue Topaz 标题）、`transition`、滚动条。三套骨架都不换正文字体，`font-family` 不再在允许列表里。
- 不改 `display`、`position`、`flex`、宽高、`pointer-events`。下列例外逐条限定，选择器失配时整条不生效、退回原生：
  1. 图标槽：仅在 `:is([data-testid="tool-call-group"], [data-testid="tool-call-badge"], [data-testid="turn-summary"]) > div:first-child > [role="button"] > div:first-child:has(svg)` 上使用 `max-width: 0`、`margin-right: 0`、`opacity: 0`、`overflow: hidden`，用于去掉左侧 22px 图标槽。
  2. 文件链接标签：选择器限定在 `[data-testid="assistant-message"] a` 内（判据见下文“文件链接小标签”）；仅设 `padding`（`0.1em 0.4em 0.1em 0.3em`，em 随字号缩放，不进 tokens）、`border`（1px、前景色 18% 的 `color-mix`，圆角取 `inlineRadius`）和 `box-decoration-break: clone`。不加实心底色，链接文字色保持宿主原样。
  3. `::before` 文件图标：插件自有伪元素，可设 `display: inline-block`、宽高 `1em`、`margin-right: 0.3em`、`vertical-align: -0.15em` 与 `mask`（内联 SVG）；不动定位。
  4. 行内代码的 `box-decoration-break: clone`：仅为折行时每段都带完整圆角与内边距。
- 选择器只用 `data-testid`、`data-*`、语义标签及稳定语义属性（`[role]`、`[aria-*]`、`[href]`，以及仅用于提升特异性的 `#root`）；不碰 React Native Web 生成的哈希类名，不依赖内联 `style` 属性字符串，也不扫 CSSOM。

**要改的目标**（testID 见 paseo-facts.md 的表）：
- 输入框：圆角、细边、顶部内高光、阴影。用 `:not([data-testid="composer-fullscreen"])` 避开全屏模式。已核对 `APP/composer/dock/index.tsx`：桌面端输入框与消息区垂直并排，消息不从下方滚过，因此不加毛玻璃。
- 用户气泡：去掉右上尖角，按骨架设置圆角和内边距。
- 回复正文：只改行高。Claude 骨架原来的衬线体规则删掉。
- 代码块：圆角、细边、轻微底色差。
- 行内代码（T3 / Claude）：比现在更淡的 `color-mix(in srgb, 前景色 N%, transparent)` 底色（N 从 10 往下调，按截图定）、无边框、`inlineRadius` 圆角、`padding: 0.1em 0.35em`、`box-decoration-break: clone`。表格里成排出现时不能像一排按钮。
- Markdown 表格（T3 / Claude）：去掉原生的表头底色和隔行底色（原生取 `surface2` / `surface0` / `surface1`，见 `APP/components/markdown/styles.ts:89`），去掉竖线和外框，只留行之间的横向细线（颜色同全局细边）。表格元素在 DOM 上带 `data-paseo-markdown-tag`（`table`、`tr`、`th`、`td`，见 `APP/assistant-selection-copy/content.web.ts:35`），实现时先在 DOM 里确认选择器能命中。
- Blue Topaz 骨架的 Markdown 排版：标题、引用块、表格、代码块、行内代码按 design.md「Blue Topaz 排版」，颜色按 `data-polish-scheme` 分亮暗。
- 文件链接小标签：回复正文内的 `a`，`href` 以 `file:` 开头，或非空、不以空白（空格、Tab、换行、不换行空格）/ `#` / `/prompts:`（Codex 自定义提示词命令）开头、不含 `?`、不是常见非文件协议（`http:`、`https:`、`mailto:`、`tel:`、`sms:`、`geo:`、`data:`、`javascript:`）且不含 `://`（属性值比较均不区分大小写），覆盖 `file:` 链接、显式 Markdown 相对/绝对路径和 Paseo 识别出的路径。`/` 开头的 `href` 额外要求含 `.`，或含冒号后紧跟数字的行号（如 `:5`）。样式为透明底 + 1px 前景色 18% 细边框 + 左侧文件图标，不动文字色（保持原链接对比度）；内部 `code` 去掉自己的底色、边框与内边距。http(s)、mailto、forge 引用（`#N` 或解析后的 https URL）不加标签。
- 工具组行 `tool-call-group` 和单条行 `tool-call-badge`：改成 Claude 式灰字行，去掉左侧 22px 图标位，末尾补 `›`，hover 变亮，保留原生 shimmer。两者必须同时改。文字颜色用正文色降透明度（暗色约 55%，亮色约 60%），见 design.md「工作行的字号与颜色」；不改字号（原生已是 14px）。改颜色不能加 `!important` 压掉运行中 shimmer 的透明填充。
- 折叠轮次的摘要行（`turn-summary`）：和工具组行同一视觉语言。
- 全局：半透明细边、细滚动条、侧边栏分隔线。

## 当前实现模块

- `client/appearance/themes.ts`：常驻注册 T3 Dark、Claude Light、Blue Topaz Dark、Blue Topaz Light（全部 14 个色槽显式给出，通过 Paseo 对比度下限校验）。
- `client/appearance/css-layer.ts`：桌面/网页 `<style id="polish-css">` 修饰层与 `<html data-polish-scheme="dark|light">` 自动检测；`cssLayer=false` 或卸载时完整清理。T3 / Claude 输出细线表格，Blue Topaz 输出 `blueTopazMarkdown()` 那套标题、引用块、表格、代码排版。
- `client/look/colors.ts`：颜色解析与 `workRowColors(theme)`（工作行文字、细线、hover 底色），CSS 层和插件自绘行共用。
- `client/appearance/failed-tool-call.tsx`：原生分组且 `surfaceFailures=true` 时注册 `tool_call` transformer（id `polish-native-failed-tool-call`），将失败调用渲染为全平台可展开错误行（kind `polish-failed-tool-call`）；`grouping=plugin` 时自动注销，与 V2 互斥。
- `client/appearance/index.ts`：`installAppearance(client)` 统一组装并订阅偏好变更。

### 3. 原生分组下的失败上浮

仅当 `grouping=native && surfaceFailures` 时生效：
- 注册一个 `tool_call` transformer：`status === "failed"` 时返回一行插件失败行，其余返回 `undefined`。
- 偏好变化时注册或移除这个 transformer。V2 在 `grouping=plugin` 时有自己的 transformer，两者按 `grouping` 互斥，不能同时注册。
- 失败行一行显示“失败：<工具名> <摘要>”，可点开看 `error` 和输出；样式取骨架 token 和 PluginTheme 颜色，全平台生效。

### 4. 设置页文案

检查 `client/settings/settings-screen.tsx` 里 V1 相关的文案是否清楚。多语言（`client.i18n`）可选。

## 验收

- `npm run typecheck` 通过。
- 本机安装：`paseo plugin install <插件绝对路径>`，改动后 `paseo plugin reload polish`。
- Mac 桌面截图对比改前改后：T3 / Claude / Blue Topaz 三套骨架 × 亮 / 暗共 6 组，每组包含输入框、用户气泡、回复（带标题、引用块、表格、代码块、行内代码）、工具组行（运行中和完成）、单条工具行、折叠轮次摘要；工作行和 Claude Code、Codex 截图并排比较。
- `cssLayer` 关闭后界面和原生完全一致。
- 原生功能不受影响：rewind、Fork、粘贴图片（实际粘一张图发送，用户卡片里正常显示）、Ctrl+F、工具分组、折叠轮次。
- iOS：能选到四套配色，不报错，CSS 层不生效。

## 已知限制

- 多个 daemon 同时安装并启用 Polish 时，桌面/网页端共用的 `<style id="polish-css">` 与 `<html data-polish-scheme>` 会相互覆盖。
- 文件链接判据靠 `href` 字符串，拿不到宿主的语义分类：
  - `/` 开头的 `href` 必须含 `.` 或“`:`+数字”行号才算文件，所以带点的已注册命令（如 `/review.v2`）会被误标，整个 `href` 不含 `.` 也没有行号的绝对路径（如 `/repo/Dockerfile`）会被漏标；
  - 非文件协议只排除常见的几种，排除名单之外的罕见协议（形如 `foo:bar`）会被误标；反过来，`[第 12 行](data:12)`、`geo:12` 这类恰好与协议同名的无扩展名文件链接会被漏标（写成 `./data:12` 仍会命中）；含 `?` 的文件链接（如 `/tmp/a.ts?raw=1`）不加标签。
  - 不用枚举根目录、命令名之类的方式去猜。
