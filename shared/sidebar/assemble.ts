// Turns the workspaces every host lists into sidebar items: one project per remote, a category per project.
import { createClassifier, type Classification, type ProjectFacts } from "./classify";
import { isRemoteHandPlaceholderPath } from "./placeholder";
import { projectKeyOf } from "./project-key";
import type { Library } from "./settings";
import { latestTime, UNCATEGORIZED, type Item, type Status } from "./tree";

// The parts of a Paseo workspace descriptor read here.
export interface RawWorkspace {
  id: string;
  name: string;
  title?: string | null;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  workspaceDirectory?: string;
  projectKind: "git" | "non_git" | "directory";
  workspaceKind: string;
  status: Status;
  statusEnteredAt?: string | null;
  activityAt?: string | null;
  createdAt?: string;
  lastUserMessageAt?: string | null;
  pinnedAt?: string | null;
  background?: boolean;
  archivingAt?: string | null;
  gitRuntime?: {
    currentBranch?: string | null;
    remoteUrl?: string | null;
    isDirty?: boolean | null;
    aheadBehind?: { ahead: number; behind: number } | null;
    aheadOfOrigin?: number | null;
    behindOfOrigin?: number | null;
  } | null;
  forgeWeb?: { host: string } | null;
  project?: { checkout?: { remoteUrl?: string | null; mainRepoRoot?: string | null; currentBranch?: string | null } | null } | null;
}

export interface HostInfo {
  id: string;
  label: string;
}

export interface ProjectInfo {
  key: string;
  name: string;
  facts: ProjectFacts;
  classification: Classification;
  time: number;
}

export interface Assembly {
  items: Item[];
  projects: Map<string, ProjectInfo>;
}

export function assemble(
  workspaces: readonly { hostId: string; workspace: RawWorkspace }[],
  hosts: ReadonlyMap<string, HostInfo>,
  library: Pick<Library, "categories" | "rules" | "manual">,
  // `${hostId}:${workspaceId}` of workspaces to leave out, such as remote-hand placeholders found by agent metadata.
  hidden: ReadonlySet<string> = new Set(),
): Assembly {
  const drafts: { item: Omit<Item, "categoryId" | "projectName">; paths: string[]; displayName: string; remote: string | null }[] = [];
  for (const { hostId, workspace } of workspaces) {
    const key = `${hostId}:${workspace.id}`;
    const directory = workspace.workspaceDirectory ?? workspace.projectRootPath;
    if (workspace.background || workspace.archivingAt || hidden.has(key) || isRemoteHandPlaceholderPath(directory)) continue;
    const git = workspace.gitRuntime;
    const checkout = workspace.project?.checkout;
    const remoteUrl = git?.remoteUrl ?? checkout?.remoteUrl ?? null;
    const projectKey = projectKeyOf({
      hostId,
      remoteUrl,
      forgeHost: workspace.forgeWeb?.host,
      isGit: workspace.projectKind === "git",
      mainRepoRoot: checkout?.mainRepoRoot,
      projectRootPath: workspace.projectRootPath,
    });
    drafts.push({
      item: {
        key,
        hostId,
        workspaceId: workspace.id,
        projectId: workspace.projectId,
        projectKey,
        title: workspace.title || workspace.name,
        branch: git?.currentBranch ?? checkout?.currentBranch ?? null,
        directory,
        hostLabel: hosts.get(hostId)?.label ?? hostId,
        status: workspace.status,
        // 新连接可能用首次观察时间填充 statusEnteredAt；状态变化不代表新的工作区活动。
        time: latestTime(workspace.activityAt, workspace.lastUserMessageAt) || latestTime(workspace.createdAt),
        pinned: Boolean(workspace.pinnedAt),
        dirty: git?.isDirty ?? null,
        ahead: git?.aheadOfOrigin ?? git?.aheadBehind?.ahead ?? null,
        behind: git?.behindOfOrigin ?? git?.aheadBehind?.behind ?? null,
        worktree: workspace.workspaceKind === "worktree",
      },
      paths: [workspace.projectRootPath, checkout?.mainRepoRoot].filter((path): path is string => Boolean(path)),
      displayName: workspace.projectDisplayName,
      remote: projectKey.startsWith("git:") ? projectKey.slice(4) : null,
    });
  }

  const grouped = new Map<string, typeof drafts>();
  for (const draft of drafts) {
    const list = grouped.get(draft.item.projectKey);
    if (list) list.push(draft);
    else grouped.set(draft.item.projectKey, [draft]);
  }

  const classify = createClassifier(library);
  const projects = new Map<string, ProjectInfo>();
  for (const [key, list] of grouped) {
    const newest = list.reduce((best, draft) => (draft.item.time > best.item.time ? draft : best), list[0]);
    const hostIds = [...new Set(list.map((draft) => draft.item.hostId))];
    const facts: ProjectFacts = {
      key,
      remote: newest.remote,
      paths: [...new Set(list.flatMap((draft) => draft.paths))],
      hosts: hostIds.map((id) => ({ id, label: hosts.get(id)?.label ?? id })),
    };
    projects.set(key, { key, name: newest.displayName, facts, classification: classify(facts), time: newest.item.time });
  }

  const items: Item[] = drafts.map(({ item }) => {
    const project = projects.get(item.projectKey)!;
    return { ...item, projectName: project.name, categoryId: project.classification.categoryId ?? UNCATEGORIZED };
  });
  return { items, projects };
}
