// bun e2e/publication/revocation.mjs [server] [runner] [plugin-host]
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { authCaller, functionName, WebSocketTransport } from "../../packages/sdk/src/index.ts";
import { runnerDatabase } from "../../packages/runtime/js/runner.ts";
import { cleanScratch } from "../../packages/runner/tests/support/scratch.mjs";
import { installSignInFixture, signInMember } from "../../packages/server/tests/sign-in-fixture.mjs";
import { connect, post, startServer, within, workspace } from "../fake-agent/harness.mjs";
import { startRunner } from "../fake-agent/start-runner.ts";
import { buildProbe } from "./fixture.mjs";
import { machineProxy } from "./faults.mjs";

for (const name of Object.keys(process.env)) {
  if (/^(TOKAMAQ_|SURREAL|AWS_|TIGRIS_|R2_)/.test(name)) delete process.env[name];
}
const temp = await mkdtemp(join(workspace, "target/revocation-"));
const plugins = join(temp, "plugins");
const cleanup = [],
  servers = [];
const binary = (i, name) => resolve(process.argv[i] ?? join(workspace, "target/debug/tokamaq-" + name));
const ownerToken = randomBytes(32).toString("hex");
const env = { TOKAMAQ_PLUGIN_HOST: binary(4, "plugin-host") };

