import { fail } from "../../sdk/src/functions.ts";
import { expect, test } from "bun:test";
import { createApi, InProcessTransport, published, TokamaqClient } from "../../sdk/src/index.ts";
import { LocalFunctions } from "../js/local.ts";
import { runnerDatabase, runnerLauncher } from "../js/runner.ts";

function routeAction(artifactCode) {
  return async (name) => {
    const id = name.split("/")[0];
    return {
      destination: "callerWindowRunner",
      note: { depth: 0, thread: null },
      artifact: { id, entryHash: "entry", codeHash: artifactCode(id) },
    };
  };
}

test("only a changed or removed local artifact retires its running worker", async () => {
  const artifact = (id, code) => ({
    plugin: { id },
    entries: { local: { entry: "entry", code: "code" } },
    hashes: { entry: "entry", code },
  });
  const alpha = artifact("alpha", "alpha-v1");
  const beta = artifact("beta", "beta-v1");
  let catalog = { plugins: [alpha, beta] };
  let notify;
  const server = {
    dispatchWindowAction: routeAction((id) => catalog.plugins.find((p) => p.plugin.id === id)?.hashes.code),
    plugins: async () => catalog,
    onPluginsChanged(listener) {
      notify = listener;
      return () => {};
    },
  };
  const launches = [];
  const sent = Promise.withResolvers();
  const functions = new LocalFunctions(server, async ({ id }, receive, closed) => {
    let request;
    const worker = {
      id,
      closed: false,
      async send(message) {
        request = message;
        if (launches.filter((item) => item.ready()).length === 2) sent.resolve();
      },
      async retire(artifact) {
        if (artifact.id === id) closed("Local plugin build retired");
      },
      ready: () => !!request,
      finish: () => receive({ type: "result", id: request.id, value: id }),
      async close() {
        worker.closed = true;
      },
    };
    launches.push(worker);
    return worker;
  });
  const client = new TokamaqClient(server, functions);
  const a = createApi("alpha");
  const b = createApi("beta");
  try {
    const runningA = client.action(a.jobs.run, {});
    const runningB = client.action(b.jobs.run, {});
    void runningA.catch(() => {});
    void runningB.catch(() => {});
    await sent.promise;
    catalog = { plugins: [alpha, artifact("beta", "beta-v2")] };
    notify({ type: "pluginchanged", plugins: [], catalog: { paged: true } });
    await expect(runningB).rejects.toThrow("retired");
    const stillRunning = launches.find((worker) => worker.id === "alpha");
    expect(stillRunning.closed).toBe(false);
    stillRunning.finish();
    await expect(runningA).resolves.toBe("alpha");

    catalog = { plugins: [] };
    notify({ type: "pluginchanged", plugins: ["alpha"], catalog: { paged: true } });
    await expect(client.action(a.jobs.run, {})).resolves.toEqual(fail("noMachine", null));
    expect(stillRunning.closed).toBe(true);
  } finally {
    await functions.close();
  }
});

test("many local calls at once read the plugin catalog once, and again only after it changes", async () => {
  const alpha = {
    plugin: { id: "alpha" },
    entries: { local: { entry: "entry", code: "code" } },
    hashes: { entry: "entry", code: "alpha-v1" },
  };
  let reads = 0;
  let notify;
  const server = {
    dispatchWindowAction: routeAction(() => "alpha-v1"),
    plugins: async () => {
      reads += 1;
      return { plugins: [alpha] };
    },
    onPluginsChanged(listener) {
      notify = listener;
      return () => {};
    },
  };
  const functions = new LocalFunctions(server, async (_artifact, receive) => ({
    async send(message) {
      receive({ type: "result", id: message.id, value: "done" });
    },
    async retire() {},
    async close() {},
  }));
  const client = new TokamaqClient(server, functions);
  const a = createApi("alpha");
  try {
    const results = await Promise.all(Array.from({ length: 40 }, () => client.action(a.jobs.run, {})));
    expect(results.every((value) => value === "done")).toBe(true);
    expect(reads).toBe(1);
    await client.action(a.jobs.run, {});
    expect(reads).toBe(1);
    notify({ type: "pluginchanged", plugins: ["alpha"], catalog: { paged: true } });
    await client.action(a.jobs.run, {});
    expect(reads).toBeGreaterThan(1);
  } finally {
    await functions.close();
  }
});

