# V1：外观与原生分组美化

目标：在不替换任何核心时间线行的前提下，让 Paseo 在 Mac 桌面上第一眼就像 T3 Code 或 Claude app；iOS 上至少换上新配色。设计依据见 [design.md](design.md)，源码依据见 [paseo-facts.md](paseo-facts.md)。

## 文件归属

- V1 可以改：`client/appearance/**`、`client/look/**`、本文件。
- 设置页 `client/settings/settings-screen.tsx` 只改 V1 相关选项的文案和提示。
- 不改：`index.client.tsx`、`index.server.ts`、`shared/preferences.ts`、`client/preferences-store.ts`、`client/grouping/**`。确实需要改时，先和 V2 对齐。
- 入口：`client/appearance/index.ts` 的 `installAppearance(client)`，返回 cleanup。
- 读偏好：`getPreferences()` / `subscribePreferences()`（`client/preferences-store.ts`）。

## 任务

### 1. 四套配色

用 `client.addTheme` 注册 T3 Dark、T3 Light、Claude Dark、Claude Light，十四个颜色都给出，不依赖 Paseo 派生。主题始终注册，不跟着偏好变。
- T3：从 `reference/t3code/apps/web/src/index.css` 取色（暗色接近纯黑画布 + 微抬升卡片；亮色是微灰画布托纯白卡片）。
- Claude：暖炭暗色、暖米白亮色，强调色 `#d97757` 一族。必须在层次和对比上明显优于 Paseo 内置的 `claude` 主题（`APP/styles/theme.ts:518`）。
- 暗色重点打磨：surface 层级要能分辨，sidebar 的 hover / selected 要清楚，三级文字（foregroundExtraMuted）要够对比。可以参考 `APP/styles/theme-contrast.test.ts` 的对比度下限。

### 2. 桌面 CSS 修饰层

- 只在 `typeof document !== "undefined"` 时安装，往 `document.head` 写一个 `<style id="polish-css">`。
- 内容由 `skeleton` 决定；`cssLayer=false` 时整块移除。偏好变化时重写。
- 自己判断当前亮/暗（Paseo 不在 `<html>` 上标记），写到 `<html data-polish-scheme="dark|light">`，CSS 里的细边、高光、阴影、滚动条按它分支。
- 形态数值一律来自 `client/look/tokens.ts`；颜色用 Paseo 的 CSS 变量或 `color-mix`，以便跟随主题。

**红线**（改坏了也只能是“退回原生样式”，不能白屏或错位）：
- 只改装饰属性：`border-*`、`border-radius`、`box-shadow`、`background-color`、`backdrop-filter`、`line-height`、`letter-spacing`、`font-family`（仅 Markdown 正文：段落 `p`、列表项 `li`、引用 `blockquote`、标题 `h1`–`h6` 及其非代码后代）、`padding`（仅气泡、输入框、行内代码和文件链接标签）、`transition`、滚动条。
- 不改 `display`、`position`、`flex`、宽高。唯一例外：为去掉左侧 22px 图标槽，允许仅在精确选择器 `:is([data-testid="tool-call-group"], [data-testid="tool-call-badge"], [data-testid="turn-summary"]) > div:first-child > [role="button"] > div:first-child:has(svg)` 上使用 `max-width: 0`、`margin-right: 0`、`opacity: 0`、`overflow: hidden`；失配时整条不生效、退回原生。
- 选择器只用 `data-testid`、`data-*`、语义标签及稳定语义属性（`[role]`、`[aria-*]`，以及仅用于提升特异性的 `#root`）；不碰 React Native Web 生成的哈希类名，不依赖内联 `style` 属性字符串，也不扫 CSSOM。
- 文件链接标签的例外：仅在 `[data-testid="assistant-message"]` 内，允许用 `a[href^="file:"]` 和 `a[data-paseo-markdown-recognized-link]`（排除 `href` 以 `http`、`#`、`mailto:` 开头的 URL 与 forge 引用，以及无 `.` 的 `/command`）选链接；`::before` 图标是插件自有伪元素，可设 `display`、宽高与 `mask`。不动 `pointer-events` 与定位，悬停下划线仍是宿主内联样式；选择器失配时退回原生链接。

**要改的目标**（testID 见 paseo-facts.md 的表）：
- 输入框：圆角、细边、顶部内高光、阴影。用 `:not([data-testid="composer-fullscreen"])` 避开全屏模式。已核对 `APP/composer/dock/index.tsx`：桌面端输入框与消息区垂直并排，消息不从下方滚过，因此不加毛玻璃。
- 用户气泡：去掉右上尖角，按骨架设置圆角和内边距。
- 回复正文：行高；Claude 骨架仅对 Markdown 正文（`p`、`li`、`blockquote`、`h1`–`h6` 及其后代）换衬线体，不改截断提示等非正文 UI，并排除 `[data-pmono]`、`code`、`pre`、`[data-paseo-markdown-tag="code|pre"]` 及其后代。
- 代码块：圆角、细边、轻微底色差。行内代码对齐 T3 Code：`color-mix(in srgb, 前景色 10%, transparent)` 底色、透明边框、4px 圆角、`padding: 0.1em 0.35em`、`box-decoration-break: clone`，亮暗两套取同一比例（10% 在亮色下也可读）。
- 文件链接小标签：`file:` 链接与 Paseo 识别出的文件路径（行内代码路径、正文路径）加 14% 前景色底色、4px 圆角和左侧文件图标（`::before` + `mask` 内联 SVG）；内部 `code` 去掉自己的底色与内边距。http(s) 链接、forge 引用（href 为解析后的 https URL 或 `#N`）不加标签。无扩展名的绝对路径（如 `/tmp/dir`）与 `/command` 难以区分，不加标签，保持原生。
- 工具组行 `tool-call-group` 和单条行 `tool-call-badge`：改成 Claude 式灰字行，去掉左侧 22px 图标位，末尾补 `›`，hover 变亮，保留原生 shimmer。两者必须同时改。
- 折叠轮次的摘要行（`turn-summary`）：和工具组行同一视觉语言。
- 全局：半透明细边、细滚动条、侧边栏分隔线。

## 当前实现模块

- `client/appearance/themes.ts`：常驻注册 T3 Dark、T3 Light、Claude Dark、Claude Light（全部 14 个色槽显式给出，通过 Paseo 对比度下限校验）。
- `client/appearance/css-layer.ts`：桌面/网页 `<style id="polish-css">` 修饰层与 `<html data-polish-scheme="dark|light">` 自动检测；`cssLayer=false` 或卸载时完整清理。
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
- Mac 桌面截图对比改前改后：T3 / Claude × 亮 / 暗共 4 组，每组包含输入框、用户气泡、回复（带代码块）、工具组行（运行中和完成）、单条工具行、折叠轮次摘要。
- `cssLayer` 关闭后界面和原生完全一致。
- 原生功能不受影响：rewind、Fork、粘贴图片、Ctrl+F、工具分组、折叠轮次。
- iOS：能选到四套配色，不报错，CSS 层不生效。

## 已知限制

- 多个 daemon 同时安装并启用 Polish 时，桌面/网页端共用的 `<style id="polish-css">` 与 `<html data-polish-scheme>` 会相互覆盖。
