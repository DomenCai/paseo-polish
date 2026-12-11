// Follows the full workspace list of every online host. The plugin's own workspace snapshots leave out the git
// remote and the activity time, which this sidebar needs to merge projects and sort by time.
import { getPaseoClient } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";

type Api = ReturnType<typeof getPaseoClient>;
export type Descriptor = Awaited<ReturnType<Api["workspaces"]["list"]>>["entries"][number];
type ProjectDescriptor = Awaited<ReturnType<Api["projects"]["list"]>>["projects"][number];

const PAGE = 200;
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

interface HostState {
  workspaces: Map<string, Descriptor>;
  projects: Map<string, ProjectDescriptor>;
  loaded: boolean;
  stop: () => void;
}

export function createDescriptorStore(connect: (hostId: string) => Api = getPaseoClient) {
  const hosts = new Map<string, HostState>();
  // Hosts the sidebar wants; one that fails is watched again after a wait while it is still wanted.
  const desired = new Set<string>();
  const failures = new Map<string, number>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let disposed = false;
  const notify = () => {
    version++;
    for (const listener of listeners) listener();
  };
  const current = (hostId: string, state: HostState) => !disposed && hosts.get(hostId) === state;

  function lose(hostId: string, state: HostState) {
    if (hosts.get(hostId) !== state) return;
    state.stop();
    hosts.delete(hostId);
    notify();
    if (disposed || !desired.has(hostId) || retries.has(hostId)) return;
    const attempt = failures.get(hostId) ?? 0;
    failures.set(hostId, attempt + 1);
    retries.set(
      hostId,
      setTimeout(() => {
        retries.delete(hostId);
        if (!disposed && desired.has(hostId) && !hosts.has(hostId)) watch(hostId, state.projects);
      }, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]),
    );
  }

  // A subscription covers the first page; later pages are read once and kept current by the same subscription's
  // upserts.
  async function loadRest(hostId: string, state: HostState, api: Api, cursor: string | null) {
    while (cursor && current(hostId, state)) {
      const page = await api.workspaces.list({ page: { limit: PAGE, cursor } });
      if (!current(hostId, state)) return;
      for (const workspace of page.entries) state.workspaces.set(workspace.id, workspace);
      notify();
      cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
    }
  }

  function watch(hostId: string, projects = new Map<string, ProjectDescriptor>()) {
    const state: HostState = { workspaces: new Map(), projects, loaded: false, stop: () => {} };
    hosts.set(hostId, state);
    let api: Api;
    try {
      api = connect(hostId);
    } catch {
      lose(hostId, state);
      return;
    }
    const replace = (entries: readonly Descriptor[], pageInfo: { hasMore: boolean; nextCursor: string | null }) => {
      state.workspaces = new Map(entries.map((workspace) => [workspace.id, workspace]));
      state.loaded = true;
      failures.delete(hostId);
      notify();
      if (pageInfo.hasMore) void loadRest(hostId, state, api, pageInfo.nextCursor).catch(() => {});
    };
    api.workspaces.list({ subscribe: {}, page: { limit: PAGE } }).then(
      (result) => {
        if (!current(hostId, state)) {
          void result.subscription.release();
          return;
        }
        replace(result.entries, result.pageInfo);
        const unobserve = result.subscription.subscribe({
          snapshot: (snapshot) => replace(snapshot.entries, snapshot.pageInfo),
          update: (message) => {
            if (message.type !== "workspace_update") return;
            if (message.payload.kind === "upsert") state.workspaces.set(message.payload.workspace.id, message.payload.workspace as Descriptor);
            else state.workspaces.delete(message.payload.id);
            notify();
          },
          // A dropped subscription, such as after the app switches connections, is opened again.
          error: () => lose(hostId, state),
        });
        // 项目目录独立于工作区；先接更新，避免首次读取覆盖期间收到的变更。
        let pending: Map<string, ProjectDescriptor | null> | null = null;
        const unobserveProjects = api.projects.subscribe((update) => {
          if (!current(hostId, state)) return;
          const id = update.kind === "upsert" ? update.project.projectId : update.projectId;
          const project = update.kind === "upsert" ? update.project : null;
          pending?.set(id, project);
          if (project) state.projects.set(id, project);
          else state.projects.delete(id);
          notify();
        });
        let attempt = 0;
        let retry: ReturnType<typeof setTimeout> | undefined;
        async function loadProjects() {
          const updates = new Map<string, ProjectDescriptor | null>();
          pending = updates;
          try {
            const { projects } = await api.projects.list();
            if (!current(hostId, state)) return;
            const catalog = new Map(projects.map((project) => [project.projectId, project]));
            for (const [id, project] of updates) {
              if (project) catalog.set(id, project);
              else catalog.delete(id);
            }
            state.projects = catalog;
            notify();
          } catch {
            if (current(hostId, state)) {
              retry = setTimeout(loadProjects, RETRY_DELAYS_MS[Math.min(attempt++, RETRY_DELAYS_MS.length - 1)]);
            }
          } finally {
            pending = null;
          }
        }
        void loadProjects();
        state.stop = () => {
          clearTimeout(retry);
          unobserve();
          unobserveProjects();
          void result.subscription.release();
        };
      },
      () => lose(hostId, state),
    );
  }

  return {
    // Watch exactly these hosts.
    sync(hostIds: readonly string[]) {
      if (disposed) return;
      desired.clear();
      for (const hostId of hostIds) desired.add(hostId);
      for (const [hostId, timer] of retries) {
        if (desired.has(hostId)) continue;
        clearTimeout(timer);
        retries.delete(hostId);
        failures.delete(hostId);
      }
      let changed = false;
      for (const [hostId, state] of hosts) {
        if (hostIds.includes(hostId)) continue;
        state.stop();
        hosts.delete(hostId);
        changed = true;
      }
      for (const hostId of hostIds) if (!hosts.has(hostId) && !retries.has(hostId)) watch(hostId);
      if (changed) notify();
    },
    entries(): { hostId: string; workspace: Descriptor }[] {
      const out: { hostId: string; workspace: Descriptor }[] = [];
      for (const [hostId, state] of hosts) for (const workspace of state.workspaces.values()) out.push({ hostId, workspace });
      return out;
    },
    projects(): { hostId: string; project: ProjectDescriptor }[] {
      return [...hosts].flatMap(([hostId, state]) => [...state.projects.values()].map((project) => ({ hostId, project })));
    },
    loaded: (hostId: string) => hosts.get(hostId)?.loaded ?? false,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
    dispose() {
      disposed = true;
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
      for (const state of hosts.values()) state.stop();
      hosts.clear();
      listeners.clear();
    },
  };
}

export type DescriptorStore = ReturnType<typeof createDescriptorStore>;

// Re-renders on every change and keeps the watched hosts equal to `hostIds`.
export function useDescriptors(store: DescriptorStore, hostIds: readonly string[]): number {
  const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const key = [...hostIds].sort().join("\n");
  useEffect(() => {
    store.sync(key ? key.split("\n") : []);
  }, [store, key]);
  return version;
}
