# Polish

Paseo 插件：按 T3 Code、Claude app 或 Obsidian Blue Topaz 的风格重做界面，并按 Claude / Codex desktop app 的方式折叠聊天里的工作过程。只做界面与交互，不加其他功能。

## 安装

```bash
paseo plugin install git:https://github.com/DomenCai/paseo-polish.git
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/design.md](docs/design.md) | 用户已定的决定、设置项、排版风格、配色、交互规格、决策记录 |
| [docs/paseo-facts.md](docs/paseo-facts.md) | 依赖的 Paseo 行为与源码位置（0.18.2） |
| [docs/v1-appearance.md](docs/v1-appearance.md) | V1：配色、桌面 CSS 层、原生分组美化 |
| [docs/v2-grouping.md](docs/v2-grouping.md) | V2：插件分组引擎 |

## 结构

```text
index.client.tsx             注册接线：设置页、侧边栏视图、外观、分组
index.server.ts              注册设置（preferences、侧边栏 library）、提供 preferences.watch 订阅
shared/preferences.ts        host 偏好的唯一来源（含侧边栏的最近窗口、条数、显示字段、状态图标）
shared/home.ts               home.directory RPC（daemon 的 home 目录，用于缩短路径）
client/preferences-store.ts  组件外读取偏好：getPreferences / subscribePreferences
client/settings/             设置页（已写好全部选项）
client/look/tokens.ts        排版风格的预设与形态 token，CSS 层和插件自绘行共用的唯一来源
client/i18n.ts               界面文案（英文基准 + 中文），设置页、配色名与工作行共用
client/look/colors.ts        颜色解析与工作行配色（正文色降透明度）
client/appearance/           V1
client/grouping/             V2
shared/sidebar/              侧边栏数据层：项目归并、分类规则、过滤、三块划分（sections.ts）、树形；分类库与按设备的 view 设置
client/sidebar/              侧边栏视图、行、自绘悬浮菜单（floating-menu.tsx），以及设置页里的分类与规则
tests/sidebar/               侧边栏的 vitest 测试
```

## 并行开发

- V1 和 V2 各用一个 git worktree 和分支，比如 `v1-appearance`、`v2-grouping`，各自只改自己的目录（归属见两份任务文档）。
- 共享文件（入口、`shared/preferences.ts`、`client/preferences-store.ts`、`client/look/tokens.ts` 的接口）需要改动时，先在主分支改好，两边再 rebase。
- 两条线都会注册 `tool_call` transformer，靠 `grouping` 互斥：V1 只在 `native` 时注册，V2 只在 `plugin` 时注册。

## 本地开发

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"
paseo plugin reload polish
paseo plugin logs polish
```

插件需要 daemon 配置 `pluginsEnabled: true`。使用前要卸载 better-paseo，或关掉它的“优化对话时间线”，否则两个插件会抢同一类时间线行。