test("a plugin installed before its notice arrives is found, and a missing one costs one extra catalog read", async () => {
  const alpha = {
    plugin: { id: "alpha" },
    entries: { local: { entry: "entry", code: "code" } },
    hashes: { entry: "entry", code: "alpha-v1" },
  };
  let catalog = { plugins: [] };
  let reads = 0;
  const server = {
    dispatchWindowAction: routeAction(() => "alpha-v1"),
    plugins: async () => {
      reads++;
      return catalog;
    },
    onPluginsChanged: () => () => {},
  };
  const functions = new LocalFunctions(server, async ({ id }, receive) => ({
    async send(message) {
      receive({ type: "result", id: message.id, value: id });
    },
    async retire() {},
    async close() {},
  }));
  const client = new TokamaqClient(server, functions);
  const a = createApi("alpha");
  const missing = createApi("missing");
  try {
    // The catalog is read while alpha is not installed yet.
    await expect(client.action(missing.jobs.run, {})).resolves.toEqual(fail("noMachine", null));
    const afterFirstMiss = reads;
    // Asking again for a plugin that is not there reads nothing more.
    await expect(client.action(missing.jobs.run, {})).resolves.toEqual(fail("noMachine", null));
    expect(reads).toBe(afterFirstMiss);

    // alpha is installed; no "plugins changed" notice has reached this connection.
    catalog = { plugins: [alpha] };
    await expect(client.action(a.jobs.run, {})).resolves.toBe("alpha");
    expect(reads).toBe(afterFirstMiss + 1);
  } finally {
    await functions.close();
  }
});

test("window server actions do not need the plugin catalog", async () => {
  let reads = 0;
  const server = {
    async plugins() {
      reads++;
      throw new Error("catalog unavailable");
    },
    async dispatchWindowAction(_name, _args, on) {
      return { destination: "result", value: on ?? "server" };
    },
    onPluginsChanged: () => () => {},
  };
  const local = new LocalFunctions(server, async () => {
    throw new Error("unexpected Runner launch");
  });
  try {
    expect(await local.action("fixture/run:work", {}, { on: "server" })).toBe("server");
    expect(await local.action("fixture/run:work", {})).toBe("server");
    expect(reads).toBe(0);
  } finally {
    await local.close();
  }
});

test("an old window bundle gets a migration error from the former local entry point", async () => {
  const functions = new LocalFunctions({
    onPluginsChanged: () => () => {},
  });
  try {
    await expect(functions.invoke("alpha/jobs.run", {})).rejects.toThrow(
      'local() was removed: rebuild the plugin with action({ on: "caller" })',
    );
  } finally {
    await functions.close();
  }
});

const kinds = {
  "folder:list": "query",
  "folder:bind": "mutation",
  "files:read": "action",
  "thread:reply": "query",
};
const refs = createApi("edit", Object.keys(kinds), kinds, undefined, {
  "folder:list": "runner",
  "folder:bind": "runner",
  "files:read": "runner",
  "thread:reply": "server",
});

test("a new plugin rotates proofs for future sockets without interrupting an unrelated direct turn", async () => {
  const artifact = (id, version) => ({
    plugin: { id },
    entries: { local: { entry: "entry", code: "code" } },
    hashes: { entry: "entry", code: version },
  });
  let catalog = { plugins: [artifact("edit", "one")] };
  let notify;
  let grants = 0;
  const server = {
    plugins: async () => catalog,
    onPluginsChanged(listener) {
      notify = listener;
      return () => {};
    },
    query: async () => ({
      plugin: "edit",
      build: "db",
      proof: "grant-" + ++grants,
      auth: { user: { id: "alice" }, device: { id: "mac" } },
      actions: ["edit/files:read"],
    }),
  };
  const calls = [];
  const ready = [Promise.withResolvers(), Promise.withResolvers()];
  let closed = 0;
  const functions = new LocalFunctions(
    server,
    async (_artifact, receive) => ({
      async send(message) {
        if (message.type !== "invoke") return;
        calls.push(() => receive({ type: "result", id: message.id, value: "done" }));
        ready[calls.length - 1].resolve();
      },
      async close() {
        closed++;
      },
    }),
    "wss://server.test/ws",
    async () => true,
    async (_scope, binding) => ({
      query: async () => binding.proof,
      close() {
        closed++;
      },
    }),
  );
  const client = new TokamaqClient(server, functions);
  try {
    const turn = client.action(refs.files.read, {});
    await ready[0].promise;
    catalog = { plugins: [...catalog.plugins, artifact("postcard", "new")] };
    notify({ plugins: ["postcard"], catalog: { paged: true } });
    expect(await client.query(refs.folder.list, {})).toBe("grant-2");
    expect(closed).toBe(0);
    calls[0]();
    expect(await turn).toBe("done");
    const affected = client.action(refs.files.read, {});
    await ready[1].promise;
    catalog = { plugins: [artifact("edit", "two")] };
    notify({ plugins: [], catalog: { paged: true } });
    await expect(affected).rejects.toThrow("Runner binding retired");
    expect(closed).toBe(2);
  } finally {
    await functions.close();
  }
});

