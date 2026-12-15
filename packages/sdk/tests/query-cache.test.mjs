// TKM-436: the cache behind useQuery, useMutation and useAction. The routing
// host is a small stand-in for the runtime (see ROUTING.md); the last tests run
// the same cache over the real client and message transport.
import { test, expect } from "bun:test";
import { TokamaqClient, InProcessTransport, createApi, published } from "../src/index.ts";
import { QueryCache, RouteUnavailable, clientRouter } from "../src/query-cache.ts";

const names = [
  "threads:get",
  "threads:open",
  "threads:archive",
  "checkouts:list",
  "checkouts:rename",
  "checkouts:attach",
  "replies:current",
];
const kinds = {
  "threads:archive": "mutation",
  "checkouts:rename": "mutation",
  "checkouts:attach": "action",
};
const placements = {
  "threads:get": "server",
  "threads:open": "server",
  "threads:archive": "server",
  "checkouts:list": "runner",
  "checkouts:rename": "runner",
  "checkouts:attach": "runner",
  "replies:current": "server",
};
const api = createApi(undefined, names, kinds, undefined, placements);

function host({ runner = "mac" } = {}) {
  const state = { identity: { workspace: "acme", member: "alice" }, runner, build: "build-1" };
  const subscriptions = [];
  const mutations = [];
  const actions = [];
  const listeners = new Set();
  const router = {
    identity: () => state.identity,
    resolve({ placement, on }) {
      if (placement !== "runner") {
        if (on !== undefined) throw new RouteUnavailable("A server function takes no Runner target");
        return { target: "server", build: state.build, via: "workspace" };
      }
      const machine = on === undefined || on === "caller" ? state.runner : on;
      if (!machine) throw new RouteUnavailable("No Runner on this device");
      return {
        target: `runner:${machine}`,
        build: state.build,
        via: machine === state.runner ? "local" : "relay",
      };
    },
    subscribe(route, name, args, emit) {
      const subscription = { route, name, args, emit, stopped: false };
      subscriptions.push(subscription);
      return () => {
        subscription.stopped = true;
      };
    },
    mutation: (route, name, args) =>
      new Promise((resolve, reject) => mutations.push({ route, name, args, resolve, reject })),
    action: async (route, name, args, signal) => {
      actions.push({ route, name, args, signal });
      return { attached: route.target };
    },
    watch(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    router,
    state,
    subscriptions,
    mutations,
    actions,
    live: () => subscriptions.filter((subscription) => !subscription.stopped),
    change: (change) => listeners.forEach((listener) => listener(change)),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("readers of one key share a subscription, and a reopened thread shows its own cached result", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const first = cache.acquire(api.threads.get, { id: "a" });
  // Key order and object identity do not make a second query.
  const second = cache.acquire(api.threads.get, JSON.parse('{"id":"a"}'));
  expect(second.key).toBe(first.key);
  expect(runtime.subscriptions).toHaveLength(1);
  expect(first.snapshot()).toMatchObject({ value: undefined, loading: true, stale: false });

  let seen = 0;
  second.listen(() => seen++);
  runtime.subscriptions[0].emit({ value: { id: "a", title: "Alpha" } });
  expect(first.snapshot()).toMatchObject({
    value: { id: "a", title: "Alpha" },
    loading: false,
    stale: false,
  });
  expect(seen).toBe(1);

  first.release();
  expect(runtime.live()).toHaveLength(1);
  second.release();
  second.release();
  expect(runtime.live()).toHaveLength(0);

  // B never borrows A's rows.
  const other = cache.acquire(api.threads.get, { id: "b" });
  expect(other.snapshot()).toMatchObject({ value: undefined, loading: true });
  other.release();

  // A again: its own last answer at once, marked as not yet confirmed.
  const again = cache.acquire(api.threads.get, { id: "a" });
  expect(again.snapshot()).toMatchObject({
    value: { id: "a", title: "Alpha" },
    loading: false,
    refreshing: true,
    stale: true,
  });
  runtime.subscriptions.at(-1).emit({ value: { id: "a", title: "Alpha 2" } });
  expect(again.snapshot()).toMatchObject({
    value: { id: "a", title: "Alpha 2" },
    refreshing: false,
    stale: false,
  });

  // A reply for a released subscription never reaches a reader.
  runtime.subscriptions[0].emit({ value: { id: "a", title: "late" } });
  expect(again.snapshot().value).toEqual({ id: "a", title: "Alpha 2" });
  again.release();
});

test("null is an answer, not a pending request", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const lease = cache.acquire(api.threads.get, { id: "gone" });
  runtime.subscriptions[0].emit({ value: null });
  expect(lease.snapshot()).toMatchObject({ value: null, loading: false, error: undefined });
});

test("the key holds the resolved target, the build and the identity", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const local = cache.key(api.checkouts.list, {});
  // The host resolves "this device" before the cache is consulted.
  expect(cache.key(api.checkouts.list, {}, "caller")).toBe(local);
  expect(cache.key(api.checkouts.list, {}, "mac")).toBe(local);
  expect(cache.key(api.checkouts.list, {}, "studio")).not.toBe(local);
  expect(() => cache.key(api.threads.open, {}, "studio")).toThrow("takes no Runner target");

  runtime.state.build = "build-2";
  expect(cache.key(api.checkouts.list, {})).not.toBe(local);
  runtime.state.build = "build-1";
  runtime.state.identity = { workspace: "home", member: "alice" };
  expect(cache.key(api.checkouts.list, {})).not.toBe(local);
  runtime.state.identity = null;
  expect(() => cache.key(api.checkouts.list, {})).toThrow("Not signed in");

  // A browser with no Runner cannot reach the local one.
  const browser = host({ runner: null });
  expect(() => new QueryCache(browser.router).key(api.checkouts.list, {})).toThrow(RouteUnavailable);
});

