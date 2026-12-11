import type { Item, ProjectTarget } from "./tree";

export function projectDeleteCommand(projectId: string): string {
  return "paseo project delete -- '" + projectId.replaceAll("'", "'\\''") + "'";
}

// 删除项目会关闭它的工作区终端；同一主机有其他工作区时，用那个工作区保留执行结果。
export function projectDeleteTerminalWorkspace(items: readonly Item[], target: ProjectTarget): string | null {
  let other: Item | undefined;
  let same: Item | undefined;
  for (const item of items) {
    if (item.hostId !== target.hostId) continue;
    if (item.projectId === target.projectId) {
      if (!same || item.time > same.time) same = item;
    } else if (!other || item.time > other.time) other = item;
  }
  return other?.workspaceId ?? same?.workspaceId ?? null;
}
