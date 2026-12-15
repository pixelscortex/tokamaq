// bun packages/runtime/tests/runner-db.mjs [server] [runner]
// One workspace, two signed-in devices, one real desktop Runner.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { post, startServer, within, workspace } from "../../../e2e/fake-agent/harness.mjs";
import { startRunner } from "../../../e2e/fake-agent/start-runner.ts";
import { buildCheckout } from "../../runner/tests/support/database.mjs";
import { cleanScratch } from "../../runner/tests/support/scratch.mjs";
import { authCaller, functionName, TokamaqClient, WebSocketTransport } from "../../sdk/src/index.ts";
import { clientRouter, QueryCache } from "../../sdk/src/query-cache.ts";
import { LocalFunctions } from "../js/local.ts";
import { runnerDatabase } from "../js/runner.ts";
import { CachedTransport } from "../../../app/src/host/cached-transport.ts";
import { runnerReconnect } from "../../../app/src/host/runner-reconnect.ts";

const scratch = await mkdtemp(join(workspace, "target/window-db-"));
const plugins = join(scratch, "plugins");
const cleanup = [];
const servers = [];
const ownerToken = randomBytes(32).toString("hex");

async function open(address, key, runner) {
  const socket = new WebSocket(address, ["tokamaq", "tokamaq.bearer." + key]);
  await within(
    new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    }),
    "connect workspace",
  );
  const reconnect =
    runner &&
    runnerReconnect(
      socket,
      key,
      () => local.hasActiveRunnerAction,
      async (probe) =>
        cached.matches(await probe.query(authCaller[functionName], {})) &&
        cached.cacheBuild() === (await probe.plugins()).revision,
      () => {
        throw new Error("workspace unexpectedly retired");
      },
    );
  const server = reconnect?.transport ?? new WebSocketTransport(socket);
  const dropped = Promise.withResolvers();
  const launch = async (...args) => {
    const worker = await runner.launch(...args);
    const send = worker.send.bind(worker);
    worker.send = async (frame) => {
      if (frame.type === "invoke" && frame.args?.root === "/private-2") {
        // Lose only the window socket with a real direct invocation active.
        // Delay IPC until the socket has closed; no workspace call can succeed.
        socket.addEventListener("close", dropped.resolve, { once: true });
        socket.close();
        await dropped.promise;
      }
      return send(frame);
    };
    return worker;
  };
  cleanup.push(() => server.close());
  if (reconnect) cleanup.push(() => reconnect.stop());
  const local =
    runner &&
    new LocalFunctions(
      server,
      launch,
      address,
      async () => true,
      runnerDatabase(async () => runner.endpoint),
    );
  if (local) cleanup.push(() => local.close());
  const cached = new CachedTransport(server, address, () => local?.runner.reset());
  cleanup.push(() => cached.dispose());
  const client = new TokamaqClient(cached, local);
  await within(
    new Promise((resolve) => {
      if (cached.cacheIdentity) resolve();
      else {
        const stop = cached.onCacheReset(() => {
          if (cached.cacheIdentity) {
            stop();
            resolve();
          }
        });
      }
    }),
    "window identity",
  );
  cached.setBuild((await server.plugins()).revision);
  const cache = new QueryCache(clientRouter(client));
  cleanup.push(() => cache.dispose());
  return { client, cache, dropped: dropped.promise };
}

function expectRows(lease, count) {
  return within(
    new Promise((resolve, reject) => {
      const check = () => {
        const { error, value } = lease.snapshot();
        if (error) reject(error);
        if (value?.length === count) resolve(value);
      };
      lease.listen(check);
      check();
    }),
    "observe " + count + " rows",
  );
}

try {
  await buildCheckout(plugins);
  const { api } = await import(join(plugins, "checkout/src/server/_generated/api.ts"));
  const { list, read, attach, verify } = api.folders;
  const address = await startServer({
    binary: process.argv[2] ?? join(workspace, "target/debug/tokamaq-server"),
    dir: join(scratch, "workspace"),
    pluginsDir: plugins,
    shared: true,
    ownerToken,
    servers,
    cleanup,
  });
  const runner = await startRunner({
    binary: process.argv[3] ?? join(workspace, "target/debug/tokamaq-runner"),
    directory: join(scratch, "runner"),
    plugins,
  });
  cleanup.push(runner.stop);
  const origin = new URL(address.replace(/^ws:/, "http:")).origin;
  const mac = await post(address, "/auth/owner", ownerToken, { deviceName: "Mac" });
  const phone = await post(address, "/auth/owner", ownerToken, { deviceName: "Phone" });
  await runner.setRemote({ origin, key: mac.key });
  const desktop = await open(address, mac.key, runner);
  const remote = await open(address, phone.key);
  const { device } = await desktop.client.query(authCaller, {});
  const localRows = desktop.cache.acquire(list, {});
  assert.equal(localRows.key, desktop.cache.key(list, {}, device.id));
  const relayedRows = remote.cache.acquire(list, {}, device.id);
  const publishedRows = desktop.cache.acquire(read, {});
  await Promise.all([expectRows(localRows, 0), expectRows(relayedRows, 0), expectRows(publishedRows, 0)]);
  assert.equal(await within(desktop.cache.act(attach, { root: "/private" }, device.id), "attach"), "written");
  const [direct, relay] = await Promise.all([expectRows(localRows, 1), expectRows(relayedRows, 1)]);
  assert.equal(direct[0].root, "/private");
  assert.deepEqual(relay, direct);
  assert.deepEqual(await remote.client.query(list, {}, { on: device.id }), direct);
  await assert.rejects(remote.client.query(list, {}), /Local Runner unavailable/);
  const shared = await remote.client.query(read, {});
  assert.deepEqual(
    shared.map((row) => row.text),
    ["published"],
  );
  assert.ok(!JSON.stringify(shared).includes("/private"));
  assert.equal(await within(desktop.cache.act(verify, {}, device.id), "workspace private query"), 1);
  await expectRows(publishedRows, 1);
  // The Runner still has its own outbound connection. Sever the workspace
  // socket used by the desktop and require a local commit while it is down.
  const second = desktop.cache.act(attach, { root: "/private-2" }, device.id);
  await within(desktop.dropped, "window socket dropped");
  await assert.rejects(desktop.client.query(read, {}), /disconnected/);
  assert.equal(await within(second, "attach while disconnected"), "written");
  const [afterLocal, afterRemote, afterResume] = await Promise.all([
    expectRows(localRows, 2),
    expectRows(relayedRows, 2),
    expectRows(publishedRows, 2),
  ]);
  assert.deepEqual(afterLocal, afterRemote);
  assert.deepEqual(
    afterResume.map((row) => row.text),
    ["published", "published"],
  );
  publishedRows.release();
  localRows.release();
  relayedRows.release();
  // The target has disappeared, not returned an empty checkout. The phone
  // can still read accepted workspace history but must not run this locally.
  await runner.stop();
  await assert.rejects(remote.client.query(list, {}, { on: device.id }), /machineOffline/);
  assert.deepEqual(await remote.client.query(read, {}), afterResume);
  console.log("Verified desktop IPC, private write, relay, socket resumption and offline target isolation");
} finally {
  for (const stop of cleanup.reverse()) await stop();
  for (const server of servers) {
    server.kill();
    await server.exited;
  }
  await cleanScratch(scratch);
}
