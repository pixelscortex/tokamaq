// proto run bun -- e2e/publication/run.mjs [server] [runner] [plugin-host]
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { post, startServer, within, workspace } from "../fake-agent/harness.mjs";
import { startRunner } from "../fake-agent/start-runner.ts";
import { cleanScratch } from "../../packages/runner/tests/support/scratch.mjs";
import { buildProbe } from "./fixture.mjs";
import { machineProxy } from "./faults.mjs";
import { beginPaintTrace } from "./paint.mjs";

for (const name of Object.keys(process.env)) {
  if (/^(TOKAMAQ_|SURREAL|AWS_|TIGRIS_|R2_)/.test(name)) delete process.env[name];
}
const temp = await mkdtemp(join(workspace, "target/publication-"));
const plugins = join(temp, "plugins");
const cleanup = [],
  servers = [];
const binary = (i, name) => resolve(process.argv[i] ?? join(workspace, "target/debug/tokamaq-" + name));
const ownerToken = randomBytes(32).toString("hex");
const env = { TOKAMAQ_PLUGIN_HOST: binary(4, "plugin-host") };
const measure = process.env.PROBE_COMMITS === "1";
const commits = [];
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
const quantiles = (samples, key) => {
  const sorted = samples.map((s) => s[key]).sort((a, b) => a - b);
  return [0.5, 0.95].map((p) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(1)));
};
const metrics = (samples) => ({
  n: samples.length,
  submitMs: quantiles(samples, "submit"),
  noticeMs: quantiles(samples, "notice"),
  commitToPaintMs: measure ? quantiles(samples, "commitToPaint") : undefined,
});
try {
  const [api, serverSha, runnerSha, hostSha] = await Promise.all([
    buildProbe(plugins),
    digest(binary(2, "server")),
    digest(binary(3, "runner")),
    digest(env.TOKAMAQ_PLUGIN_HOST),
  ]);
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "browser.mjs")],
    plugins: [
      {
        name: "fixture",
        setup(build) {
          build.onResolve({ filter: /^probe-api$/ }, () => ({ path: api }));
        },
      },
    ],
    target: "browser",
    format: "iife",
  });
  if (!result.success) throw new AggregateError(result.logs, "Browser bundle failed");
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
  const proxy = machineProxy(address);
  cleanup.push(proxy.close);
  const origin = new URL(address.replace(/^ws:/, "http:")).origin;
  const runner = await startRunner({
    binary: binary(3, "runner"),
    directory: join(temp, "runner"),
    plugins,
    env: { ...env, TOKAMAQ_ALLOWED_ORIGINS: origin, ...(measure && { TOKAMAQ_PROBE_COMMITS: "1" }) },
    onStderrLine: measure
      ? (line) => {
          const timestamp = /^TOKAMAQ_PROBE_COMMIT_US (\d+)$/.exec(line);
          if (timestamp) commits.push(Number(timestamp[1]));
        }
      : undefined,
  });
  cleanup.push(runner.stop);
  const mac = await post(address, "/auth/owner", ownerToken, { deviceName: "Mac" });
  const phone = await post(address, "/auth/owner", ownerToken, { deviceName: "Phone" });
  await runner.setRemote({ origin: proxy.origin, key: mac.key });
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  async function mount() {
    await page.goto(origin);
    await page.addScriptTag({ content: await result.outputs[0].text() });
    assert.deepEqual(errors, []);
    await page.evaluate((input) => window.mount(input), {
      address,
      workspace: proxy.origin.replace(/^http:/, "ws:") + "/ws",
      mac: mac.key,
      phone: phone.key,
      endpoint: runner.endpoint,
    });
  }
  await mount();
  let step = 0;
  const advance = () =>
    within(
      page.evaluate((n) => window.advance(n), ++step),
      "local update " + step,
    );
  const status = () => page.evaluate(() => window.statusOfProbe());
  const catchUp = async () => {
    await page.waitForFunction(
      (n) => {
        const { desktop, second, pending } = window.statusOfProbe();
        return desktop.at(-1) === "Output " + n && second.at(-1) === "Output " + n && !pending;
      },
      step,
      { timeout: 15000 },
    );
    assert.deepEqual((await status()).errors, []);
  };
  await advance(); // Publish initial producer identity before recording.
  await catchUp();
  const finishTrace = measure && (await beginPaintTrace(page, commits));
  const baseline = [],
    delayed = [],
    blocked = [];
  for (let i = 0; i < 30; i++) baseline.push(await advance());
  await catchUp();
  async function hold(ms, samples, count) {
    const previous = step;
    const started = proxy.delayNext(ms);
    samples.push(await advance());
    await within(started, "publication intercepted");
    const start = performance.now();
    for (let i = 1; i < count; i++) {
      // Include output nine seconds into the stall, not just its first second.
      await Bun.sleep(Math.max(0, start + i * 310 - performance.now()));
      samples.push(await advance());
    }
    assert.ok(
      samples.every((s) => s.pending),
      "Local output should remain ahead",
    );
    assert.equal((await status()).second.at(-1), "Output " + previous);
    await catchUp();
    assert.ok(proxy.state.held.at(-1) >= ms, "Publication hold ended early");
  }
  for (let i = 0; i < 8; i++) await hold(500, delayed, 1);
  await hold(10000, blocked, 30);
  const before = proxy.state.connections;
  proxy.state.dropNext = true;
  await advance();
  await catchUp();
  const retryDeadline = performance.now() + 20000;
  while (proxy.state.accepted.filter((n) => n === step).length < 2) {
    assert.ok(performance.now() < retryDeadline, "acknowledgement retry");
    await Bun.sleep(25);
  }
  assert.equal(proxy.state.dropped, step);
  assert.ok(proxy.state.connections > before);
  await advance();
  await catchUp();
  const observed = await status();
  if (finishTrace) await finishTrace([...baseline, ...delayed, ...blocked], step);
  const sequence = Array.from({ length: step }, (_, i) => i + 1);
  assert.deepEqual(
    observed.desktop,
    sequence.map((n) => "Output " + n),
  );
  const second = observed.second.map((value) => Number(value.slice(7)));
  assert.ok(second.every((n, i) => n > (second[i - 1] ?? 0)));
  assert.equal(second.filter((n) => n === proxy.state.dropped).length, 1);
  const receipts = await page.evaluate(() => window.receipts());
  assert.deepEqual(
    receipts.sort((a, b) => a - b),
    sequence,
  );
  let expiredMs;
  if (process.env.PROBE_GRACE === "1") {
    const start = performance.now();
    proxy.disconnect();
    assert.ok((await advance()).pending);
    await Bun.sleep(40000);
    assert.ok((await advance()).pending);
    await page.waitForFunction(
      (n) => {
        const { desktop, second, pending } = window.statusOfProbe();
        return desktop.at(-1) === "Output " + n && second.at(-1) === "Output " + n && !pending;
      },
      sequence.length,
      { timeout: 10000 },
    );
    expiredMs = Math.round(performance.now() - start);
    assert.ok(expiredMs >= 44900 && expiredMs < 50000);
    await assert.rejects(
      within(
        page.evaluate((n) => window.advance(n), step + 1),
        "refuse expired write",
      ),
      /machineOffline/,
    );
    proxy.reconnect();
    await page.waitForFunction((n) => window.statusOfProbe().second.at(-1) === "Output " + n, step, {
      timeout: 60000,
    });
    await catchUp();
    const recovered = await page.evaluate(() => window.receipts());
    assert.deepEqual(
      recovered.sort((a, b) => a - b),
      [...sequence, step - 1, step],
    );
    // The expired subscription has retired. Obtain a fresh local binding.
    await mount();
    await catchUp();
  }
  const rejectionHold = proxy.delayNext(400);
  const rejected = await within(
    page.evaluate((n) => window.advance(n, true), step + 1),
    "pending rejected preview",
  );
  assert.ok(rejected.pending);
  await within(rejectionHold, "rejected publication intercepted");
  await page.waitForFunction(() => window.statusOfProbe().publication === "rejected", null, {
    timeout: 5000,
  });
  const after = await status();
  assert.equal(after.desktop.at(-1), "Output " + step);
  assert.equal(after.second.at(-1), "Output " + step);
  assert.equal(after.pending, false);
  assert.deepEqual(after.errors, []);
  assert.equal((await page.evaluate(() => window.receipts())).length, step);
  await mount();
  await page.waitForFunction(() => window.statusOfProbe().publication === "rejected", null, {
    timeout: 5000,
  });
  assert.deepEqual(
    (await status()).desktop,
    ["Output " + step],
    "Rejected preview resurfaced after reopening",
  );
  assert.deepEqual([...errors, ...proxy.state.errors], []);
  process.stdout.write(
    JSON.stringify({
      chromium: browser.version(),
      bun: Bun.version,
      serverSha,
      runnerSha,
      hostSha,
      baseline: metrics(baseline),
      delayed: metrics(delayed),
      blocked: metrics(blocked),
      holdMs: proxy.state.held.map(Math.round),
      localSteps: observed.desktop.length,
      sharedRenders: second.length,
      receipts: receipts.length,
      dropped: proxy.state.dropped,
      connections: proxy.state.connections,
      expiredMs,
      rejected: after.publication === "rejected",
    }) + "\n",
  );
} finally {
  for (const stop of cleanup.reverse()) await stop();
  for (const server of servers) {
    server.kill();
    await server.exited;
  }
  await cleanScratch(temp);
}
