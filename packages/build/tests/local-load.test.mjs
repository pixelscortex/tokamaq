import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { connect, watchQuery, within } from "../../../e2e/fake-agent/harness.mjs";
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

const command = join(workspace, "packages/build/src/plugin.ts");
const posixOnly = test.skipIf(!["darwin", "linux"].includes(process.platform));
const esmConfig = `import { fileURLToPath } from "node:url";
import { tokamaq } from "@tokamaq/build/vite";
export default { root: fileURLToPath(new URL(".", import.meta.url)), plugins: [tokamaq()] };
`;

posixOnly(
  "builds an external ESM config, keeps the good revision through both failure phases, and updates a live query",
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
      const catalog = async () => {
        const control = (await readFile(join(data, "runner.control"), "utf8")).trim();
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
      await writeFile(join(source, "vite.config.ts"), esmConfig);
      const load = () => {
        const result = Bun.spawnSync([process.execPath, command, "load", source], {
          cwd: scratch,
          env: { ...process.env, TOKAMAQ_SERVER_DIR: data },
          timeout: 40_000,
        });
        return {
          status: result.exitCode,
          out: result.stdout.toString().trim(),
          err: result.stderr.toString(),
        };
      };
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });
      const scaffolded = load();
      assert.equal(scaffolded.status, 0, scaffolded.err);
      assert.match(scaffolded.out, /^loaded abc [a-f0-9]{64}$/);
      assert.ok(scaffolded.err.includes(`Runner: ${base}`), scaffolded.err);
      const starter = createApi("abc");
      assert.deepEqual(await client.query(starter.threads.list, {}), []);
      const id = await client.mutation(starter.threads.create, { title: "Keep on reload" });
      const ref = starter.hello.read;
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });

      const hello = join(source, "src/server/hello.ts");
      const writeRevision = (v) =>
        writeFile(
          hello,
          `import { server } from "@tokamaq/sdk";
export const read = server.query({ handler: () => ({ v: ${v} }) });
`,
        );
      await writeRevision(1);
      const first = load();
      assert.equal(first.status, 0, first.err);
      const pid = runner.pid;
      const live = watchQuery(client, ref, {}, cleanup);
      await live.until("first revision on the open subscription", (value) => value.v === 1);
      const descriptor = join(source, "plugin.ts");
      const originalDescriptor = await readFile(descriptor, "utf8");
      const manifest = join(plugins, "abc/manifest.json");
      const originalManifest = await readFile(manifest, "utf8");
      await writeFile(hello, "export const broken = ;\n");
      const broken = load();
      assert.equal(broken.status, 1, broken.err);
      assert.equal(broken.out, "failed build");
      assert.match(broken.err, /hello\.ts:1:\d+: TS1109: Expression expected\./);
      const after = await catalog();
      assert.equal(after.revision, first.out.split(" ")[2]);
      assert.equal(after.problems.abc.phase, "build");
      // The catalog prepends a relative, author-facing headline to the
      // compiler's stderr (which also includes absolute paths and frames).
      const problem = after.problems.abc.message;
      const headline = "src/server/hello.ts:1:23: TS1109: Expression expected.";
      assert.equal(problem.split("\n", 1)[0].replaceAll("\\", "/"), headline);
      const detail = problem.slice(problem.indexOf("\n\n") + 2);
      assert.ok(detail.includes("TS1109: Expression expected.") && broken.err.includes(detail), problem);
      assert.equal(await readFile(manifest, "utf8"), originalManifest);
      const afterBuild = await client.query(ref, {});
      assert.deepEqual(afterBuild, { v: 1 });

      await writeRevision(2);
      await writeFile(
        descriptor,
        originalDescriptor.replace("permissions: []", 'permissions: ["net:example.com"]'),
      );
      const refused = load();
      assert.equal(refused.status, 1, refused.err);
      assert.equal(refused.out, "failed load");
      assert.match(refused.err, /Permissions changed for abc.*bump its version/);
      assert.equal((await catalog()).problems.abc.phase, "load");
      assert.equal((await catalog()).revision, first.out.split(" ")[2]);
      assert.equal(await readFile(manifest, "utf8"), originalManifest);
      const afterLoad = await client.query(ref, {});
      assert.deepEqual(afterLoad, { v: 1 });

      await writeFile(descriptor, originalDescriptor);
      const fixed = load();
      assert.equal(fixed.status, 0, fixed.err);
      assert.notEqual(fixed.out, first.out);
      assert.match(fixed.out, /^loaded abc [a-f0-9]{64}$/);
      assert.deepEqual((await catalog()).problems, {});
      const updated = await live.until("new revision on the existing subscription", (value) => value.v === 2);
      assert.equal((await client.query(starter.threads.list, {}))[0]._id, id);
      assert.equal(runner.pid, pid);
      assert.equal(runner.exitCode, null);
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });
      console.log(
        `local-load E2E: ${broken.out} → ${JSON.stringify(afterBuild)}; ${refused.out} → ${JSON.stringify(afterLoad)}; ${fixed.out} → ${JSON.stringify(updated)} on the open subscription; same Runner PID ${pid}; problems cleared`,
      );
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