test("the first direct call after a named reload keeps its fresh binding through catalog reconciliation", async () => {
  const catalog = (code) => ({
    plugins: [
      {
        plugin: { id: "edit" },
        entries: { local: { entry: "entry", code: "code" } },
        hashes: { entry: "entry", code },
      },
    ],
  });
  let notify;
  const refreshed = Promise.withResolvers();
  let reads = 0;
  const server = {
    plugins: async () => (++reads === 1 ? catalog("one") : refreshed.promise),
    onPluginsChanged(listener) {
      notify = listener;
      return () => {};
    },
    query: async () => ({
      plugin: "edit",
      build: "db",
      proof: "proof",
      auth: { user: { id: "alice" }, device: { id: "mac" } },
      actions: ["edit/files:read"],
    }),
  };
  const functions = new LocalFunctions(
    server,
    async (artifact, receive) => ({
      async send(message) {
        if (message.type === "invoke") receive({ type: "result", id: message.id, value: artifact.codeHash });
      },
      async close() {},
    }),
    "wss://server.test/ws",
  );
  const client = new TokamaqClient(server, functions);
  try {
    expect(await client.action(refs.files.read, {})).toBe("one");
    notify({ plugins: ["edit"], catalog: { paged: true } });
    const first = client.action(refs.files.read, {});
    refreshed.resolve(catalog("two"));
    expect(await first).toBe("two");
  } finally {
    await functions.close();
  }
});

test("Runner requests require an explicit route and only the selected relay can answer", async () => {
  const sent = [];
  let deliver;
  const upstream = new InProcessTransport({
    send: (frame) => sent.push(frame),
    listen(event) {
      deliver = event;
      return () => {};
    },
    close() {},
  });
  const client = new TokamaqClient(upstream);
  await expect(client.query(refs.folder.list, {})).rejects.toThrow("unavailable");
  await expect(client.action(refs.files.read, {})).resolves.toEqual(fail("noMachine", null));
  const detached = new LocalFunctions(
    { onPluginsChanged: () => () => {} },
    () => {},
    "ws://localhost",
    async () => false,
  );
  try {
    await expect(new TokamaqClient(upstream, detached).action(refs.files.read, {})).resolves.toEqual(
      fail("noMachine", null),
    );
  } finally {
    await detached.close();
  }
  await expect(client.query(refs.thread.reply, {}, { on: "other" })).rejects.toThrow("Only Runner");
  expect(sent).toEqual([]);
  const events = [];
  const stop = client.subscribe(refs.folder.list, {}, (event) => events.push(event), { on: "mac" });
  const saved = client.mutation(refs.folder.bind, { id: 2 }, { on: "mac" });
  const other = client.query(refs.folder.list, {}, { on: "windows" });
  expect(sent.map((f) => [f.type, f.kind, f.on])).toEqual([
    ["runnerdb", "subscribe", "mac"],
    ["runnerdb", "mutation", "mac"],
    ["runnerdb", "query", "windows"],
  ]);
  deliver({ type: "response", id: 3, result: { Err: "machineOffline" } });
  deliver({ type: "subscription", id: 1, result: { Ok: [2] } });
  deliver({ type: "response", id: 2, result: { Ok: null } });
  await expect(other).rejects.toThrow("machineOffline");
  expect(await saved).toBeNull();
  stop();
  deliver({ type: "subscription", id: 1, result: { Ok: [3] } });
  expect(events).toEqual([{ value: [2] }]);
  expect(sent[3]).toEqual({ type: "unsubscribe", id: 1 });
  upstream.close();
});

