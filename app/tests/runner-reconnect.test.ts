import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { authCaller, functionName, TokamaqClient, type AuthContext } from "@tokamaq/sdk";
import { CachedTransport } from "../src/host/cached-transport";
import { runnerReconnect } from "../src/host/runner-reconnect";
import { QueryCache, clientRouter } from "../../packages/sdk/src/query-cache";

class Socket extends EventTarget {
  static last: Socket;
  readonly sent: Record<string, unknown>[] = [];
  readyState = 1;
  bufferedAmount = 0;
  constructor(public url: string) {
    super();
    Socket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  answer(id: unknown, value: unknown, type = "response") {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type, id, result: { Ok: value } }) }),
    );
  }
  close(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const auth = { user: { id: "alice", role: "member" }, device: { id: "mac" } };
function setup() {
  const first = new Socket("wss://server.test/w/project/ws");
  const lost = vi.fn();
  const link = runnerReconnect(
    first as unknown as WebSocket,
    "key",
    () => true,
    async (probe) => {
      const current = await probe.query(authCaller[functionName], {});
      return cached.matches(current as unknown as AuthContext);
    },
    lost,
  );
  const cached = new CachedTransport(link.transport, first.url);
  first.answer(first.sent[0]!.id, auth, "subscription");
  const client = new TokamaqClient(cached);
  return { first, lost, client, link, cached };
}

test("installing another plugin keeps Chat's live query, while a Chat rebuild invalidates it", () => {
  const { first, client, link, cached } = setup();
  cached.setBuild("one");
  const cache = new QueryCache(clientRouter(client));
  const list = { [functionName]: "chat/messages:list" };
  const held = cache.acquire(list, {});
  const subscription = first.sent.at(-1)!;
  first.answer(subscription.id, ["existing"], "subscription");
  const notify = (revision: string, plugin: string) =>
    first.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "pluginchanged",
          plugins: [plugin],
          catalog: { revision, paged: true },
        }),
      }),
    );
  notify("two", "postcard");
  expect(cached.cacheBuild()).toBe("two");
  expect(cache.key(list, {})).toBe(held.key);
  expect(held.snapshot().value).toEqual(["existing"]);
  expect(first.sent.at(-1)).toBe(subscription);
  first.answer(subscription.id, ["next"], "subscription");
  expect(held.snapshot().value).toEqual(["next"]);
  notify("three", "chat");
  expect(cache.key(list, {})).not.toBe(held.key);
  expect(held.snapshot().value).toBeUndefined();
  held.release();
  cache.dispose();
  cached.dispose();
  link.stop();
  link.transport.close();
});

test("a running Runner survives a 10s outage: restore only live reads, never an action or a mutation", async () => {
  const { first, lost, client, link, cached } = setup();
  const seen = vi.fn();
  const release = link.transport.subscribe("chat/messages:list", {}, seen);
  const dropped = link.transport.subscribe("chat/messages:old", {}, () => {});
  first.answer(first.sent[1]!.id, ["start"], "subscription");
  const action = link.transport.action("chat/messages:send", {});
  const mutation = link.transport.mutation("chat/messages:edit", {});
  first.close();
  await expect(action).rejects.toThrow("unknown");
  await expect(mutation).rejects.toThrow("unknown");
  await expect(link.transport.mutation("chat/messages:remove", {})).rejects.toThrow("disconnected");
  dropped();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(lost).not.toHaveBeenCalled();
  expect(client.cacheIdentity?.member).toBe("alice");
  const next = Socket.last;
  next.dispatchEvent(new Event("open"));
  expect(next.sent.map((frame) => frame.type)).toEqual(["query"]);
  next.answer(next.sent[0]!.id, auth);
  await vi.advanceTimersByTimeAsync(0);
  expect(next.sent.map((frame) => frame.name)).toEqual([
    authCaller[functionName],
    authCaller[functionName],
    "chat/messages:list",
  ]);
  next.answer(next.sent[2]!.id, ["start", "end"], "subscription");
  expect(seen.mock.calls).toEqual([[{ value: ["start"] }], [{ value: ["start", "end"] }]]);
  release();
  cached.dispose();
  link.stop();
  link.transport.close();
});

test.each(["account", "role", "device", "signout", "deadline"] as const)(
  "a changed %s retires rather than restoring private subscriptions",
  async (scenario) => {
    const { first, lost, link } = setup();
    link.transport.subscribe("chat/private:read", {}, () => {});
    first.close();
    await vi.advanceTimersByTimeAsync(250);
    const next = Socket.last;
    if (scenario === "signout") next.close(4001);
    else if (scenario === "deadline") await vi.advanceTimersByTimeAsync(45_000);
    else {
      next.dispatchEvent(new Event("open"));
      const changed = structuredClone(auth);
      if (scenario === "account") changed.user.id = "bob";
      if (scenario === "role") changed.user.role = "owner";
      if (scenario === "device") changed.device.id = "other";
      next.answer(next.sent[0]!.id, changed);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toHaveBeenCalledOnce();
    expect(next.sent.some((frame) => frame.name === "chat/private:read")).toBe(false);
    link.transport.close();
  },
);
