// TKM-436: the hooks as a plugin view uses them, rendered into the DOM. The
// first tests run over the real client and message transport; the routed ones
// use a stand-in for the runtime's routing host.
import { expect, expectTypeOf, test } from "vitest";
import { createRenderEffect, createSignal, flush, For, Show } from "solid-js";
import { render } from "@solidjs/web";
import {
  createApi,
  InProcessTransport,
  TokamaqClient,
  type Event,
  type FunctionReference,
  type JsonValue,
  type MachineId,
  type Request,
} from "../../src/index";
import type { Visibility } from "../../src/visibility";
import {
  ClientContext,
  QueryCache,
  QueryCacheContext,
  RouteUnavailable,
  type QueryIdentity,
  type QueryResult,
  type QueryRouter,
  type Route,
  type RouteChange,
  type RoutedEvent,
} from "../../solid";
import { useAction, useMutation, useQuery } from "../../client";

type Thread = { id: string; title: string };
type Checkout = { root: string };
type Ref<K extends "query" | "mutation" | "action", A, R, P extends "server" | "runner"> = FunctionReference<
  K,
  A,
  R,
  Visibility,
  string,
  P
>;
const api = createApi<{
  threads: {
    get: Ref<"query", { id: string }, Thread | null, "server">;
    open: Ref<"query", Record<string, never>, Thread[], "server">;
    archive: Ref<"mutation", { id: string }, null, "server">;
  };
  checkouts: {
    list: Ref<"query", Record<string, never>, Checkout[], "runner">;
    find: Ref<"query", { threadId: string }, Checkout | null, "runner">;
    rename: Ref<"mutation", { root: string; label: string }, null, "runner">;
    attach: Ref<"action", { root: string }, { attached: string }, "runner">;
  };
}>(
  undefined,
  [
    "threads:get",
    "threads:open",
    "threads:archive",
    "checkouts:list",
    "checkouts:find",
    "checkouts:rename",
    "checkouts:attach",
  ],
  { "threads:archive": "mutation", "checkouts:rename": "mutation", "checkouts:attach": "action" },
  undefined,
  {
    "threads:get": "server",
    "threads:open": "server",
    "threads:archive": "server",
    "checkouts:list": "runner",
    "checkouts:find": "runner",
    "checkouts:rename": "runner",
    "checkouts:attach": "runner",
  },
);

function connect() {
  const sent: Request[] = [];
  let deliver!: (event: Event) => void;
  const client = new TokamaqClient(
    new InProcessTransport({
      send: (request) => void sent.push(request),
      listen(onEvent) {
        deliver = onEvent;
        return () => {};
      },
      close() {},
    }),
  );
  return {
    client,
    sent,
    answer(id: number, value: JsonValue) {
      deliver({ type: "subscription", id, result: { Ok: value } });
      flush();
    },
    respond(id: number, result: { Ok: JsonValue } | { Err: string }) {
      deliver({ type: "response", id, result });
    },
  };
}

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
};

test("open thread A, then B, then A: B never shows A's rows and A reopens from its own result", () => {
  const server = connect();
  const [threadId, setThreadId] = createSignal("a");
  const painted: string[] = [];
  let thread!: QueryResult<Thread | null>;
  function Panel() {
    thread = useQuery(api.threads.get, () => ({ id: threadId() }));
    // Every pairing of the open thread with the rows drawn under it.
    createRenderEffect(
      () => `${threadId()}:${thread()?.id ?? "-"}`,
      (pair) => void painted.push(pair),
    );
    return (
      <p>
        {threadId()}: {thread.loading ? "Loading" : (thread()?.title ?? "None")}
        {thread.refreshing ? " (refreshing)" : ""}
      </p>
    );
  }
  const root = document.createElement("div");
  const dispose = render(
    () => (
      <ClientContext value={server.client}>
        <Panel />
      </ClientContext>
    ),
    root,
  );
  flush();
  expect(root.textContent).toBe("a: Loading");
  expect(server.sent).toEqual([{ type: "subscribe", id: 1, name: "threads:get", args: { id: "a" } }]);
  server.answer(1, { id: "a", title: "Alpha" });
  expect(root.textContent).toBe("a: Alpha");
  expect(thread.stale).toBe(false);

  setThreadId("b");
  flush();
  expect(root.textContent).toBe("b: Loading");
  expect(server.sent.slice(1)).toEqual([
    { type: "unsubscribe", id: 1 },
    { type: "subscribe", id: 2, name: "threads:get", args: { id: "b" } },
  ]);
  server.answer(2, null);
  expect(root.textContent).toBe("b: None");
  expect(thread.loading).toBe(false);

  setThreadId("a");
  flush();
  expect(root.textContent).toBe("a: Alpha (refreshing)");
  expect(thread.stale).toBe(true);
  server.answer(3, { id: "a", title: "Alpha, renamed" });
  expect(root.textContent).toBe("a: Alpha, renamed");
  expect(thread.stale).toBe(false);

  expect(painted.every((pair) => pair.endsWith(":-") || pair[0] === pair.at(-1))).toBe(true);
  dispose();
  expect(server.sent.at(-1)).toEqual({ type: "unsubscribe", id: 3 });
});