test("the producer paints actual output once, ignores stale revisions and clears revoked attempts", async () => {
  let workspace;
  const subscriptions = [];
  const client = new TokamaqClient(
    {
      subscribeFresh(name, args, notify) {
        workspace = notify;
        return () => {};
      },
      subscribe() {
        throw new Error("authorization did not bypass the cache");
      },
    },
    {
      runner: {
        device: async () => "mac",
        subscribe(name, args, notify) {
          subscriptions.push(notify);
          return () => {};
        },
      },
    },
  );
  const result = published(refs.folder.list, refs.thread.reply);
  const seen = [];
  const stop = client.subscribe(result, {}, (event) => seen.push(event));
  const snapshot = (version, value, key = "a", producer = "mac") => ({
    value: { version, value, key, producer, writer: "edit/output:" + key },
  });
  expect(subscriptions).toHaveLength(0);
  workspace(snapshot(0, ""));
  await Promise.resolve();
  subscriptions[0](snapshot(2, "Hello world"));
  workspace(snapshot(1, "Hello"));
  workspace(snapshot(2, "Hello world"));
  subscriptions[0](snapshot(1, "Hello"));
  subscriptions[0](snapshot(3, "other attempt", "b"));
  expect(seen).toEqual([
    { value: "", unsynced: false, publication: "accepted" },
    { value: "Hello world", unsynced: true, publication: "pending" },
    { value: "Hello world", unsynced: false, publication: "accepted" },
  ]);
  workspace(snapshot(0, "second", "b", "windows"));
  await Promise.resolve();
  expect(subscriptions).toHaveLength(1);
  subscriptions[0](snapshot(4, "late"));
  workspace({ value: null });
  subscriptions[0](snapshot(5, "revoked"));
  expect(seen.slice(3).map((event) => event.value)).toEqual(["second", null]);
  stop();
});

test("revoked while authorizing does not open a stale local subscription", async () => {
  const result = published(refs.folder.list, refs.thread.reply);
  const pending = Promise.withResolvers();
  let starts = 0;
  const client = new TokamaqClient(
    {
      subscribe(_name, _args, notify) {
        notify({ value: { key: "a", producer: "mac", version: 1, value: "shared" } });
        notify({ value: null });
        return () => {};
      },
    },
    {
      runner: {
        device: () => pending.promise,
        subscribe() {
          starts++;
          return () => {};
        },
      },
    },
  );
  const stop = client.subscribe(result, {}, () => {});
  pending.resolve("mac");
  await pending.promise;
  expect(starts).toBe(0);
  stop();
});

