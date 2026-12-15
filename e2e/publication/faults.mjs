import { WebSocket } from "ws";

function connect(address, down, state) {
  const up = new WebSocket(new URL("/machine", address).href, "tokamaq", { headers: down.data.headers });
  const pending = new Map();
  const queue = [];
  state.connections++;
  down.data = { up, pending, queue };
  up.on("open", () => {
    for (const text of queue.splice(0)) up.send(text);
  });
  up.on("error", (e) => state.errors.push(e.message));
  // Only the server knows when the Runner has acknowledged its grants.
  up.on("ping", () => down.ping());
  // Do not turn a deliberate device revocation into a recoverable network loss.
  up.on("close", (code) => (code === 4001 ? down.close(code) : down.close()));
  up.on("message", (data) => {
    const text = data.toString();
    const frame = JSON.parse(text);
    if (frame.type === "reply" && pending.has(frame.id)) {
      const step = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.result.Ok?.accepted?.[0] === true) {
        state.accepted.push(step);
        if (state.dropNext) {
          state.dropNext = false;
          state.dropped = step;
          down.close();
          up.close();
          return;
        }
      }
    }
    down.send(text);
  });
}

// Interpose only on the Runner's /machine link. Window subscriptions and
// local-worker traffic use the real endpoints throughout.
export function machineProxy(address) {
  const state = { connections: 0, sent: [], accepted: [], dropped: 0, held: [], errors: [] };
  let gate;
  let connection;
  let offline = false;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname !== "/machine") return new Response(null, { status: 404 });
      if (offline) return new Response(null, { status: 503 });
      const headers = {};
      for (const name of ["authorization", "x-tokamaq-runner-db", "x-tokamaq-runner-plans"]) {
        headers[name] = request.headers.get(name);
      }
      if (!server.upgrade(request, { data: { headers }, headers: { "Sec-WebSocket-Protocol": "tokamaq" } }))
        return new Response("Upgrade failed", { status: 400 });
    },
    websocket: {
      open(down) {
        connection = down;
        connect(address, down, state);
      },
      close(down) {
        down.data.up.close();
      },
      message(down, text) {
        const { up, pending, queue } = down.data;
        const send = () => {
          if (up.readyState === WebSocket.CONNECTING) queue.push(text);
          else if (up.readyState === WebSocket.OPEN) up.send(text);
        };
        const frame = JSON.parse(text);
        if (frame.request?.kind !== "publish") return send();
        const step = frame.request.batch[0].version;
        pending.set(frame.id, step);
        state.sent.push(step);
        if (!gate) return send();
        const held = gate;
        gate = undefined;
        const start = performance.now();
        held.resolve();
        if (held.release) {
          held.release.promise.then(send);
          return;
        }
        setTimeout(() => {
          state.held.push(performance.now() - start);
          send();
        }, held.duration + 1);
      },
    },
  });
  return {
    origin: proxy.url.origin,
    state,
    disconnect() {
      offline = true;
      connection.close();
    },
    reconnect() {
      offline = false;
    },
    delayNext(duration) {
      gate = { duration, ...Promise.withResolvers() };
      return gate.promise;
    },
    holdNext() {
      const release = Promise.withResolvers();
      gate = { release, ...Promise.withResolvers() };
      return { started: gate.promise, release: release.resolve };
    },
    close: () => proxy.stop(true),
  };
}