test("two panels with the same query share one subscription until the last one closes", () => {
  const server = connect();
  const [panels, setPanels] = createSignal(["left", "right"]);
  function Panel(props: { name: string }) {
    const threads = useQuery(api.threads.open);
    return (
      <p>
        {props.name}:{threads()?.length ?? "?"}
      </p>
    );
  }
  const root = document.createElement("div");
  const dispose = render(
    () => (
      <ClientContext value={server.client}>
        <For each={panels()}>{(name) => <Panel name={name} />}</For>
      </ClientContext>
    ),
    root,
  );
  flush();
  expect(server.sent).toEqual([{ type: "subscribe", id: 1, name: "threads:open", args: {} }]);
  server.answer(1, [{ id: "a", title: "Alpha" }]);
  expect(root.textContent).toBe("left:1right:1");
  setPanels(["right"]);
  flush();
  expect(server.sent).toHaveLength(1);
  setPanels([]);
  flush();
  expect(server.sent[1]).toEqual({ type: "unsubscribe", id: 1 });
  dispose();
});

test("an optimistic archive hides the row at once and brings it back when the server refuses", async () => {
  const server = connect();
  let archive!: (id: string) => Promise<null>;
  function Inbox() {
    const threads = useQuery(api.threads.open);
    const remove = useMutation(api.threads.archive).optimistic((cache, { id }) => {
      cache.update(api.threads.open, (rows) => rows.filter((row) => row.id !== id));
    });
    archive = (id) => remove({ id });
    return (
      <section>
        <For each={threads() ?? []}>{(thread) => <span>{thread.title} </span>}</For>
        <Show when={remove.pending}>
          <i>saving </i>
        </Show>
        <Show when={remove.error}>{(error) => <b>{error().message}</b>}</Show>
      </section>
    );
  }
  const root = document.createElement("div");
  const dispose = render(
    () => (
      <ClientContext value={server.client}>
        <Inbox />
      </ClientContext>
    ),
    root,
  );
  flush();
  server.answer(1, [
    { id: "a", title: "Alpha" },
    { id: "b", title: "Beta" },
  ]);
  expect(root.textContent).toBe("Alpha Beta ");

  const refused = archive("a");
  const accepted = archive("b");
  flush();
  expect(root.textContent).toBe("saving ");
  expect(server.sent.slice(1)).toEqual([
    { type: "mutation", id: 2, name: "threads:archive", args: { id: "a" } },
    { type: "mutation", id: 3, name: "threads:archive", args: { id: "b" } },
  ]);

  // B commits: its subscription update precedes its response.
  server.answer(1, [{ id: "a", title: "Alpha" }]);
  server.respond(3, { Ok: null });
  await expect(accepted).resolves.toBeNull();
  flush();
  expect(root.textContent).toBe("saving ");

  server.respond(2, { Err: "You can no longer archive this thread" });
  await expect(refused).rejects.toThrow("You can no longer archive this thread");
  await settle();
  expect(root.textContent).toBe("Alpha You can no longer archive this thread");
  dispose();
});

