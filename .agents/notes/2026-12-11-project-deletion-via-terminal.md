# 项目删除由用户在目标主机的终端执行

状态：已采用

依据：用户明确要求复制命令、打开目标主机的 Paseo 终端，由用户粘贴执行。

Paseo 0.20.3 的[插件 API](https://github.com/getpaseo/paseo/blob/v0.20.3/packages/client/src/index.ts#L257-L260)不提供项目移除操作，但官方 CLI 支持 `paseo project delete`。插件 RPC 与项目移除需要不同的权限；在插件进程中代为启动 CLI 会换成该进程的身份，无法继承界面调用者的项目管理权限。

Paseo 的插件终端 API 要求提供工作区 ID，删除项目又会关闭它的工作区终端。因此只在目标主机上选工作区，有其他项目的工作区时优先选它，以便保留 CLI 输出。只有待删除项目可用时，在该项目工作区打开终端，执行后终端可能关闭。目标主机没有工作区时，用户仍可复制命令，在该主机的终端执行。

Paseo 会在终端目录更新后提供用于导航的引用；拿到创建响应时先等待该引用，不能只把终端 ID 交给导航。终端查询必须指定 `hosts`：SDK 在调用 `where` 之前检查订阅错误，仅按结果筛选主机无法隔离其他机器的故障。参见[删除引导](../../client/sidebar/project-delete-dialog.tsx)和[目标选择](../../shared/sidebar/project-actions.ts)。如果上游开放项目移除 API，是否改为直接移除仍属于产品决定。
