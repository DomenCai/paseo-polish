// Decides which workspaces belong to the same project: one git remote is one project, whatever machine or worktree
// it is checked out in.

export interface RemoteParts {
  host: string;
  path: string;
}

function cleanPath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

// Parses https, ssh, git and scp-style remotes. Local paths and file:// remotes have no host and return null.
export function parseRemote(url: string | null | undefined): RemoteParts | null {
  const value = url?.trim();
  if (!value) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(value);
  if (scheme) {
    if (scheme[1].toLowerCase() === "file") return null;
    const rest = scheme[2];
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "").toLowerCase();
    const path = cleanPath(slash === -1 ? "" : rest.slice(slash));
    return host && path ? { host, path } : null;
  }
  // scp-like: [user@]host:path, but not a Windows drive such as C:\repo or C:/repo.
  const scp = /^(?:[^@/\\]+@)?([^:/\\]+):(?!\/\/)(.+)$/.exec(value);
  if (scp && !/^[a-z]$/i.test(scp[1])) {
    const host = scp[1].toLowerCase();
    const path = cleanPath(scp[2]);
    return host && path ? { host, path } : null;
  }
  return null;
}

// `host/owner/repo`. `forgeHost` is the web host the daemon resolved (SSH aliases and ssh.github.com mapped to the
// real host); it replaces the host written in the remote when present.
export function normalizeRemote(url: string | null | undefined, forgeHost?: string | null): string | null {
  const parts = parseRemote(url);
  if (!parts) return null;
  // GitHub 的公共 SSH 入口即使还没有 forgeWeb 信息，也应和 Web 入口用同一个键。
  const host = forgeHost?.trim().toLowerCase() || (parts.host === "ssh.github.com" ? "github.com" : parts.host);
  return `${host}/${parts.path}`;
}

export interface ProjectIdentityInput {
  hostId: string;
  remoteUrl?: string | null;
  forgeHost?: string | null;
  isGit: boolean;
  mainRepoRoot?: string | null;
  projectRootPath: string;
}

export function projectKeyOf(input: ProjectIdentityInput): string {
  const remote = normalizeRemote(input.remoteUrl, input.forgeHost);
  if (remote) return `git:${remote}`;
  if (input.isGit) return `local:${input.hostId}:${input.mainRepoRoot || input.projectRootPath}`;
  return `dir:${input.hostId}:${input.projectRootPath}`;
}

// The repository name from a remote key, for a project whose hosts name it differently.
export function remoteName(projectKey: string): string | null {
  if (!projectKey.startsWith("git:")) return null;
  const path = projectKey.slice(4);
  return path.slice(path.lastIndexOf("/") + 1) || null;
}

// 目录只提供 Paseo 的持久键，子目录仍按整个仓库的远端分组。
export function catalogProjectKeyOf(input: Pick<ProjectIdentityInput, "hostId" | "isGit" | "projectRootPath">, paseoKey?: string): string {
  const remote = paseoKey?.startsWith("remote:") ? paseoKey.slice("remote:".length).split("#subdir:", 1)[0] : null;
  return projectKeyOf({
    ...input,
    remoteUrl: remote ? `https://${remote}` : null,
  });
}