test("bound desktop queries and actions reuse one grant and never dispatch through the workspace", async () => {
  const requests = [];
  const observations = [];
  const ipc = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname !== "/local-worker") return new Response(null, { status: 404 });
      if (server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": "tokamaq" } })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      message(socket, message) {
        const frame = JSON.parse(message);
        requests.push(frame);
        const send = (payload) => socket.send(JSON.stringify(payload));
        if (frame.type === "bind") send({ type: "ready" });
        if (frame.type === "query" || frame.type === "mutation")
          send({ type: "response", id: frame.id, result: { Ok: frame.args } });
        if (frame.type === "subscribe") send({ type: "subscription", id: frame.id, result: { Ok: "local" } });
        if (frame.type === "start") send({ type: "started", routed: true });
        if (frame.type === "close") send({ type: "closed", reason: "closed" });
        if (frame.type === "write" && frame.message.type === "invoke")
          send({
            type: "message",
            message: { type: "op", name: "auth.current", id: 1, call: frame.message.id, payload: {} },
          });
        if (frame.type === "write" && frame.message.type === "opResult")
          send({ type: "message", message: { type: "result", id: 1, value: frame.message.value.user.id } });
      },
    },
  });
  const endpoint = async () => ({ ws: `ws://127.0.0.1:${ipc.port}/ws`, token: "local-only" });
  let grants = 0;
  let reload;
  const server = {
    onPluginsChanged(listener) {
      reload = listener;
      return () => {};
    },
    plugins: async () => ({
      plugins: [
        {
          plugin: { id: "edit" },
          entries: { local: { entry: "entry", code: "code" } },
          hashes: { entry: "a", code: "b" },
        },
      ],
    }),
    async query(name, args) {
      if (name !== "tokamaq:runnerBinding" || args.plugin !== "edit")
        throw new Error("unexpected server read");
      grants++;
      return {
        plugin: "edit",
        build: "hash",
        proof: "grant-" + grants,
        auth: { user: { id: "me" }, device: { id: "mac" } },
        actions: ["edit/files:read"],
      };
    },
  };
  const address = "wss://example.test/w/space/ws";
  const local = new LocalFunctions(
    server,
    runnerLauncher(endpoint),
    address,
    async () => true,
    runnerDatabase(endpoint),
  );
  try {
    const client = new TokamaqClient(server, local);
    const update = Promise.withResolvers();
    const stop = client.subscribe(refs.folder.list, {}, (event) => {
      observations.push(event);
      if (event.error) update.reject(event.error);
      else update.resolve(event.value);
    });
    const ids = await Promise.all([
      client.query(refs.folder.list, { id: 1 }),
      client.mutation(refs.folder.bind, { id: 2 }),
      client.action(refs.files.read, {}),
      update.promise,
    ]);
    expect(ids).toEqual([{ id: 1 }, { id: 2 }, "me", "local"]);
    expect(grants).toBe(1);
    expect(requests.filter((r) => r.type === "bind")).toEqual([
      { type: "bind", workspace: address, member: "me", plugin: "edit", build: "hash", proof: "grant-1" },
    ]);
    expect(requests.find((r) => r.type === "start")).toMatchObject({ member: "me", proof: "grant-1" });
    expect(requests.find((r) => r.type === "query").name).toBe("edit/folder:list");
    stop();
    reload();
    await client.query(refs.folder.list, {});
    expect(grants).toBe(2);
    expect(observations).toEqual([{ value: "local" }]);
  } finally {
    await local.close();
    await ipc.stop(true);
  }
});

test("nested native actions resolve their own contracts only on a bound socket with the admitted build", async () => {
  const plugin = (id) => ({
    plugin: { id },
    entries: { local: { entry: "entry", code: "code" } },
    hashes: { entry: "entry", code: id },
  });
  const nested = {
    ...plugin("nested"),
    contracts: [{ name: "checkout", on: "caller", dataMethods: true, declarationHash: "h" }],
    runnerContractRoutes: {
      checkout: [{ plugin: "nested", owner: "nested", registration: "self", build: "entry:nested" }],
    },
  };
  const server = {
    dispatchWindowAction: routeAction((id) => id),
    plugins: async () => ({ plugins: [plugin("outer"), nested] }),
    onPluginsChanged: () => () => {},
    query: async () => ({
      plugin: "outer",
      proof: "binding",
      actions: ["outer/jobs:run"],
      auth: { user: { id: "me" }, device: { id: "mac" } },
    }),
  };
  const local = new LocalFunctions(server, async (_build, receive) => {
    let active;
    return {
      async send(message) {
        if (message.type === "invoke") {
          active = message.id;
          receive({
            type: "op",
            name: "local.contracts",
            call: active,
            id: 2,
            plugin: "nested",
            nativeCaller: { id: "nested", entryHash: "entry", codeHash: message.args.hash },
            payload: { name: "checkout" },
          });
        } else if (message.type === "opResult") {
          receive({ type: "result", id: active, value: message.value, error: message.error });
        }
      },
      async close() {},
    };
  });
  try {
    const call = (hash) => local.runner.action("outer/jobs:run", { hash });
    expect(await call("nested")).toMatchObject([{ plugin: "nested", own: true }]);
    await expect(call("stale")).rejects.toThrow("Unrecognized native Runner build");
    const client = new TokamaqClient(server, local);
    await expect(client.action(createApi("outer").jobs.run, { hash: "nested" })).rejects.toThrow(
      "Unrecognized native Runner build",
    );
  } finally {
    await local.close();
  }
});
