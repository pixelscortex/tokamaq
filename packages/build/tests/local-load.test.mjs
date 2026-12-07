import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { connect, within } from "../../../e2e/fake-agent/harness.mjs";
import { cleanScratch } from "../../runner/tests/support/scratch.mjs";
import { createApi } from "../../sdk/src/index.ts";
import { workspace } from "./plugin-fixtures.mjs";

function binaries() {
  const override = process.env.TOKAMAQ_LOCAL_LOAD_TEST_BIN_DIR;
  if (override) return resolve(override);
  const target = resolve(workspace, process.env.CARGO_TARGET_DIR ?? "target");
  const built = Bun.spawnSync(
    [
      "cargo",
      "build",
      "--locked",
      "--jobs",
      "4",
      "-p",
      "server",
      "-p",
      "tokamaq-runner",
      "-p",
      "tokamaq-plugin-host",
    ],
    { cwd: workspace, stdout: "inherit", stderr: "inherit" },
  );
  assert.equal(built.exitCode, 0, "Build the disposable Runner and scaffolder");
  return join(target, "debug");
}

async function startRunner(bin, scratch, data, plugins, token) {
  const key = join(scratch, "owner-token");
  await writeFile(key, token, { mode: 0o600 });
  const runner = Bun.spawn(
    [
      join(bin, "tokamaq-runner"),
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--plugins",
      plugins,
      "--token-file",
      key,
    ],
    {
      env: {
        ...process.env,
        HOME: scratch,
        TOKAMAQ_PLUGIN_HOST: join(bin, "tokamaq-plugin-host"),
        TOKAMAQ_SERVER_DIR: data,
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const url = Promise.withResolvers();
  void (async () => {
    const reader = runner.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let output = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        output += value;
        const match = output.match(/ws:\/\/127\.0\.0\.1:\d+\/ws/);
        if (match) url.resolve(match[0]);
      }
      url.reject(new Error(`Runner exited before publishing discovery: ${output}`));
    } catch (error) {
      url.reject(error);
    }
  })();
  return { runner, url: within(url.promise, "Runner readiness") };
}

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "loads a scaffold outside the workspace, reports a failed build, and clears it on a good load",
  async () => {
    const bin = binaries();
    const scratch = await mkdtemp(join(tmpdir(), "tokamaq-plugin-load-"));
    const data = join(scratch, "data");
    const plugins = join(scratch, "plugins");
    const source = join(scratch, "abc");
    const token = randomBytes(32).toString("hex");
    const cleanup = [];
    let runner;
    try {
      await mkdir(plugins);
      const started = await startRunner(bin, scratch, data, plugins, token);
      runner = started.runner;
      const address = await started.url;
      const client = await connect(address, { token, cleanup });
      const base = `http://${new URL(address).host}`;
      const control = (await readFile(join(data, "runner.control"), "utf8")).trim();
      const catalog = async () => {
        const response = await fetch(`${base}/plugins`, {
          headers: { authorization: `Bearer ${control}` },
          proxy: "",
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.equal((await catalog()).plugins.length, 0);
      const scaffold = Bun.spawnSync([join(bin, "tokamaq-server"), "plugin", "create", source]);
      assert.equal(scaffold.exitCode, 0, scaffold.stderr.toString());
      const load = () => {
        const result = Bun.spawnSync(
          [process.execPath, join(workspace, "packages/build/src/plugin.ts"), "load", source],
          { cwd: scratch, env: { ...process.env, TOKAMAQ_SERVER_DIR: data }, timeout: 40_000 },
        );
        return {
          status: result.exitCode,
          out: result.stdout.toString().trim(),
          err: result.stderr.toString(),
        };
      };
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });
      const first = load();
      assert.equal(first.status, 0, first.err);
      assert.match(first.out, /^loaded abc [a-f0-9]{64}$/);
      assert.ok(first.err.includes(`Runner: ${base}`), first.err);
      const ref = createApi("abc").hello.read;
      assert.match(await client.query(ref, {}), /^Hello, .+!$/);
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });

      const hello = join(source, "src/server/hello.ts");
      await writeFile(hello, "export const broken = ;\n");
      const broken = load();
      assert.equal(broken.status, 1, broken.err);
      assert.equal(broken.out, "failed build");
      assert.match(broken.err, /hello\.ts:1:\d+: Unexpected ;/);
      const after = await catalog();
      assert.equal(after.revision, first.out.split(" ")[2]);
      assert.equal(after.problems.abc.phase, "build");
      assert.ok(broken.err.includes(after.problems.abc.message), after.problems.abc.message);
      assert.match(await client.query(ref, {}), /^Hello, .+!$/);

      await writeFile(
        hello,
        'import { query } from "@tokamaq/sdk";\nexport const read = query({ handler: () => "updated" });\n',
      );
      const fixed = load();
      assert.equal(fixed.status, 0, fixed.err);
      assert.notEqual(fixed.out, first.out);
      assert.match(fixed.out, /^loaded abc [a-f0-9]{64}$/);
      assert.deepEqual((await catalog()).problems, {});
      assert.equal(await client.query(ref, {}), "updated");
    } finally {
      for (const close of cleanup) close();
      if (runner) {
        runner.kill("SIGTERM");
        await within(runner.exited, "Runner shutdown");
      }
      await cleanScratch(scratch);
    }
  },
  240_000,
);
