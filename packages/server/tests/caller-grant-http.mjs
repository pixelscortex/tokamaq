import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { WebSocketTransport } from "../../sdk/src/index.ts";

const [binary, directory] = process.argv.slice(2);
const token = randomBytes(32).toString("hex");
const runner = spawn(
  binary,
  ["--desktop", "--data", join(directory, "store"), "--plugins", join(directory, "plugins")],
  {
    stdio: ["pipe", "pipe", "pipe"],
  },
);
const exited = new Promise((resolve) => runner.once("exit", resolve));
const logs = [];
for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (chunk) => logs.push(chunk));
const grants = [];
let socket;
let startup;
try {
  const ready = new Promise((resolve, reject) => {
    runner.once("error", reject);
    runner.once("exit", () => reject(new Error("Runner exited before it was ready")));
    createInterface({ input: runner.stdout }).on("line", (line) => {
      const match = /^Tokamaq listening on (ws:\/\/127\.0\.0\.1:\d+\/ws)$/.exec(line);
      if (match) resolve(match[1]);
    });
  });
  runner.stdin.write(token + "\n");
  const ws = await Promise.race([
    ready,
    new Promise((_, reject) => {
      startup = setTimeout(() => reject(new Error("Runner did not start")), 20_000);
    }),
  ]);
  clearTimeout(startup);
  socket = new WebSocket(ws, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const client = new WebSocketTransport(socket);
  const origin = new URL(ws.replace(/^ws:/, "http:")).origin;
  const route = `${origin}/plugins/http-proxy/delegated`;
  const thread = "chat/threads:fixture";
  const mint = async (ttl = 60_000, threaded = true) => {
    const value = threaded
      ? await client.action("http-proxy/ops:mint", { thread, ttl })
      : await client.action("http-proxy/ops:mintHere", { ttl });
    assert.ok(typeof value === "string" && /^[0-9a-f]{64}$/.test(value), "Expected an opaque grant");
    grants.push(value);
    return value;
  };
  const request = (value, url = route) =>
    fetch(url, { headers: value === undefined ? {} : { "tokamaq-caller-grant": value } });
  const reject = async (value, reason, url) => {
    const response = await request(value, url);
    assert.equal(response.status, 401, reason);
    assert.ok(!(await response.text()).includes(value), "Credential leaked in the response");
  };
  const identity = await client.query("auth:caller", {});
  const grant = await mint();
  const response = await request(grant);
  assert.equal(response.status, 200);
  const report = await response.json();
  for (const result of [report.own, report.recorded, report.placed, report.foreign]) {
    assert.deepEqual(result, { ...identity, threadId: thread, depth: 0 });
  }
  assert.equal(report.result, "Unknown public function");
  assert.deepEqual(
    (await client.query("http-peer/ops:recorded", {})).map(({ label, member }) => [label, member]),
    [["from HTTP", identity.user.id]],
  );
  for (const functions of [
    report.functions,
    await client.query("http-proxy/ops:catalog", {}),
    (await client.plugins()).functions,
  ]) {
    assert.deepEqual(
      functions.find(({ name }) => name === "http-peer/ops:record"),
      {
        name: "http-peer/ops:record",
        kind: "mutation",
        visibility: "public",
        description: "Save the calling member.",
        tool: "save",
        args: { kind: "object", fields: { label: { kind: "string" } } },
      },
    );
    const caller = functions.find(({ name }) => name === "http-peer/ops:caller");
    assert.equal(caller.on, "caller");
    assert.equal(caller.tool, "whoami");
    assert.equal(caller.description, "Say who is calling.", "An action keeps its description");
    const recorded = functions.find(({ name }) => name === "http-peer/ops:recorded");
    assert.equal(recorded.kind, "query", "An unregistered query stays public");
    assert.ok(!Object.hasOwn(recorded, "tool"));
    assert.ok(!functions.some(({ name }) => /:(secret|restricted|maintenance)$/.test(name)));
  }
  for (const name of ["secret", "restricted", "maintenance", "unknown"]) {
    await assert.rejects(
      client.action("http-proxy/ops:callByName", { name: `http-peer/ops:${name}`, args: {} }),
      /Unknown public function/,
    );
  }
  await assert.rejects(client.query("http-peer/ops:deniedList", {}), /functions:list/);
  await assert.rejects(client.action("http-untrusted/ops:deniedCall", {}), /functions:call/);
  await assert.rejects(client.query("http-proxy/ops:blockedWrite", {}), /Queries cannot call mutations/);
  await assert.rejects(
    client.action("http-proxy/ops:callByName", { name: "http-peer/ops:record", args: {} }),
    /label/,
  );
  await assert.rejects(client.action("http-peer/ops:deniedMint", {}), /caller-grants:manage/);
  await assert.rejects(client.query("http-proxy/ops:transactionMint", {}), /only be managed in actions/);
  await assert.rejects(
    client.mutation("http-proxy/ops:transactionRevoke", { grant }),
    /only be managed in actions/,
  );
  await assert.rejects(client.action("http-proxy/ops:cycle", {}), /depth limit/i);
  await assert.rejects(
    client.mutation("http-proxy/ops:failAcrossPlugins", {}),
    /cross-plugin mutation failed/,
  );
  assert.ok(
    !(await client.query("http-peer/ops:recorded", {})).some(({ label }) => label === "must roll back"),
  );

  const threadless = await mint(60_000, false);
  const withArgument = await (
    await request(threadless, route + "?" + new URLSearchParams({ thread }))
  ).json();
  for (const result of [withArgument.own, withArgument.placed, withArgument.foreign]) {
    assert.deepEqual(result, { ...identity, depth: 0 });
  }
  const laundering = await fetch(`${origin}/plugins/http-proxy/laundering`, {
    method: "POST",
    headers: { "tokamaq-caller-grant": threadless },
    body: grant,
  });
  assert.equal(laundering.status, 200);
  for (const { mint, revoke } of await laundering.json()) {
    assert.match(mint, /require an active signed-in caller/);
    assert.match(revoke, /require an active signed-in caller/);
  }

  await refuseLateNestedWrite(grant, () => client.action("http-proxy/ops:revoke", { grant }));
  const short = await mint(1000);
  await refuseLateNestedWrite(short, () => Bun.sleep(1020));
  assert.ok(!(await client.query("http-peer/ops:recorded", {})).some(({ label }) => label === "too late"));

  async function refuseLateNestedWrite(credential, invalidate) {
    const { promise, resolve } = Promise.withResolvers();
    const gate = createServer((_, response) => resolve(response));
    await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
    try {
      const url =
        `${origin}/plugins/http-proxy/hold?` +
        new URLSearchParams({
          gate: `http://127.0.0.1:${gate.address().port}/`,
        });
      const done = request(credential, url);
      await Promise.race([
        promise,
        done.then((r) => {
          throw new Error(`Action did not wait: ${r.status}`);
        }),
      ]);
      await invalidate();
      (await promise).end();
      const response = await done;
      assert.equal(response.status, 200);
      assert.match(await response.json(), /Invalid caller grant/);
    } finally {
      gate.close();
      gate.closeAllConnections();
    }
  }

  const anonymous = await (await request()).json();
  assert.equal(anonymous.own.user, null);
  assert.equal(anonymous.own.device, null);
  assert.match(anonymous.result, /requires a signed-in caller/);
  await reject("malformed fixture grant", "malformed grant");
  await reject(grant, "wrong plugin", `${origin}/plugins/http-peer/ready`);
  assert.equal(await client.action("http-proxy/ops:revoke", { grant }), false);
  await reject(grant, "revoked grant");
  const expired = await mint(1);
  await Bun.sleep(20);
  await reject(expired, "expired grant");
  const issued = [];
  for (let index = 0; index < 63; index++) issued.push(await mint());
  await assert.rejects(client.action("http-proxy/ops:mintHere", { ttl: 60_000 }), /this plugin and member/);
  for (const grant of issued) assert.equal(await client.action("http-proxy/ops:revoke", { grant }), true);
  assert.equal(await client.action("http-proxy/ops:revoke", { grant: threadless }), true);

  const local = await client.continueLocalCall(
    "action",
    "http-proxy/ops:mint",
    { thread, ttl: 60_000 },
    { depth: 0, thread: null },
    undefined,
    true,
  );
  assert.equal(local.destination, "callerWindowRunner");
  const callerOperation = (operation, payload, plugin = "http-proxy", kind = "query") =>
    client.continueLocalCall(
      kind,
      "tokamaq:callerOperation",
      { plugin, operation, payload },
      {
        ...local.note,
        depth: 15,
      },
    );
  assert.ok(
    (await callerOperation("functions.list", {})).some(({ name }) => name === "http-peer/ops:record"),
  );
  const localGrant = await callerOperation("callerGrant.mint", { ttlMs: 60_000 });
  grants.push(localGrant);
  assert.equal((await request(localGrant)).status, 200);
  assert.equal(await callerOperation("callerGrant.revoke", { grant: localGrant }), true);
  await assert.rejects(callerOperation("functions.list", {}, "http-peer"), /matching caller action/);
  await assert.rejects(
    callerOperation("functions.call", { name: "http-peer/ops:recorded", args: {} }),
    /depth limit/i,
  );
  const withoutPermission = await client.continueLocalCall(
    "action",
    "http-peer/ops:caller",
    {},
    { depth: 0, thread: null },
    undefined,
    true,
  );
  assert.equal(withoutPermission.destination, "callerWindowRunner");
  await assert.rejects(
    client.continueLocalCall(
      "query",
      "tokamaq:callerOperation",
      { plugin: "http-peer", operation: "callerGrant.mint", payload: { ttlMs: 60_000 } },
      withoutPermission.note,
    ),
    /caller-grants:manage/,
  );
  client.finishWindowAction(withoutPermission.requestId);
  const pending = await mint();
  const reload = (plugin) =>
    fetch(`${origin}/plugins/${plugin}/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  assert.equal((await reload("http-peer")).status, 200);
  assert.equal((await request(pending)).status, 200, "Reloading another plugin keeps the grant");
  assert.equal((await reload("http-proxy")).status, 200);
  await reject(pending, "reloaded plugin grant");
  await assert.rejects(callerOperation("functions.list", {}), /retired plugin build/);
  client.finishWindowAction(local.requestId);
} finally {
  clearTimeout(startup);
  socket?.close();
  runner.stdin.end();
  const kill = setTimeout(() => runner.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(kill);
  const output = Buffer.concat(logs).toString();
  for (const grant of grants) assert.ok(!output.includes(grant), "Credential leaked in the Runner logs");
}