function runtime() {
  const state: { identity: QueryIdentity | null; runner: string | null } = {
    identity: { workspace: "acme", member: "alice" },
    runner: "mac",
  };
  const subscriptions: { route: Route; name: string; emit(event: RoutedEvent): void; stopped: boolean }[] =
    [];
  const calls: { kind: string; route: Route; name: string; args: JsonValue }[] = [];
  const listeners = new Set<(change: RouteChange) => void>();
  const router: QueryRouter = {
    identity: () => state.identity,
    resolve({ placement, on }) {
      if (placement !== "runner") {
        if (on !== undefined) throw new RouteUnavailable("A server function takes no Runner target");
        return { target: "server", build: "1", via: "workspace" };
      }
      const machine = on === undefined || on === "caller" ? state.runner : on;
      if (!machine) throw new RouteUnavailable("No Runner on this device");
      return { target: `runner:${machine}`, build: "1", via: machine === state.runner ? "local" : "relay" };
    },
    subscribe(route, name, _args, emit) {
      const subscription = { route, name, emit, stopped: false };
      subscriptions.push(subscription);
      return () => void (subscription.stopped = true);
    },
    async mutation(route, name, args) {
      calls.push({ kind: "mutation", route, name, args });
      return null;
    },
    async action(route, name, args) {
      calls.push({ kind: "action", route, name, args });
      return { attached: route.target };
    },
    watch(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    state,
    router,
    subscriptions,
    calls,
    live: () => subscriptions.filter((subscription) => !subscription.stopped),
    emit(subscription: (typeof subscriptions)[number], event: RoutedEvent) {
      subscription.emit(event);
      flush();
    },
    change(change: RouteChange) {
      listeners.forEach((listener) => listener(change));
      flush();
    },
  };
}

test("a selected Runner is followed across machines, and its commands go to the same machine", async () => {
  const host = runtime();
  const cache = new QueryCache(host.router);
  const studio = "studio" as MachineId;
  const [machine, setMachine] = createSignal<MachineId | undefined>(undefined);
  let attach!: () => Promise<{ attached: string }>;
  let rename!: () => Promise<null>;
  function Checkouts() {
    const all = useQuery(api.checkouts.list, { on: machine });
    const binding = useQuery(api.checkouts.find, () => ({ threadId: "t1" }), { on: machine });
    const attachHere = useAction(api.checkouts.attach, { on: machine });
    const renameHere = useMutation(api.checkouts.rename, { on: machine });
    attach = () => attachHere({ root: "/app" });
    rename = () => renameHere({ root: "/app", label: "Main" });
    return (
      <p>
        {all.loading ? "Loading" : (all() ?? []).map((checkout) => checkout.root).join(",")}
        {binding() ? " bound" : ""}
        {all.stale ? " (offline)" : ""}
      </p>
    );
  }
  const root = document.createElement("div");
  const dispose = render(
    () => (
      <QueryCacheContext value={cache}>
        <Checkouts />
      </QueryCacheContext>
    ),
    root,
  );
  flush();
  // No `on`: the Runner on this device, reached without the network.
  expect(host.subscriptions.map((subscription) => subscription.route)).toEqual([
    { target: "runner:mac", build: "1", via: "local" },
    { target: "runner:mac", build: "1", via: "local" },
  ]);
  host.emit(host.subscriptions[0]!, { value: [{ root: "/mac/app" }] });
  host.emit(host.subscriptions[1]!, { value: { root: "/mac/app" } });
  expect(root.textContent).toBe("/mac/app bound");

  setMachine(studio);
  flush();
  expect(root.textContent).toBe("Loading");
  expect(host.live().map((subscription) => subscription.route.target)).toEqual([
    "runner:studio",
    "runner:studio",
  ]);
  // A late reply from the previous machine is dropped.
  host.emit(host.subscriptions[0]!, { value: [{ root: "/mac/late" }] });
  expect(root.textContent).toBe("Loading");
  host.emit(host.live()[0]!, { value: [{ root: "/studio/app" }] });
  expect(root.textContent).toBe("/studio/app");

  await expect(attach()).resolves.toEqual({ attached: "runner:studio" });
  await rename();
  expect(host.calls.map((call) => [call.kind, call.route.target, call.route.via])).toEqual([
    ["action", "runner:studio", "relay"],
    ["mutation", "runner:studio", "relay"],
  ]);

  // The other machine drops off: its last rows stay, marked.
  host.emit(host.live()[0]!, { error: new Error("machine offline"), terminal: true, lost: true });
  expect(root.textContent).toBe("/studio/app (offline)");
  dispose();
  cache.dispose();
});

test("switching Space clears the previous Space's rows from the screen", () => {
  const host = runtime();
  const cache = new QueryCache(host.router);
  let threads!: QueryResult<Thread[]>;
  function Projects() {
    threads = useQuery(api.threads.open);
    return (
      <p>
        {threads.loading
          ? "Loading"
          : (threads.error?.message ??
            threads()
              ?.map((thread) => thread.title)
              .join(","))}
      </p>
    );
  }
  const root = document.createElement("div");
  const dispose = render(
    () => (
      <QueryCacheContext value={cache}>
        <Projects />
      </QueryCacheContext>
    ),
    root,
  );
  flush();
  host.emit(host.subscriptions[0]!, { value: [{ id: "p", title: "Personal" }] });
  expect(root.textContent).toBe("Personal");

  host.state.identity = { workspace: "work", member: "alice" };
  host.change({ type: "identity" });
  expect(root.textContent).toBe("Loading");
  expect(host.live()).toHaveLength(1);
  host.emit(host.subscriptions[0]!, { value: [{ id: "p", title: "Personal, late" }] });
  expect(root.textContent).toBe("Loading");
  host.emit(host.live()[0]!, { value: [{ id: "w", title: "Work" }] });
  expect(root.textContent).toBe("Work");

  host.state.identity = null;
  host.change({ type: "identity" });
  expect(threads()).toBeUndefined();
  expect(root.textContent).toBe("Not signed in");
  expect(host.live()).toHaveLength(0);
  dispose();
  cache.dispose();
});

test("references decide which arguments and targets a hook accepts", () => {
  const mac = "mac" as MachineId;
  // Only checked by the compiler; hooks need a view to run in.
  const typed = () => {
    expectTypeOf(useQuery(api.threads.get, () => ({ id: "a" }))).toEqualTypeOf<QueryResult<Thread | null>>();
    expectTypeOf(useQuery(api.checkouts.list, { on: mac })()).toEqualTypeOf<Checkout[] | undefined>();
    expectTypeOf(useMutation(api.threads.archive)).parameters.toEqualTypeOf<[args: { id: string }]>();
    expectTypeOf(useAction(api.checkouts.attach, { on: "caller" })).returns.toEqualTypeOf<
      Promise<{ attached: string }>
    >();
    // @ts-expect-error a query with required arguments needs them
    useQuery(api.threads.get);
    // @ts-expect-error the argument shape comes from the reference
    useQuery(api.threads.get, () => ({ id: 1 }));
    // @ts-expect-error a server query cannot take a Runner target
    useQuery(api.threads.open, { on: mac });
    // @ts-expect-error a server mutation cannot take a Runner target
    useMutation(api.threads.archive, { on: mac });
    // @ts-expect-error a Runner function cannot be sent to the server
    useAction(api.checkouts.attach, { on: "server" });
    // @ts-expect-error a mutation reference is not a query
    useQuery(api.threads.archive, () => ({ id: "a" }));
    useMutation(api.threads.archive).optimistic((cache, args) => {
      expectTypeOf(args).toEqualTypeOf<{ id: string }>();
      cache.update(api.threads.open, (rows) => {
        expectTypeOf(rows).toEqualTypeOf<Thread[]>();
        return rows;
      });
      // @ts-expect-error a query with required arguments needs them here too
      cache.update(api.threads.get, (thread) => thread);
      cache.update(api.threads.get, { id: "a" }, (thread) => thread);
    });
  };
  expect(typed).toBeTypeOf("function");
});
