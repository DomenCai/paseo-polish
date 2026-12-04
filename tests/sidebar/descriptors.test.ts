import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDescriptorStore } from "../../client/sidebar/descriptors";

type Observer = { snapshot: (s: unknown) => void; update: (m: unknown) => void; error?: (e: unknown) => void };

function fakeHost() {
  const observers: Observer[] = [];
  const calls = { subscribe: 0, pages: [] as string[] };
  let failNext = 0;
  const api = {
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
  return { api, observers, calls, failOnce: (count = 1) => (failNext = count) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("descriptor store", () => {
  it("loads every page of a host", async () => {
    const host = fakeHost();
    const store = createDescriptorStore(() => host.api as never);
    store.sync(["h1"]);
    await vi.runAllTimersAsync();
    expect(store.entries().map((entry) => entry.workspace.id).sort()).toEqual(["w1", "w2"]);
    expect(store.loaded("h1")).toBe(true);
    expect(host.calls.pages).toEqual(["c1"]);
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