test("choosing another machine keeps the two machines' results apart and drops late replies", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const mac = cache.acquire(api.checkouts.list, {}, "mac");
  runtime.subscriptions[0].emit({ value: [{ root: "/mac/app" }] });
  const studio = cache.acquire(api.checkouts.list, {}, "studio");
  expect(runtime.subscriptions[1].route).toMatchObject({ target: "runner:studio", via: "relay" });
  expect(studio.snapshot().value).toBeUndefined();
  mac.release();
  runtime.subscriptions[0].emit({ value: [{ root: "/mac/late" }] });
  runtime.subscriptions[1].emit({ value: [{ root: "/studio/app" }] });
  expect(studio.snapshot().value).toEqual([{ root: "/studio/app" }]);
  expect(cache.peek(mac.key).value).toEqual([{ root: "/mac/app" }]);
});

test("a change of identity clears protected results before any reader runs again", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const shown = cache.acquire(api.threads.open, {});
  const closed = cache.acquire(api.threads.get, { id: "a" });
  runtime.subscriptions[0].emit({ value: [{ id: "a" }] });
  runtime.subscriptions[1].emit({ value: { id: "a", title: "Private" } });
  closed.release();
  expect(cache.peek(closed.key).value).toEqual({ id: "a", title: "Private" });

  let looked = 0;
  cache.watch(() => {
    looked++;
    // Readers are told to look again only after the old values are gone.
    expect(shown.snapshot().value).toBeUndefined();
  });
  runtime.state.identity = { workspace: "acme", member: "bob" };
  runtime.change({ type: "identity" });
  expect(looked).toBe(1);
  expect(shown.snapshot().value).toBeUndefined();
  expect(cache.peek(closed.key).value).toBeUndefined();
  expect(runtime.live()).toHaveLength(0);
  runtime.subscriptions[0].emit({ value: [{ id: "a" }] });
  expect(shown.snapshot().value).toBeUndefined();

  // Bob's reader of the same function starts from nothing.
  const bob = cache.acquire(api.threads.open, {});
  expect(bob.key).not.toBe(shown.key);
  expect(bob.snapshot()).toMatchObject({ value: undefined, loading: true });
  shown.release();
});

test("signing in again as the same member resubscribes without the old rows", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const lease = cache.acquire(api.threads.open, {});
  runtime.subscriptions[0].emit({ value: [{ id: "a" }] });
  runtime.change({ type: "identity" });
  expect(lease.snapshot()).toMatchObject({ value: undefined, loading: true });
  expect(runtime.live()).toHaveLength(1);
  runtime.subscriptions[1].emit({ value: [] });
  expect(lease.snapshot().value).toEqual([]);
});

