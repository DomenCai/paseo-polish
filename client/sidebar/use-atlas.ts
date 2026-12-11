// Everything the sidebar and the settings screen draw from: hosts, workspaces from every online host, projects
// merged by remote, and categories.
import { useAgents, useHosts, useProjects, useSettings, useWorkspaces, type ProjectRef, type WorkspaceRef } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { assemble, type Assembly, type HostInfo, type RawWorkspace } from "../../shared/sidebar/assemble";
import { REMOTE_HAND_SESSION_KEY } from "../../shared/sidebar/placeholder";
import { library, type Library } from "../../shared/sidebar/settings";
import { useDescriptors, type DescriptorStore } from "./descriptors";

const EMPTY_LIBRARY: Library = { categories: [], rules: [], manual: {} };

export interface HostSummary extends HostInfo {
  online: boolean;
  loaded: boolean;
}

export interface Atlas extends Assembly {
  hosts: HostSummary[];
  hostMap: Map<string, HostSummary>;
  refs: Map<string, WorkspaceRef>;
  // `${hostId}:${projectId}` → Paseo's project, for starting a workspace in it.
  projectRefs: Map<string, ProjectRef>;
  library: Library;
  librarySettings: ReturnType<typeof useSettings<typeof library.schema>>;
  // True until every online host has sent its first page.
  loading: boolean;
}

export function useAtlas(store: DescriptorStore, showAllProjects = false): Atlas {
  const hostList = useHosts();
  const online = useMemo(() => hostList.filter((host) => host.status === "online").map((host) => host.serverId), [hostList]);
  const version = useDescriptors(store, online);
  const refList = useWorkspaces();
  const projectRefList = useProjects();
  // remote-hand marks its agents; their workspaces on the brain are empty placeholders.
  const placeholderGroups = useAgents({
    where: (agent) => agent.metadata[REMOTE_HAND_SESSION_KEY] !== undefined,
    groupBy: (agent) => agent.workspace.key,
  });
  const librarySettings = useSettings(library);
  const libraryValues = librarySettings.status === "ready" ? librarySettings.values : EMPTY_LIBRARY;

  const hosts = useMemo<HostSummary[]>(
    () => hostList.map((host) => ({ id: host.serverId, label: host.label, online: host.status === "online", loaded: store.loaded(host.serverId) })),
    // `version` changes when a host finishes loading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostList, store, version],
  );
  const hostMap = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);

  const refs = useMemo(() => {
    const map = new Map<string, WorkspaceRef>();
    for (const ref of refList) map.set(`${ref.hostId}:${ref.id}`, ref);
    return map;
  }, [refList]);

  const projectRefs = useMemo(() => new Map(projectRefList.map((ref) => [`${ref.hostId}:${ref.id}`, ref])), [projectRefList]);

  const hidden = useMemo(() => {
    const byRefKey = new Map<string, string>();
    for (const [key, ref] of refs) byRefKey.set(ref.key, key);
    const keys = new Set<string>();
    for (const group of placeholderGroups) {
      const key = byRefKey.get(group.key);
      if (key) keys.add(key);
    }
    return keys;
  }, [refs, placeholderGroups]);

  const assembly = useMemo(
    () => assemble(store.entries(), hostMap, libraryValues, hidden, showAllProjects ? store.projects() : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, version, hostMap, libraryValues, hidden, showAllProjects],
  );

  return {
    ...assembly,
    hosts,
    hostMap,
    refs,
    projectRefs,
    library: libraryValues,
    librarySettings,
    loading: hosts.some((host) => host.online && !host.loaded),
  };
}
