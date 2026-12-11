import { describe, expect, it } from "vitest";
import { preferences } from "../../shared/preferences";
import { normalizeRemote, parseRemote, projectKeyOf } from "../../shared/sidebar/project-key";
import { hostMatcher, pathMatcher, remoteMatcher } from "../../shared/sidebar/match";
import { createClassifier } from "../../shared/sidebar/classify";
import { assemble, type RawWorkspace } from "../../shared/sidebar/assemble";
import { sidebarSections } from "../../shared/sidebar/sections";
import { buildTree, flatten, groupsHolding, UNCATEGORIZED } from "../../shared/sidebar/tree";
import { library, view } from "../../shared/sidebar/settings";
import { item } from "./item";

describe("remote normalization", () => {
  it("treats ssh, scp-like and https remotes of one repository as equal", () => {
    const expected = "github.com/acme/api";
    expect(normalizeRemote("git@github.com:Acme/api.git")).toBe(expected);
    expect(normalizeRemote("ssh://git@github.com:22/acme/api.git")).toBe(expected);
    expect(normalizeRemote("https://user:token@GitHub.com/acme/api/")).toBe(expected);
    expect(normalizeRemote("git://github.com/acme/api")).toBe(expected);
  });
  it("prefers the daemon-resolved forge host over an SSH alias", () => {
    expect(normalizeRemote("git@github-work:acme/api.git", "github.com")).toBe("github.com/acme/api");
  });
  it("rejects local remotes and Windows paths", () => {
    expect(parseRemote("file:///srv/repo.git")).toBeNull();
    expect(parseRemote("C:/repos/api")).toBeNull();
    expect(parseRemote("C:\\repos\\api")).toBeNull();
    expect(parseRemote("/srv/repo.git")).toBeNull();
    expect(parseRemote("")).toBeNull();
  });
  it("falls back to the repository root, then the directory", () => {
    expect(projectKeyOf({ hostId: "h1", remoteUrl: null, isGit: true, mainRepoRoot: "/r", projectRootPath: "/r/wt" })).toBe("local:h1:/r");
    expect(projectKeyOf({ hostId: "h1", isGit: false, projectRootPath: "/notes" })).toBe("dir:h1:/notes");
  });
});

describe("rule matching", () => {
  it("matches a folder and everything under it, with ~ as any home", () => {
    const work = pathMatcher("~/Work");
    expect(work("/Users/ada/Work")).toBe(true);
    expect(work("/Users/ada/Work/api")).toBe(true);
    expect(work("/home/ada/Work/api")).toBe(true);
    expect(work("C:\\Users\\Ada\\Work\\api")).toBe(true);
    expect(work("/Users/ada/Workshop")).toBe(false);
    expect(work("/Users/ada/Personal/api")).toBe(false);
  });
  it("supports * and ** in paths", () => {
    expect(pathMatcher("/srv/*/client-*")("/srv/a/client-x/sub")).toBe(true);
    expect(pathMatcher("/srv/*/client-*")("/srv/a/b/client-x")).toBe(false);
    expect(pathMatcher("/srv/**/client-*")("/srv/a/b/client-x")).toBe(true);
  });
  it("matches remotes by host, account or pasted URL", () => {
    expect(remoteMatcher("gitlab.company.com")("gitlab.company.com/team/api")).toBe(true);
    expect(remoteMatcher("github.com/ada")("github.com/ada/toy")).toBe(true);
    expect(remoteMatcher("github.com/ada")("github.com/adam/toy")).toBe(false);
    expect(remoteMatcher("git@github.com:Ada/toy.git")("github.com/ada/toy")).toBe(true);
    expect(remoteMatcher("https://github.com/*/toy")("github.com/ada/toy")).toBe(true);
  });
  it("matches hosts by label glob or exact ID", () => {
    expect(hostMatcher("work-*")({ id: "x", label: "Work-MBP" })).toBe(true);
    expect(hostMatcher("srv_1")({ id: "srv_1", label: "home" })).toBe(true);
    expect(hostMatcher("work-*")({ id: "x", label: "home" })).toBe(false);
  });
});

