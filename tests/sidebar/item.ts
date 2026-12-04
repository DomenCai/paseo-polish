import { UNCATEGORIZED, type Item } from "../../shared/sidebar/tree";

// 测试用的侧边栏条目：key 形如 `${hostId}:${workspaceId}`，其余字段给默认值。
export function item(key: string, extra: Partial<Item> = {}): Item {
  const [hostId, workspaceId] = key.split(":");
  return {
    key, hostId, workspaceId, projectId: "p", projectKey: "p1", categoryId: UNCATEGORIZED, title: key, branch: null, directory: "/x",
    projectName: "p1", hostLabel: hostId, status: "done", time: 0, pinned: false, dirty: null, ahead: null, behind: null,
    worktree: false, ...extra,
  };
}