test("lost access clears the value; a lost connection keeps it and marks it stale", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const thread = cache.acquire(api.threads.get, { id: "a" });
  const checkouts = cache.acquire(api.checkouts.list, {}, "studio");
  runtime.subscriptions[0].emit({ value: { id: "a" } });
  runtime.subscriptions[1].emit({ value: [{ root: "/studio/app" }] });

  // The function answers with a failure on its rerun: no longer readable.
  runtime.subscriptions[0].emit({ error: new Error("forbidden") });
  expect(thread.snapshot()).toMatchObject({ value: undefined, loading: false });
  expect(thread.snapshot().error.message).toBe("forbidden");
  runtime.subscriptions[0].emit({ value: { id: "a" } });
  expect(thread.snapshot()).toMatchObject({ value: { id: "a" }, error: undefined });

  // The relay to the other machine fails: nothing new was said about the data.
  runtime.subscriptions[1].emit({ error: new Error("machine offline"), terminal: true, lost: true });
  expect(checkouts.snapshot()).toMatchObject({ value: [{ root: "/studio/app" }], stale: true });
  expect(checkouts.snapshot().error.message).toBe("machine offline");

  runtime.change({ type: "disconnected", target: "server" });
  expect(thread.snapshot()).toMatchObject({ value: { id: "a" }, stale: true, refreshing: false });

  runtime.change({ type: "reconnected" });
  expect(runtime.live()).toHaveLength(2);
  expect(thread.snapshot()).toMatchObject({ value: { id: "a" }, stale: true, refreshing: true });
  runtime.live()[0].emit({ value: { id: "a", title: "After" } });
  expect(thread.snapshot()).toMatchObject({
    value: { id: "a", title: "After" },
    stale: false,
    refreshing: false,
  });

  runtime.change({ type: "revoked", target: "runner:studio" });
  expect(checkouts.snapshot()).toMatchObject({ value: undefined, loading: true });
  expect(thread.snapshot().value).toEqual({ id: "a", title: "After" });
});

test("two pending archives: the accepted one stays archived and only the refused row returns", async () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const open = cache.acquire(api.threads.open, {});
  const [feed] = runtime.subscriptions;
  feed.emit({ value: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  const hide = (view, { id }) => view.update(api.threads.open, (rows) => rows.filter((row) => row.id !== id));

  const archiveA = cache.mutate(api.threads.archive, { id: "a" }, undefined, [hide]);
  const archiveB = cache.mutate(api.threads.archive, { id: "b" }, undefined, [hide]);
  expect(open.snapshot().value).toEqual([{ id: "c" }]);
  expect(runtime.mutations.map((call) => call.args)).toEqual([{ id: "a" }, { id: "b" }]);

  // A new confirmed list arrives while both are pending: both apply again.
  feed.emit({ value: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }] });
  expect(open.snapshot().value).toEqual([{ id: "c" }, { id: "d" }]);

  // B commits: its update precedes its reply.
  feed.emit({ value: [{ id: "a" }, { id: "c" }, { id: "d" }] });
  runtime.mutations[1].resolve(null);
  expect(await archiveB).toBeNull();
  expect(open.snapshot().value).toEqual([{ id: "c" }, { id: "d" }]);

  runtime.mutations[0].reject(new Error("forbidden"));
  await expect(archiveA).rejects.toThrow("forbidden");
  // A is still readable, so it returns. B is not resurrected.
  expect(open.snapshot().value).toEqual([{ id: "a" }, { id: "c" }, { id: "d" }]);
});

test("a prediction cannot reveal an uncached record, and a broken one sends nothing", async () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const thread = cache.acquire(api.threads.get, { id: "a" });
  const invent = (view) => view.update(api.threads.get, { id: "a" }, () => ({ id: "a", title: "guessed" }));
  const pending = cache.mutate(api.threads.archive, { id: "a" }, undefined, [invent]);
  expect(thread.snapshot()).toMatchObject({ value: undefined, loading: true });
  runtime.mutations[0].resolve(null);
  await pending;

  const broken = () => {
    throw new Error("bad prediction");
  };
  await expect(cache.mutate(api.threads.archive, { id: "a" }, undefined, [broken])).rejects.toThrow(
    "bad prediction",
  );
  expect(runtime.mutations).toHaveLength(1);
});