describe("classification", () => {
  const categories = [
    { id: "work", name: "公司", emoji: "🏢", color: "blue" as const },
    { id: "fun", name: "兴趣", emoji: "🌱", color: "green" as const },
  ];
  const facts = { key: "git:github.com/ada/toy", remote: "github.com/ada/toy", paths: ["/Users/ada/Work/toy"], hosts: [{ id: "h", label: "work-mbp" }] };
  it("uses the first matching rule in order", () => {
    const classify = createClassifier({
      categories,
      manual: {},
      rules: [
        { id: "r1", kind: "remote", pattern: "github.com/ada", categoryId: "fun" },
        { id: "r2", kind: "path", pattern: "~/Work", categoryId: "work" },
      ],
    });
    expect(classify(facts)).toEqual({ categoryId: "fun", via: "rule", ruleId: "r1" });
  });
  it("lets a manual choice win and ignores deleted categories", () => {
    const classify = createClassifier({
      categories,
      manual: { [facts.key]: "work", other: "gone" },
      rules: [{ id: "r1", kind: "remote", pattern: "github.com/ada", categoryId: "fun" }],
    });
    expect(classify(facts)).toEqual({ categoryId: "work", via: "manual" });
    expect(createClassifier({ categories, manual: { [facts.key]: "gone" }, rules: [] })(facts)).toEqual({ categoryId: null, via: null });
  });
  it("matches host rules", () => {
    const classify = createClassifier({ categories, manual: {}, rules: [{ id: "r", kind: "host", pattern: "work-*", categoryId: "work" }] });
    expect(classify(facts).categoryId).toBe("work");
  });
});

function raw(id: string, extra: Partial<RawWorkspace> = {}): RawWorkspace {
  return {
    id,
    name: id,
    projectId: "p",
    projectDisplayName: "api",
    projectRootPath: "/Users/ada/Work/api",
    projectKind: "git",
    workspaceKind: "local_checkout",
    status: "done",
    activityAt: "2026-12-01T00:00:00Z",
    gitRuntime: { remoteUrl: "git@github.com:acme/api.git", currentBranch: "main" },
    ...extra,
  };
}