try {
  const apiPath = await buildProbe(plugins);
  await installSignInFixture(plugins);
  const { api } = await import(apiPath);
  const { local, shared, receipts } = api.reply;
  const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "revocation-window.mjs")],
    target: "browser",
    format: "iife",
    define: { "import.meta.env": "{}" },
    plugins: [
      {
        name: "session-probe",
        setup(build) {
          build.onResolve({ filter: /^probe-api$/ }, () => ({ path: apiPath }));
          // The application session owns teardown. Only the unrelated plugin
          // renderer/router is absent from this headless workspace page.
          build.onResolve({ filter: /^\.\.\/plugins\/views$/ }, () => ({
            path: "views",
            namespace: "fixture",
          }));
          build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents: `export const createPluginShell = (_client, _url, transport) => ({
            connect: () => transport.plugins(), dispose() {}, host: { hasUnsavedWindowState: () => false },
          })`,
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!bundle.success) throw new AggregateError(bundle.logs, "Browser bundle failed");
  const address = await startServer({
    binary: binary(2, "server"),
    dir: join(temp, "workspace"),
    pluginsDir: plugins,
    shared: true,
    ownerToken,
    servers,
    cleanup,
    env,
  });
  const origin = new URL(address.replace(/^ws:/, "http:")).origin;
  const proxy = machineProxy(address);
  cleanup.push(proxy.close);
  const runner = await startRunner({
    binary: binary(3, "runner"),
    directory: join(temp, "runner"),
    plugins,
    env: { ...env, TOKAMAQ_ALLOWED_ORIGINS: origin },
  });
  cleanup.push(runner.stop);
  const mac = await post(address, "/auth/owner", ownerToken, { deviceName: "Mac" });
  const phone = await post(address, "/auth/owner", ownerToken, { deviceName: "Phone" });
  const other = await signInMember(address, ownerToken, "AnotherMember");
  const observer = await connect(address, { token: phone.key, cleanup });
  const account = await observer.query(authCaller, {});
  const replacement = await connect(address, { token: other.key, cleanup });
  const next = await replacement.query(authCaller, {});
  assert.notEqual(account.user.id, next.user.id);
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let revision = 0;
  let delayDetach;
  await page.exposeFunction("setTarget", async (remote) => {
    if (!remote && delayDetach) await delayDetach;
    await runner.setRemote(remote).catch((error) => {
      process.stderr.write("Runner target setup failed: " + error.message + "\n");
      throw error;
    });
    return ++revision;
  });
  await page.goto(origin);
  await page.addScriptTag({ content: await bundle.outputs[0].text() });
  assert.deepEqual(errors, [], "Session bootstrap");
  await page.evaluate((input) => window.setup(input), {
    address,
    proxy: proxy.origin,
    endpoint: runner.endpoint,
  });
  const wait = async (label, check, arg) => {
    try {
      await page.waitForFunction(check, arg, { timeout: 8000 });
    } catch (error) {
      throw new Error(
        label + ": " + JSON.stringify({ errors, state: await page.evaluate(() => window.connection()) }),
        { cause: error },
      );
    }
  };
  const attached = async (key, userId) => {
    await page.evaluate((input) => window.select(input), { key, userId });
    await wait("account attached", () => !window.connection().local && !!window.connection().device);
    const auth = await page.evaluate(() => window.observe());
    assert.equal(auth.user.id, userId);
    return auth;
  };
  const verifyRetired = async (index) => {
    await wait(
      "IPC and protected snapshots retired",
      (i) => {
        const row = window.read(i);
        return (
          !window.connection().sockets &&
          row.identity === null &&
          row.preview.value === undefined &&
          !row.preview.unsynced &&
          row.local.value === undefined
        );
      },
      index,
    );
    assert.match(await page.evaluate((i) => window.staleWrite(i), index), /closed|retired|unavailable/);
  };
  const producer = await attached(mac.key, account.user.id);
  assert.notEqual(producer.device.id, account.device.id);
  const target = { on: producer.device.id };
  const advance = (n) =>
    within(
      page.evaluate((step) => window.advance(step), n),
      "local advance",
    );
  await advance(1);
  await wait("first durable revision", () => {
    const { preview } = window.read(0);
    return preview.value === "Output 1" && !preview.unsynced;
  });
  assert.equal((await observer.query(local, {}, target)).version, 1);
  // Keep a second IPC connection alive independently of browser teardown.
  const socket = new WebSocket(address, ["tokamaq", "tokamaq.bearer." + mac.key]);
  await within(
    new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    }),
    "issued device socket",
  );
  const transport = new WebSocketTransport(socket);
  cleanup.push(() => transport.close());
  const grant = await transport.query("tokamaq:runnerBinding", { plugin: "probe" });
  const scope = proxy.origin.replace(/^http:/, "ws:") + "/ws";
  const open = runnerDatabase(async () => runner.endpoint);
  const disconnected = Promise.withResolvers();
  const stale = await open(scope, grant, disconnected.resolve);
  cleanup.push(() => stale.close());
  const gate = proxy.holdNext();
  await advance(2);
  await within(gate.started, "pending publication held");
  await wait(
    "pending preview",
    () => window.read(0).preview.value === "Output 2" && window.read(0).preview.unsynced,
  );
  assert.equal((await stale.query(local[functionName], {})).version, 2);
  assert.equal((await observer.query(shared, {})).version, 1);
  const detach = Promise.withResolvers();
  delayDetach = detach.promise;
  const closed = Promise.withResolvers();
  socket.addEventListener("close", closed.resolve, { once: true });
  try {
    const revoke = await fetch(
      new URL("/devices/" + encodeURIComponent(producer.device.id) + "/revoke", origin),
      {
        method: "POST",
        headers: { Authorization: "Bearer " + phone.key },
      },
    );
    assert.equal(revoke.status, 200);
    assert.equal((await within(closed.promise, "revoked workspace socket")).code, 4001);
    // Even if desktop cleanup is delayed, native revocation must beat the 45s reconnect grace.
    await within(disconnected.promise, "independent IPC closed on machine revocation", 5000);
    await assert.rejects(
      open(scope, grant, () => {}),
      /expired|unavailable|revoked|disconnected/,
    );
    await wait("signed-out session", () => window.connection().needs === "token");
    await verifyRetired(0);
  } finally {
    gate.release();
    detach.resolve();
    delayDetach = undefined;
  }
  await assert.rejects(observer.query(local, {}, target), /machineForbidden/);
  assert.equal(
    (await fetch(new URL("/plugins", origin), { headers: { Authorization: "Bearer " + mac.key } })).status,
    401,
  );
  assert.equal((await attached(other.key, next.user.id)).device.id, next.device.id);
  await wait(
    "replacement sees confirmed output and no private row",
    () => window.read(1).local.value === null && window.read(1).preview.value === "Output 1",
  );
  await assert.rejects(
    open(scope, grant, () => {}),
    /expired|unavailable|revoked|disconnected/,
  );
  assert.equal(await replacement.query(local, {}, { on: next.device.id }), null);
  assert.deepEqual(await page.evaluate(() => window.signOut()), [null, 1]);
  await wait(
    "platform sign-out returns to local",
    () => window.connection().local && window.connection().state === "connected",
  );
  await verifyRetired(1);
  await assert.rejects(replacement.query(local, {}, { on: next.device.id }), /machineOffline/);
  // This account owns the old local database, but the replacement device
  // does not own its pending outbox. Opening it must fail rather than replay.
  await runner.setRemote({ origin: proxy.origin, key: phone.key });
  await assert.rejects(observer.query(local, {}, { on: account.device.id }), /belongs to another device/);
  assert.equal((await observer.query(shared, {})).value, "Output 1");
  assert.deepEqual(
    (await observer.query(receipts, {})).map((row) => row.step),
    [1],
  );
  assert.deepEqual(proxy.state.sent, [1, 2]);
  assert.deepEqual(proxy.state.accepted, [1]);
  assert.deepEqual([...errors, ...proxy.state.errors], []);
  process.stdout.write(
    "PASS revocation: pending revision withheld, 4001, native IPC revoked before shell detach, cache retired, replacement member isolated, platform sign-out detached and device mismatch refused\n",
  );
} finally {
  for (const stop of cleanup.reverse()) await stop();
  for (const server of servers) {
    server.kill();
    await server.exited;
  }
  await cleanScratch(temp);
}