async function until(check, label) {
  const end = Date.now() + 15_000;
  do {
    const value = await check();
    if (value) return value;
    await Bun.sleep(25);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

posixOnly(
  "watch coalesces overlapping edits, warns before reloading code, and cleans up on Ctrl-C",
  async () => {
    const bin = binaries();
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "tokamaq-watch-load-")));
    const source = join(scratch, "code");
    const dependencyDir = join(scratch, "dependencies");
    const held = Promise.withResolvers();
    const warning = Promise.withResolvers();
    let requests = 0;
    let cli;
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        assert.equal(new URL(request.url).pathname, "/plugins/local");
        assert.equal(request.headers.get("authorization"), "Bearer control");
        const { folder } = await request.json();
        assert.equal(folder, join(source, "dist"));
        const n = ++requests;
        if (n === 1) await within(warning.promise, "warning before the first reload completes");
        if (n === 2) await held.promise;
        return Response.json({ id: "code", revision: String(n) });
      },
    });
    try {
      await mkdir(dependencyDir);
      const scaffold = Bun.spawnSync([join(bin, "tokamaq-server"), "plugin", "create", source]);
      assert.equal(scaffold.exitCode, 0, scaffold.stderr.toString());
      await symlink(join(dependencyDir, "tokamaq-build-stale1"), join(source, "node_modules"), "dir");
      await writeFile(
        join(scratch, "runner.json"),
        JSON.stringify({ url: `ws://127.0.0.1:${mock.port}/ws` }),
      );
      await writeFile(join(scratch, "runner.control"), "control", { mode: 0o600 });
      const pause = join(scratch, "pause");
      const compilerPid = join(scratch, "compiler.pid");
      const config = esmConfig.replace(
        "plugins: [tokamaq()]",
        `plugins: [{ name: "hold-compiler", async buildStart() {
        const fs = await import("node:fs");
        if (fs.existsSync(${JSON.stringify(pause)})) {
          fs.writeFileSync(${JSON.stringify(compilerPid)}, String(process.pid));
          await new Promise(resolve => setTimeout(resolve, 30000));
        }
      } }, tokamaq()]`,
      );
      await writeFile(join(source, "vite.config.ts"), config);
      cli = Bun.spawn([process.execPath, command, "load", source, "--watch"], {
        cwd: scratch,
        env: { ...process.env, TOKAMAQ_SERVER_DIR: scratch, TMPDIR: dependencyDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      let stdout = "";
      let stderr = "";
      const collect = async (stream, write) => {
        for await (const chunk of stream.pipeThrough(new TextDecoderStream())) write(chunk);
      };
      const drained = Promise.all([
        collect(cli.stdout, (chunk) => (stdout += chunk)),
        collect(cli.stderr, (chunk) => {
          stderr += chunk;
          if (stderr.includes("Warning: loading code can interrupt the current turn")) warning.resolve();
        }),
      ]);

      await until(() => stdout.includes("loaded code 1"), "initial load");
      assert.match(stderr, /Warning: loading code can interrupt the current turn/);
      const hello = join(source, "src/server/hello.ts");
      const edit = (value) =>
        writeFile(
          hello,
          `import { server } from "@tokamaq/sdk";
export const read = server.query({ handler: () => ${JSON.stringify(value)} });
`,
        );
      await edit("one change");
      await until(() => requests === 2, "one source edit triggers one load");
      await edit("queued one");
      await Bun.sleep(400);
      await edit("queued two");
      await Bun.sleep(400);
      assert.equal(requests, 2);
      held.resolve();
      await until(() => stdout.includes("loaded code 3"), "one load for the overlapping edits");
      await Bun.sleep(600);
      assert.equal(requests, 3);

      await writeFile(pause, "");
      await edit("compile until Ctrl-C");
      const compiler = Number(
        await until(() => readFile(compilerPid, "utf8").catch(() => undefined), "compiler started"),
      );
      cli.kill("SIGINT");
      assert.equal(await within(cli.exited, "watcher shutdown"), 0, stderr);
      await drained;
      assert.throws(() => process.kill(compiler, 0), { code: "ESRCH" });
      await assert.rejects(access(join(source, "node_modules")), { code: "ENOENT" });
      assert.deepEqual(await readdir(dependencyDir), []);
      assert.deepEqual(stdout.trim().split("\n"), ["loaded code 1", "loaded code 2", "loaded code 3"]);
    } finally {
      held.resolve();
      mock.stop(true);
      if (cli?.exitCode === null) {
        cli.kill("SIGTERM");
        await within(cli.exited, "watcher cleanup");
      }
      await cleanScratch(scratch);
    }
  },
  60_000,
);

test("watch resumes after an unexpected load rejection", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "tokamaq-watch-rejection-"));
  try {
    const script = `
      import { writeFile } from "node:fs/promises";
      import { watchSource } from ${JSON.stringify(command)};
      let first = true;
      const stop = watchSource(${JSON.stringify(scratch)}, async () => {
        if (first) {
          first = false;
          setTimeout(() => writeFile(${JSON.stringify(join(scratch, "edit.ts"))}, "edit"), 300);
          throw new Error("unexpected load rejection");
        }
        console.log("loaded after rejection");
        stop();
        return true;
      });
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], { timeout: 8000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.match(result.stderr.toString(), /unexpected load rejection/);
    assert.equal(result.stdout.toString().trim(), "loaded after rejection");
  } finally {
    await cleanScratch(scratch);
  }
}, 10_000);