test("a prediction for a write on one Runner edits that Runner's result only", async () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  const mac = cache.acquire(api.checkouts.list, {});
  const studio = cache.acquire(api.checkouts.list, {}, "studio");
  runtime.subscriptions[0].emit({ value: [{ id: "1", label: "old" }] });
  runtime.subscriptions[1].emit({ value: [{ id: "1", label: "old" }] });
  const rename = (view, { id, label }) =>
    view.update(api.checkouts.list, {}, (rows) =>
      rows.map((row) => (row.id === id ? { ...row, label } : row)),
    );
  const pending = cache.mutate(api.checkouts.rename, { id: "1", label: "new" }, "studio", [rename]);
  expect(runtime.mutations[0].route).toMatchObject({ target: "runner:studio", via: "relay" });
  expect(studio.snapshot().value).toEqual([{ id: "1", label: "new" }]);
  expect(mac.snapshot().value).toEqual([{ id: "1", label: "old" }]);
  runtime.mutations[0].reject(new Error("machine offline"));
  await expect(pending).rejects.toThrow("machine offline");
  expect(studio.snapshot().value).toEqual([{ id: "1", label: "old" }]);
});

test("actions go to the selected machine", async () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router);
  expect(await cache.act(api.checkouts.attach, { root: "/app" }, "studio")).toEqual({
    attached: "runner:studio",
  });
  expect(runtime.actions[0]).toMatchObject({ name: "checkouts:attach", args: { root: "/app" } });
});

test("a published reply shows each word once on the Mac that produces it and on the phone", async () => {
  const kinds = { "replies:current": "query", "replies:local": "query" };
  const refs = createApi(
    "chat",
    Object.keys(kinds),
    kinds,
    {},
    {
      "replies:current": "server",
      "replies:local": "runner",
    },
  );
  const result = published(refs.replies.local, refs.replies.current);
  const reply = (text, version, key = "run-1") => ({
    value: { key, producer: "mac", writer: "chat/replies:" + key, version, value: text ? { text } : null },
  });
  const macShared = {},
    macLocal = {},
    phoneShared = {};
  const observer = (sink) => ({
    subscribe(_name, _args, emit) {
      sink.emit = emit;
      return () => {};
    },
  });
  const macClient = new TokamaqClient(observer(macShared), {
    runner: { ...observer(macLocal), device: async () => "mac" },
  });
  const macCache = new QueryCache(clientRouter(macClient));
  const args = { runId: "run-1" };
  const mac = macCache.acquire(result, args);
  expect(mac.key).not.toEqual(macCache.key(refs.replies.current, args));
  const phone = new QueryCache(clientRouter(new TokamaqClient(observer(phoneShared)))).acquire(result, args);
  expect(macLocal.emit).toBeUndefined();
  macShared.emit(reply("", 0));
  phoneShared.emit(reply("", 0));
  await Promise.resolve();

  macLocal.emit(reply("Hello", 1));
  expect(mac.snapshot()).toMatchObject({ value: { text: "Hello" }, unsynced: true });
  expect(phone.snapshot().value).toBeNull();

  macLocal.emit(reply("Hello world", 2));
  // The workspace accepts "Hello": the Mac must not step back to it.
  macShared.emit(reply("Hello", 1));
  phoneShared.emit(reply("Hello", 1));
  expect(mac.snapshot()).toMatchObject({ value: { text: "Hello world" }, unsynced: true });
  expect(phone.snapshot()).toMatchObject({ value: { text: "Hello" }, unsynced: false });

  const before = mac.snapshot().value;
  macLocal.emit({ value: null });
  expect(mac.snapshot().value).toBe(before);
  expect(mac.snapshot().publication).toBe("pending");
  macShared.emit(reply("Hello world", 2));
  expect(mac.snapshot().value).toBe(before);
  phoneShared.emit(reply("Hello world", 2));
  expect(mac.snapshot()).toMatchObject({ value: { text: "Hello world" }, unsynced: false });
  expect(phone.snapshot().value).toEqual({ text: "Hello world" });

  // A redelivered older batch after a retry changes nothing.
  macShared.emit(reply("Hello", 1));
  expect(mac.snapshot().value).toEqual({ text: "Hello world" });

  // Only the rejected writer loses its preview. A late value cannot revive it.
  macLocal.emit(reply("Hello world!", 3));
  expect(mac.snapshot().publication).toBe("pending");
  macLocal.emit({ error: new Error("publicationRejected") });
  macLocal.emit(reply("Hello world!!", 4));
  expect(mac.snapshot()).toMatchObject({
    value: { text: "Hello world" },
    unsynced: false,
    publication: "rejected",
  });
  expect(phone.snapshot().publication).toBe("accepted");

  // A new attempt has a new writer: old local output cannot cover it.
  macShared.emit(reply("Again", 1, "run-2"));
  expect(mac.snapshot()).toMatchObject({
    value: { text: "Again" },
    unsynced: false,
    publication: "accepted",
  });

  // The workspace refuses the reader: the local copy is hidden as well.
  macShared.emit({ value: null });
  expect(mac.snapshot().value).toBeNull();
});