describe("assemble", () => {
  const hosts = new Map([
    ["h1", { id: "h1", label: "mbp" }],
    ["h2", { id: "h2", label: "linux" }],
  ]);
  it("merges one remote across machines and worktrees, hides placeholders and background workspaces", () => {
    const { items, projects } = assemble(
      [
        { hostId: "h1", workspace: raw("a") },
        { hostId: "h1", workspace: raw("b", { workspaceKind: "worktree", gitRuntime: { remoteUrl: "https://github.com/acme/api", currentBranch: "feat" } }) },
        { hostId: "h2", workspace: raw("c", { projectRootPath: "/home/ada/src/api", activityAt: "2026-12-03T00:00:00Z", projectDisplayName: "api-linux" }) },
        { hostId: "h2", workspace: raw("d", { workspaceDirectory: "/Users/x/.paseo/plugin-data/remote-hand/workspaces/abc/p" }) },
        { hostId: "h2", workspace: raw("e", { background: true }) },
        { hostId: "h2", workspace: raw("f") },
      ],
      hosts,
      { categories: [{ id: "work", name: "公司", emoji: "", color: "gray" }], manual: {}, rules: [{ id: "r", kind: "path", pattern: "~/Work", categoryId: "work" }] },
      new Set(["h2:f"]),
    );
    expect(items.map((item) => item.key).sort()).toEqual(["h1:a", "h1:b", "h2:c"]);
    expect(projects.size).toBe(1);
    const project = projects.get("git:github.com/acme/api")!;
    expect(project.name).toBe("api");
    expect(project.facts.hosts.map((host) => host.id).sort()).toEqual(["h1", "h2"]);
    expect(items.every((item) => item.categoryId === "work")).toBe(true);
    expect(items.find((item) => item.key === "h1:b")!.worktree).toBe(true);
  });
  const emptyLibrary = { categories: [], manual: {}, rules: [] };
  it("keeps an empty checkout on a second machine without adding a workspace or exposing Remote Hand internals", () => {
    const open = raw("a");
    const api = {
      projectId: "p",
      projectDisplayName: "api",
      projectRootPath: "/home/ada/api",
      projectKind: "git" as const,
      projectKey: "remote:github.com/acme/api",
    };
    const { items, projects, emptyProjects } = assemble(
      [{ hostId: "h1", workspace: open }], hosts, emptyLibrary, new Set(),
      [
        { hostId: "h1", project: api },
        { hostId: "h2", project: api },
        { hostId: "h2", project: { ...api, projectId: "mirror", projectRootPath: "/home/.paseo/plugin-data/remote-hand/mirrors/device/api/session" } },
      ],
    );
    expect([...projects.keys()]).toEqual(["git:github.com/acme/api"]);
    expect(items.map(({ key }) => key)).toEqual(["h1:a"]);
    expect(emptyProjects).toEqual([{ hostId: "h2", projectId: "p", projectKey: "git:github.com/acme/api", categoryId: UNCATEGORIZED }]);
  });
  it.each(["github.com", "ssh.github.com:443"])("keeps the key and manual category after a subdirectory gains a workspace (%s)", (host) => {
    const key = "git:github.com/acme/api";
    const project = {
      projectId: "package-app", projectKey: `remote:${host}/acme/api#subdir:packages/app`, projectKind: "git" as const,
      projectDisplayName: "app", projectRootPath: "/code/api/packages/app",
    };
    const lib = { ...emptyLibrary, categories: [{ id: "mine", name: "Mine", emoji: "", color: "gray" as const }], manual: { [key]: "mine" } };
    const catalog = [{ hostId: "h1", project }];
    const before = assemble([], hosts, lib, new Set(), catalog);
    const after = assemble([{ hostId: "h1", workspace: raw("w", {
      ...project, gitRuntime: { remoteUrl: `ssh://git@${host}/Acme/api.git` },
    }) }], hosts, lib, new Set(), catalog);
    expect(before.emptyProjects).toEqual([{ hostId: "h1", projectId: project.projectId, projectKey: key, categoryId: "mine" }]);
    expect(after.emptyProjects).toEqual([]);
    expect(after.items).toMatchObject([{ projectId: project.projectId, projectKey: key, categoryId: "mine" }]);
  });

  it.each([["host", "linux"], ["path", "/home/ada"]] as const)("only uses an empty checkout for %s rules when the entire group is empty", (kind, pattern) => {
    const workspaces = [{ hostId: "h1", workspace: raw("w") }];
    const catalog = [{ hostId: "h2", project: {
      projectId: "other", projectDisplayName: "aaa", projectRootPath: "/home/ada/aaa", projectKind: "git" as const,
      projectKey: "remote:github.com/acme/api",
    } }];
    const lib = {
      categories: [{ id: "private", name: "Private", emoji: "", color: "gray" as const }], manual: {},
      rules: [{ id: "r", kind, pattern, categoryId: "private" }],
    };
    const active = assemble(workspaces, hosts, lib);
    const shown = assemble(workspaces, hosts, lib, new Set(), catalog);
    const onlyEmpty = assemble([], hosts, lib, new Set(), catalog);
    expect(shown.items).toEqual(active.items);
    const [project] = shown.projects.values();
    expect(project.facts).toEqual([...active.projects.values()][0].facts);
    expect(project.hosts).toEqual([...hosts.values()]);
    expect(shown.emptyProjects).toMatchObject([{ hostId: "h2", categoryId: UNCATEGORIZED }]);
    expect([...onlyEmpty.projects.values()]).toMatchObject([{ name: "aaa", classification: { categoryId: "private" } }]);
  });

  const missingRemote = raw("old-worktree", {
    workspaceKind: "worktree", projectRootPath: "/wt/old", gitRuntime: null,
    project: { checkout: { mainRepoRoot: "/src/HiHobby" } },
  });
  const checkout = raw("dev", { projectRootPath: "/src/HiHobby" });
  it("joins a remote-less worktree to the unique remote for its host and main root, regardless of list order", () => {
    for (const order of [[missingRemote, checkout], [checkout, missingRemote]]) {
      const { items, projects } = assemble(order.map(workspace => ({ hostId: "h1", workspace })), hosts, emptyLibrary);
      expect([...projects.values()]).toMatchObject([{ name: "HiHobby", facts: { remote: "github.com/acme/api" } }]);
      expect(items.map(item => item.projectKey)).toEqual(Array(2).fill("git:github.com/acme/api"));
    }
  });
  it("does not infer a remote from another host, a same-named directory, or a root with conflicting remotes", () => {
    const local = { hostId: "h1", workspace: missingRemote };
    const candidates = [
      [{ hostId: "h2", workspace: checkout }],
      [{ hostId: "h1", workspace: { ...checkout, projectRootPath: "/elsewhere/HiHobby" } }],
      [checkout, raw("fork", { projectRootPath: "/src/HiHobby", gitRuntime: { remoteUrl: "git@github.com:fork/api" } }), { ...checkout, id: "dev2" }]
        .map(workspace => ({ hostId: "h1", workspace })),
    ];
    for (const others of candidates) {
      const { items } = assemble([local, ...others], hosts, emptyLibrary);
      expect(items[0].projectKey).toBe("local:h1:/src/HiHobby");
    }
  });
  const today = (hour: number) => new Date(2026, 11, 5, hour).toISOString();
  it("keeps the main repository directory name when activity moves between worktrees", () => {
    const group = (name: string, hour: number) => ({
      hostId: "h1",
      workspace: raw(name, {
        workspaceKind: "worktree", projectRootPath: `/src/HiHobby-wt/${name}`, projectDisplayName: name,
        project: { checkout: { mainRepoRoot: "/src/HiHobby" } }, activityAt: today(hour),
      }),
    });
    for (const [a, b] of [[8, 9], [10, 9]]) {
      const { projects, items } = assemble([group("main-shell", a), group("settings", b)], hosts, { categories: [], manual: {}, rules: [] });
      expect([...projects.values()]).toMatchObject([{ name: "HiHobby", time: Date.parse(today(Math.max(a, b))) }]);
      expect(items.map(item => item.projectName)).toEqual(["HiHobby", "HiHobby"]);
    }
  });
  const createdAt = "2026-10-27T09:06:51.664Z";
  function recentToday(...workspaces: RawWorkspace[]) {
    const { items } = assemble(
      workspaces.map(workspace => ({ hostId: "h1", workspace })), hosts, { categories: [], manual: {}, rules: [] },
    );
    const { recent } = sidebarSections({
      items, levels: [], hidden: { categories: [], hosts: [], projects: [] },
      now: Date.parse(today(12)), recent: { window: "today", limit: 5 },
    });
    return { items, recent };
  }
  it("keeps an inactive workspace at its creation time across reconnects", () => {
    for (const statusEnteredAt of [today(8), today(10)]) {
      const { items, recent } = recentToday(raw("old", { createdAt, activityAt: null, lastUserMessageAt: null, statusEnteredAt }));
      expect(items[0]).toMatchObject({ time: Date.parse(createdAt), status: "done", categoryId: UNCATEGORIZED });
      expect(recent).toEqual([]);
    }
  });
  it("sorts today's workspaces by the later of activity and user messages", () => {
    const common = { createdAt, statusEnteredAt: today(11) };
    const { recent } = recentToday(
      raw("activity", { ...common, activityAt: today(9), lastUserMessageAt: today(8) }),
      raw("message", { ...common, activityAt: today(7), lastUserMessageAt: today(10) }),
      raw("message-only", { ...common, activityAt: null, lastUserMessageAt: today(6) }),
      raw("activity-only", { ...common, activityAt: today(7), lastUserMessageAt: null }),
    );
    expect(recent.map(({ workspaceId, time }) => [workspaceId, time])).toEqual([
      ["message", Date.parse(today(10))], ["activity", Date.parse(today(9))],
      ["activity-only", Date.parse(today(7))], ["message-only", Date.parse(today(6))],
    ]);
  });
});

