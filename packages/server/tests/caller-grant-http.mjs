import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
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
  const mint = async (ttl = 60_000) => {
    const value = await client.action("http-proxy/ops:mint", { thread, ttl });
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
        args: { kind: "object", fields: { label: { kind: "string" } } },
      },
    );
    assert.equal(functions.find(({ name }) => name === "http-peer/ops:caller").on, "caller");
    assert.ok(!functions.some(({ name }) => /:(secret|restricted|maintenance)$/.test(name)));
  }
  for (const name of ["secret", "restricted", "maintenance", "unknown"]) {
    await assert.rejects(
      client.action("http-proxy/ops:callByName", { name: `http-peer/ops:${name}`, args: {} }),
      /Unknown public function/,
    );
  }
  await assert.rejects(client.query("http-peer/ops:deniedList", {}), /functions:list/);
  await assert.rejects(client.action("http-peer/ops:deniedCall", {}), /functions:call/);
  await assert.rejects(client.query("http-proxy/ops:blockedWrite", {}), /Queries cannot call mutations/);
  await assert.rejects(
    client.action("http-proxy/ops:callByName", { name: "http-peer/ops:record", args: {} }),
    /label/,
  );
  const anonymous = await (await request()).json();
  assert.equal(anonymous.own.user, null);
  assert.equal(anonymous.own.device, null);
  assert.match(anonymous.result, /requires a signed-in caller/);
  await reject("malformed fixture grant", "malformed grant");
  await reject(grant, "wrong plugin", `${origin}/plugins/http-peer/ready`);
  assert.equal(await client.action("http-proxy/ops:revoke", { grant }), true);
  await reject(grant, "revoked grant");
  const expired = await mint(1);
  await Bun.sleep(20);
  await reject(expired, "expired grant");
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