test("a rejected preview cannot reappear on a new mount or one-shot read", async () => {
  const kinds = { "notes:shared": "query", "notes:local": "query" };
  const refs = createApi(
    "notes",
    Object.keys(kinds),
    kinds,
    {},
    {
      "notes:shared": "server",
      "notes:local": "runner",
    },
  );
  const result = published(refs.notes.local, refs.notes.shared);
  const base = { key: "attempt", producer: "mac", version: 1, value: "saved" };
  const preview = { ...base, writer: "notes/output:one", version: 2, value: "private" };
  let rejected = false;
  const client = new TokamaqClient(
    {
      query: async () => base,
      subscribe(_name, _args, emit) {
        emit({ value: base });
        return () => {};
      },
    },
    {
      runner: {
        device: async () => "mac",
        query: async () => {
          throw new Error("publicationRejected");
        },
        subscribe(_name, _args, emit) {
          emit(rejected ? { error: new Error("publicationRejected") } : { value: preview });
          return () => {};
        },
      },
    },
  );
  const cache = new QueryCache(clientRouter(client));
  const first = cache.acquire(result, {});
  await Promise.resolve();
  expect(first.snapshot()).toMatchObject({ value: "private", publication: "pending" });
  first.release();
  rejected = true;
  expect(cache.peek(first.key).value).toBeUndefined();
  const again = cache.acquire(result, {});
  await Promise.resolve();
  expect(again.snapshot()).toMatchObject({ value: "saved", publication: "rejected" });
  expect(await client.query(result, {})).toBe("saved");
  again.release();
  cache.dispose();
});

test("unmounted results are kept up to a bound, oldest dropped first", () => {
  const runtime = host();
  const cache = new QueryCache(runtime.router, { maxRetained: 2 });
  const keys = ["a", "b", "c"].map((id) => {
    const lease = cache.acquire(api.threads.get, { id });
    runtime.subscriptions.at(-1).emit({ value: { id } });
    lease.release();
    return lease.key;
  });
  expect(keys.map((key) => cache.peek(key).value)).toEqual([undefined, { id: "b" }, { id: "c" }]);
  // Nothing without an answer is kept.
  const pending = cache.acquire(api.threads.get, { id: "d" });
  pending.release();
  expect(cache.peek(keys[1]).value).toEqual({ id: "b" });
});

// The same cache over the real client and message transport.
function wire() {
  const sent = [];
  let deliver, close;
  const transport = new InProcessTransport({
    send: (request) => sent.push(request),
    listen(onEvent, onClose) {
      deliver = onEvent;
      close = onClose;
      return () => {};
    },
    close() {},
  });
  const cache = new QueryCache(clientRouter(new TokamaqClient(transport)));
  return { cache, sent, deliver: (event) => deliver(event), close: (error) => close(error) };
}