describe("tree", () => {
  const items = [
    item("h1:a", { projectKey: "p1", time: 100 }),
    item("h1:b", { projectKey: "p2", time: 300, status: "needs_input" }),
    item("h2:c", { projectKey: "p1", time: 200, status: "running" }),
    item("h2:d", { projectKey: "p1", time: 50, pinned: true }),
  ];
  it("keeps machines in their configured order even as their projects reorder by activity", () => {
    const options = { groupOrder: { host: ["h2", "h1"] } };
    const tree = buildTree(items, ["host", "project"], options);
    expect(tree.map((node) => node.kind === "group" && node.value)).toEqual(["h2", "h1"]);
    const h1 = tree[1];
    if (h1.kind !== "group") throw new Error();
    expect(h1.children.map((node) => node.kind === "group" && node.value)).toEqual(["p2", "p1"]);
    expect(h1.status).toBe("needs_input");
    expect(h1.count).toBe(2);
    const reordered = buildTree(items.map((entry) => entry.key === "h1:a" ? { ...entry, time: 400 } : entry), ["host", "project"], options);
    expect(reordered).toMatchObject([{ value: "h2" }, { value: "h1", children: [{ value: "p1" }, { value: "p2" }] }]);
  });
  it("puts pinned workspaces first in their parent", () => {
    const tree = buildTree(items, ["host"]);
    const h2 = tree.find((node) => node.kind === "group" && node.value === "h2");
    if (!h2 || h2.kind !== "group") throw new Error();
    expect(h2.children.map((node) => node.kind === "item" && node.item.key)).toEqual(["h2:d", "h2:c"]);
  });
  it("records each group's ancestors and finds the groups holding a workspace", () => {
    const tree = buildTree(items, ["host", "project"]);
    const h2 = tree.find((node) => node.kind === "group" && node.value === "h2");
    if (!h2 || h2.kind !== "group") throw new Error();
    const project = h2.children[0];
    if (project.kind !== "group") throw new Error();
    expect(project.scope).toEqual({ host: "h2", project: "p1" });
    expect([...groupsHolding(tree, "h2:c")].sort()).toEqual(["/host:h2", "/host:h2/project:p1"]);
    expect(groupsHolding(tree, null).size).toBe(0);
  });
  it("hides children of collapsed groups", () => {
    const tree = buildTree(items, ["host", "project"]);
    const rows = flatten(tree, new Set(["/host:h1"]), new Set(), Number.POSITIVE_INFINITY);
    expect(rows.filter((row) => row.kind === "item").map((row) => row.kind === "item" && row.item.key)).toEqual(["h2:d", "h2:c"]);
  });
  it("lists the first workspaces of a large group and toggles the rest with a more row", () => {
    const many = [1, 2, 3, 4].map((n) => item(`h1:w${n}`, { projectKey: "p1", time: 100 - n }));
    const tree = buildTree(many, ["project"]);
    const keys = (rows: ReturnType<typeof flatten>) => rows.flatMap((row) => (row.kind === "item" ? [row.item.key] : []));
    const limited = flatten(tree, new Set(), new Set(), 2);
    expect(keys(limited)).toEqual(["h1:w1", "h1:w2"]);
    expect(limited.at(-1)).toMatchObject({ kind: "more", groupId: "/project:p1", total: 4, expanded: false });
    const open = flatten(tree, new Set(), new Set(["/project:p1"]), 2);
    expect(keys(open)).toEqual(["h1:w1", "h1:w2", "h1:w3", "h1:w4"]);
    expect(open.at(-1)).toMatchObject({ kind: "more", expanded: true });
  });
});

describe("settings", () => {
  it("parses empty documents to complete defaults", () => {
    expect(library.schema.parse({})).toEqual({ categories: [], rules: [], manual: {} });
    expect(view.schema.parse({})).toEqual({
      preset: "host-project",
      showAllProjects: false,
      hidden: { categories: [], hosts: [], projects: [] },
      collapsed: [],
      collapsedBlocks: [],
    });
  });
  it("keeps existing Polish preferences and fills in the sidebar defaults without a version bump", () => {
    const stored = { style: "notes", replyAccent: "custom", customAccent: "#123456", mergeTools: true, turnFold: "final" };
    const parsed = preferences.schema.parse(stored);
    expect(parsed).toMatchObject(stored);
    expect(parsed.sidebar).toEqual({
      recentWindow: "24h",
      recentLimit: 5,
      fields: { project: true, host: true, branch: true, path: false, time: true },
      statusIcons: ["needs_input", "attention", "failed", "running"],
    });
    expect(preferences.version).toBe(2);
  });
});
