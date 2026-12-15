// Run with: bun packages/runner/tests/database.mjs target/debug/tokamaq-runner
// Real build, native loopback transport and database, no network or credentials.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { within, workspace } from "../../../e2e/fake-agent/harness.mjs";
import { startRunner } from "../../../e2e/fake-agent/start-runner.ts";
import { buildCheckout } from "./support/database.mjs";
import { cleanScratch } from "./support/scratch.mjs";

const scratch = await mkdtemp(join(workspace, "target/runner-db-"));
const plugins = join(scratch, "plugins");
const directory = join(scratch, "device");
const binary = process.argv[2] ?? join(workspace, "target/debug/tokamaq-runner");

async function channel(endpoint, ipc = true) {
  const socket = new WebSocket(ipc ? new URL("/local-worker", endpoint.ws) : endpoint.ws, [
    "tokamaq",
    "tokamaq.bearer." + endpoint.token,
  ]);
  const frames = [];
  let next;
  socket.onmessage = (event) => {
    frames.push(JSON.parse(event.data));
    next?.resolve();
  };
  await within(
    new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    }),
    "Runner connection",
  );
  return {
    send: (value) => socket.send(JSON.stringify(value)),
    close: () => socket.close(),
    async read() {
      if (!frames.length) {
        next = Promise.withResolvers();
        await within(next.promise, "Runner reply");
      }
      return frames.shift();
    },
  };
}

async function assertPrivate(db) {
  for (const name of ["checkout/folders:secret", "checkout/folders:read", "different/folders:attach"]) {
    db.send({ type: "mutation", id: 2, name, args: { root: "unauthorized" } });
    assert.match((await db.read()).result.Err, /public Runner function|plugin mismatch/);
  }
}

try {
  const manifest = await buildCheckout(plugins);
  for (const restart of [false, true]) {
    const runner = await startRunner({ binary, plugins, directory });
    try {
      const { endpoint } = runner;
      const identity = { workspace: endpoint.ws, member: "local", proof: "" };
      const bind = { type: "bind", ...identity, plugin: "checkout", build: manifest.hashes["runner-db.js"] };
      for (const mismatch of [
        { member: "another" },
        { proof: "wrong" },
        { workspace: "ws://other/ws" },
        { build: "stale" },
      ]) {
        const wrong = await channel(endpoint);
        wrong.send({ ...bind, ...mismatch });
        assert.equal((await wrong.read()).type, "closed");
        wrong.close();
      }
      // Exercise cold startup from an action before any database connection
      // or subscription has warmed up the local store.
      const actions = await channel(endpoint);
      actions.send({
        type: "start",
        ...identity,
        artifact: {
          id: "checkout",
          entryHash: manifest.hashes["local-entry.js"],
          codeHash: manifest.hashes["local.js"],
        },
      });
      assert.equal((await actions.read()).type, "started");
      actions.send({
        type: "write",
        message: { type: "invoke", id: 3, action: true, fn: "folders:verify", args: {} },
      });
      const cold = await actions.read();
      assert.equal(cold.message?.value, restart ? 1 : 0, JSON.stringify(cold));
      const db = await channel(endpoint);
      db.send(bind);
      assert.deepEqual(await db.read(), { type: "ready" });
      db.send({ type: "subscribe", id: 1, name: "checkout/folders:list", args: {} });
      const initial = await db.read();
      assert.equal(initial.type, "subscription", JSON.stringify(initial));
      if (!restart) {
        assert.deepEqual(initial.result.Ok, []);
        await assertPrivate(db);
        actions.send({
          type: "write",
          message: { type: "invoke", id: 1, action: true, fn: "folders:attach", args: { root: "/private" } },
        });
        const answer = await actions.read();
        assert.equal(answer.message?.value, "written", JSON.stringify(answer));
        actions.send({
          type: "write",
          message: { type: "invoke", id: 2, action: true, fn: "folders:verify", args: {} },
        });
        const verified = await actions.read();
        assert.equal(verified.message?.value, 1, JSON.stringify(verified));
        const update = await db.read();
        assert.deepEqual(
          update.result.Ok.map((item) => item.root),
          ["/private"],
        );
      } else {
        assert.deepEqual(
          initial.result.Ok.map((item) => item.root),
          ["/private"],
        );
      }
      // The window cannot replace the catalog's plan, even with an empty
      // chain that would silently skip all hooks on the selected action.
      actions.send({
        type: "write",
        message: {
          type: "invoke",
          id: 4,
          action: true,
          fn: "folders:attach",
          args: { root: "/forged" },
          hooks: { hooks: [] },
        },
      });
      const refused = await actions.read();
      assert.equal(refused.type, "closed", JSON.stringify(refused));
      assert.match(refused.reason, /cannot supply a hook plan/);
      actions.close();
      db.send({ type: "unsubscribe", id: 1 });
      assert.deepEqual(await db.read(), { type: "unsubscribed", id: 1 });
      db.close();
      const shared = await channel(endpoint, false);
      shared.send({ type: "query", id: 1, name: "checkout/folders:read", args: {} });
      const saved = await shared.read();
      assert.deepEqual(
        saved.result.Ok.map((item) => item.text),
        ["published"],
      );
      assert.ok(!JSON.stringify(saved).includes("/private"));
      shared.send({ type: "query", id: 2, name: "checkout/folders:inspect", args: {} });
      assert.ok((await shared.read()).result.Err);
      shared.close();
    } finally {
      assert.equal(await runner.stop(), 0);
    }
  }
  console.log("Verified local subscription, scoped private write, publication flush and restart");
} finally {
  await cleanScratch(scratch);
}
