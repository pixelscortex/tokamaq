import { expect, test, vi } from "vitest";
import type { JsonValue, SubscriptionEvent, WebSocketTransport } from "@tokamaq/sdk";
import { CachedTransport } from "../src/host/cached-transport";

type Ev = SubscriptionEvent<JsonValue>;

function fakeInner() {
  let pluginsListener: (n: { plugins: string[]; catalog: unknown }) => void = () => {};
  const subs: { name: string; emit: (e: Ev) => void; stopped: boolean }[] = [];
  const inner = {
    onPluginsChanged(l: typeof pluginsListener) {
      pluginsListener = l;
      return () => {};
    },
    subscribe(name: string, _args: JsonValue, observer: (e: Ev) => void) {
      const sub = { name, emit: observer, stopped: false };
      subs.push(sub);
      return () => {
        sub.stopped = true;
      };
    },
  } as unknown as WebSocketTransport;
  return {
    inner,
    subs,
    reload: (plugins: string[]) => pluginsListener({ plugins, catalog: { revision: "r2" } }),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("plugin reload opens a fresh upstream for affected live queries", async () => {
  const { inner, subs, reload } = fakeInner();
  const cached = new CachedTransport(inner);
  const oldObs = vi.fn();
  const stopOld = cached.subscribe("chat/threads:list", {}, oldObs);
  const other = vi.fn();
  cached.subscribe("code/files:tree", {}, other);
  subs[0]!.emit({ value: [1] });
  subs[1]!.emit({ value: "t" });

  reload(["chat"]);

  // Remounted consumer gets a new upstream, not the old one that skips unchanged snapshots.
  const fresh = vi.fn();
  cached.subscribe("chat/threads:list", {}, fresh);
  expect(subs).toHaveLength(3);
  await flush();
  expect(fresh).not.toHaveBeenCalled();
  subs[2]!.emit({ value: [1] });
  expect(fresh).toHaveBeenCalledWith({ value: [1] });

  // Unaffected query is still shared.
  const other2 = vi.fn();
  cached.subscribe("code/files:tree", {}, other2);
  expect(subs).toHaveLength(3);
  await flush();
  expect(other2).toHaveBeenCalledWith({ value: "t" });

  // Existing consumer keeps its live upstream; old emissions don't leak into the new entry.
  subs[0]!.emit({ value: [9] });
  expect(oldObs).toHaveBeenLastCalledWith({ value: [9] });
  expect(fresh).toHaveBeenCalledTimes(1);

  // Releasing the detached consumer tears down only the old upstream.
  stopOld();
  expect(subs[0]!.stopped).toBe(true);
  subs[0]!.emit({ value: [10] });
  expect(oldObs).toHaveBeenLastCalledWith({ value: [9] });
  expect(subs[2]!.stopped).toBe(false);
  const again = vi.fn();
  cached.subscribe("chat/threads:list", {}, again);
  expect(subs).toHaveLength(3);
  await flush();
  expect(again).toHaveBeenCalledWith({ value: [1] });
  cached.dispose();
});

test("closing the window stops both generations of a live subscription", () => {
  const { inner, subs, reload } = fakeInner();
  const cached = new CachedTransport(inner);
  cached.subscribe("chat/threads:list", {}, vi.fn());
  reload(["chat"]);
  cached.subscribe("chat/threads:list", {}, vi.fn());
  cached.dispose();
  expect(subs.map((sub) => sub.stopped)).toEqual([true, true]);
});