test("over the real transport: one subscribe frame per key, optimistic archive, unsubscribe on release", async () => {
  const { cache, sent, deliver } = wire();
  const open = cache.acquire(api.threads.open, {});
  const again = cache.acquire(api.threads.open, {});
  expect(sent).toEqual([{ type: "subscribe", id: 1, name: "threads:open", args: {} }]);
  deliver({ type: "subscription", id: 1, result: { Ok: [{ id: "a" }, { id: "b" }] } });

  const archive = cache.mutate(api.threads.archive, { id: "a" }, undefined, [
    (view, { id }) => view.update(api.threads.open, (rows) => rows.filter((row) => row.id !== id)),
  ]);
  expect(sent[1]).toEqual({ type: "mutation", id: 2, name: "threads:archive", args: { id: "a" } });
  expect(open.snapshot().value).toEqual([{ id: "b" }]);
  // The server sends affected subscription updates before the mutation response.
  deliver({ type: "subscription", id: 1, result: { Ok: [{ id: "b" }] } });
  deliver({ type: "response", id: 2, result: { Ok: null } });
  await archive;
  expect(open.snapshot().value).toEqual([{ id: "b" }]);

  open.release();
  expect(sent).toHaveLength(2);
  again.release();
  expect(sent[2]).toEqual({ type: "unsubscribe", id: 1 });
});

test("over the real transport: a function failure clears the value, a closed connection keeps it", async () => {
  const { cache, sent, deliver, close } = wire();
  const thread = cache.acquire(api.threads.get, { id: "a" });
  const open = cache.acquire(api.threads.open, {});
  deliver({ type: "subscription", id: 1, result: { Ok: { id: "a", title: "Alpha" } } });
  deliver({ type: "subscription", id: 2, result: { Ok: [{ id: "a" }] } });
  deliver({ type: "subscription", id: 1, result: { Err: "forbidden" } });
  expect(thread.snapshot().value).toBeUndefined();
  expect(thread.snapshot().error.message).toBe("forbidden");

  close(new Error("socket closed"));
  expect(open.snapshot()).toMatchObject({ value: [{ id: "a" }], stale: true });
  expect(open.snapshot().error.message).toBe("socket closed");

  expect(sent.filter((request) => request.type === "subscribe")).toHaveLength(2);
  await settle();
});

test("through the client: Runner targets, a missing local Runner, and a reset of protected values", async () => {
  const runnerSubscriptions = [];
  const runnerCalls = [];
  let reset;
  let epoch = 0;
  const transport = {
    query: async () => null,
    mutation: async () => null,
    subscribe: () => () => {},
    subscribeRunner(name, args, observer, on) {
      runnerSubscriptions.push({ name, args, observer, on });
      return () => {};
    },
    async runnerCall(kind, name, args, on) {
      runnerCalls.push({ kind, name, args, on });
      return null;
    },
    get cacheEpoch() {
      return epoch;
    },
    onCacheReset(listener) {
      reset = () => {
        epoch++;
        listener();
      };
      return () => {};
    },
  };
  const cache = new QueryCache(clientRouter(new TokamaqClient(transport)));

  const studio = cache.acquire(api.checkouts.list, {}, "studio");
  expect(runnerSubscriptions[0]).toMatchObject({ name: "checkouts:list", args: {}, on: "studio" });
  runnerSubscriptions[0].observer({ value: [{ root: "/studio/app" }] });
  expect(studio.snapshot().value).toEqual([{ root: "/studio/app" }]);
  await cache.mutate(api.checkouts.rename, { id: "1", label: "new" }, "studio");
  expect(runnerCalls).toEqual([
    { kind: "mutation", name: "checkouts:rename", args: { id: "1", label: "new" }, on: "studio" },
  ]);

  // This window has no Runner: the reader is told, and nothing falls back to the workspace.
  const local = cache.acquire(api.checkouts.list, {});
  expect(local.key).not.toBe(studio.key);
  expect(local.snapshot()).toMatchObject({ value: undefined, loading: false });
  expect(local.snapshot().error.message).toBe("Local Runner unavailable");
  expect(() => cache.key(api.threads.open, {}, "studio")).toThrow(RouteUnavailable);

  const before = cache.key(api.checkouts.list, {}, "studio");
  reset();
  expect(studio.snapshot().value).toBeUndefined();
  expect(cache.key(api.checkouts.list, {}, "studio")).not.toBe(before);
});
