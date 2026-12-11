import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { projectDeleteCommand, projectDeleteTerminalWorkspace } from "../../shared/sidebar/project-actions";
import { item } from "./item";

describe("project actions", () => {
  const local = item("mbp:older", { projectId: "local-id", time: 1 });
  const remote = item("mini:remote", { projectId: "remote-id", time: 2 });
  const recent = item("mbp:recent", { projectId: "local-id", time: 3 });
  const other = item("mbp:another", { projectKey: "another", projectId: "another-id", time: 4 });
  const items = [local, remote, recent, other];

  it("终端不会跨主机，有其他项目时避免开在即将删除的项目里", () => {
    expect(projectDeleteTerminalWorkspace(items, recent)).toBe(other.workspaceId);
    expect(projectDeleteTerminalWorkspace(items, remote)).toBe(remote.workspaceId);
    expect(projectDeleteTerminalWorkspace(items, { hostId: "mbp", projectId: "empty" })).toBe(other.workspaceId);
    expect(projectDeleteTerminalWorkspace(items, { hostId: "new-host", projectId: "empty" })).toBeNull();
  });

  it("复制命令中的项目 ID 原样作为单个参数，不被 shell 展开或解释为选项", () => {
    const projectId = "-name with 'quote' and $(echo expanded);";
    // 用 shell 函数替代真实 CLI，只检查粘贴之后收到的参数。
    const result = execFileSync("/bin/sh", ["-c", "paseo() { printf '%s\\n' \"$@\"; }\n" + projectDeleteCommand(projectId)], { encoding: "utf8" });
    expect(result.trimEnd().split("\n")).toEqual(["project", "delete", "--", projectId]);
  });
});
