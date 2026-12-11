import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDescriptorStore } from "../../client/sidebar/descriptors";

type Observer = { snapshot: (s: unknown) => void; update: (m: unknown) => void; error?: (e: unknown) => void };

function fakeHost() {
  const observers: Observer[] = [];
  const calls = { subscribe: 0, pages: [] as string[] };
  let failNext = 0;
  type Project = { projectId: string; projectDisplayName?: string };
  type Update = { kind: "upsert"; project: Project } | { kind: "remove"; projectId: string };
  let projectObserver: ((update: Update) => void) | undefined;
  const api = {
    projects: {
      list: vi.fn(async (): Promise<{ projects: Project[] }> => ({ projects: [{ projectId: "empty-project" }] })),
      subscribe: (handler: (update: Update) => void) => {
        projectObserver = handler;
        return () => { projectObserver = undefined; };
      },
    },
    workspaces: {
      list: vi.fn(async (options: { subscribe?: object; page?: { cursor?: string } }) => {
        if (options.subscribe) {
          calls.subscribe++;
          if (failNext > 0) {
            failNext--;
            throw new Error("down");
          }
          return {
            entries: [{ id: "w1" }],
            pageInfo: { hasMore: true, nextCursor: "c1", prevCursor: null },
            subscription: {
              subscribe: (observer: Observer) => {
                observers.push(observer);
                return () => {};
              },
              release: async () => {},
            },
          };
        }
        calls.pages.push(options.page?.cursor ?? "");
        return { entries: [{ id: "w2" }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
      }),
    },
  };
  return { api, observers, calls, projectUpdate: (update: Update) => projectObserver?.(update), failOnce: (count = 1) => (failNext = count) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("descriptor store", () => {
  it("loads every workspace page and the independent project directory", async () => {
    const host = fakeHost();
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.runAllTimersAsync();
    expect(store.entries().map((entry) => entry.workspace.id).sort()).toEqual(["w1", "w2"]);
    expect(store.projects().map((entry) => entry.project.projectId)).toEqual(["empty-project"]);
    expect(store.loaded("h1")).toBe(true);
    expect(host.calls.pages).toEqual(["c1"]);
    store.dispose();
  });

  it("retries only the catalog, retaining the last catalog and merging changes during the retry", async () => {
    const host = fakeHost();
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.advanceTimersByTimeAsync(0);
    const listing = host.api.projects.list;
    let finish!: (result: Awaited<ReturnType<typeof listing>>) => void;
    listing.mockRejectedValueOnce(new Error("unavailable")).mockRejectedValueOnce(new Error("busy"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    host.observers[0].error?.(new Error("reconnect"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.projects().map(({ project }) => project.projectId)).toEqual(["empty-project"]);
    expect(store.entries().map(({ workspace }) => workspace.id)).toEqual(["w1", "w2"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(listing).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    host.projectUpdate({ kind: "remove", projectId: "empty-project" });
    host.projectUpdate({ kind: "upsert", project: { projectId: "new", projectDisplayName: "current" } });
    finish({ projects: [{ projectId: "empty-project" }, { projectId: "new", projectDisplayName: "stale" }, { projectId: "other" }] });
    await vi.runAllTimersAsync();
    expect(store.projects().map(({ project }) => project)).toEqual([{ projectId: "new", projectDisplayName: "current" }, { projectId: "other" }]);
    expect(host.calls.subscribe).toBe(2);
    store.dispose();
  });

  it.each(["offline", "dispose"])("stops pending catalog retries and ignores late reads on %s", async (stop) => {
    const waiting = fakeHost();
    const reading = fakeHost();
    let finish!: (result: { projects: { projectId: string }[] }) => void;
    reading.api.projects.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    waiting.api.projects.list.mockRejectedValueOnce(new Error("unavailable"));
    const store = createDescriptorStore(id => (id === "waiting" ? waiting : reading).api as never);
    store.sync(["waiting", "reading"]);
    await vi.advanceTimersByTimeAsync(0);
    if (stop === "offline") store.sync([]); else store.dispose();
    const version = store.getVersion();
    finish({ projects: [{ projectId: "late" }] });
    await vi.runAllTimersAsync();
    expect(waiting.api.projects.list).toHaveBeenCalledTimes(1);
    expect(store.projects()).toEqual([]);
    expect(store.getVersion()).toBe(version);
    store.dispose();
  });

  it("applies upserts and removals", async () => {
    const host = fakeHost();
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.runAllTimersAsync();
    host.observers[0].update({ type: "workspace_update", payload: { kind: "upsert", workspace: { id: "w3" } } });
    host.observers[0].update({ type: "workspace_update", payload: { kind: "remove", id: "w1" } });
    expect(store.entries().map((entry) => entry.workspace.id).sort()).toEqual(["w2", "w3"]);
    store.dispose();
  });

  it("watches a host again after its subscription fails, while it is still wanted", async () => {
    const host = fakeHost();
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.runAllTimersAsync();
    expect(host.calls.subscribe).toBe(1);
    host.observers[0].error?.(new Error("connection switched"));
    expect(store.loaded("h1")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.calls.subscribe).toBe(2);
    expect(store.loaded("h1")).toBe(true);
    store.dispose();
  });

  it("retries a failed first load with growing waits and stops once the host is no longer wanted", async () => {
    const host = fakeHost();
    host.failOnce(2);
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls.subscribe).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.calls.subscribe).toBe(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(host.calls.subscribe).toBe(2);
    store.sync([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.calls.subscribe).toBe(2);
    store.dispose();
  });
});
