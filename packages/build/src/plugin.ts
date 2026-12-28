#!/usr/bin/env bun
/** Build source and ask the loopback Runner to publish it, or check it in an isolated one. */
import { spawn, type ChildProcess } from "node:child_process";
import { watch } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readDescriptor } from "./descriptor.ts";
import { withHeadline } from "./problem-headline.ts";

const builder = fileURLToPath(new URL("./build.ts", import.meta.url));
const require = createRequire(import.meta.url);
const interrupted = new Set(["ai", "claude", "codex", "chat", "code"]);
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(id);

async function json(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function dataFolders() {
  if (process.env.TOKAMAQ_SERVER_DIR) return [resolve(process.env.TOKAMAQ_SERVER_DIR)];
  if (process.platform === "darwin") {
    return ["Tokamaq", "Tokamaq.dev"].map((name) =>
      join(homedir(), "Library/Application Support", `com.pixelscortex.${name}`),
    );
  }
  if (process.platform === "linux") {
    return ["tokamaq", "tokamaq.dev"].map((name) =>
      join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), name),
    );
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData/Local");
    return ["Tokamaq", "Tokamaq.dev"].map((name) => join(localAppData, "pixelscortex", name, "data"));
  }
  throw new Error("Set TOKAMAQ_SERVER_DIR to the running Runner's data folder");
}

type Runner = { origin: URL; token: string };

async function connect(): Promise<Runner> {
  const folders = dataFolders();
  for (const data of folders) {
    const discovery = join(data, "runner.json");
    let info;
    try {
      info = await json(discovery);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const url = new URL(String(info.url));
    if (
      url.protocol !== "ws:" ||
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.username ||
      url.password ||
      !url.port
    ) {
      throw new Error(`${discovery} does not point at a loopback Runner`);
    }
    const origin = new URL(`http://${url.host}`);
    if (origin.hostname === "localhost") origin.hostname = "127.0.0.1";
    const control = join(data, "runner.control");
    const stat = await lstat(control);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
      throw new Error(`${control} must be a private regular file`);
    }
    const token = (await readFile(control, "utf8")).trim();
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("Invalid Runner control credential");
    console.error(`Runner: ${origin.origin} (${data})`);
    return { origin, token };
  }
  throw new Error(`No running Runner found in ${folders.join(", ")}; set TOKAMAQ_SERVER_DIR`);
}

function post(runner: Runner, path: string, value: object): Promise<Record<string, unknown>> {
  const body = JSON.stringify(value);
  // node:http connects directly, never follows redirects and never retries.
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(path, runner.origin),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${runner.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(120_000)]),
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            const result = JSON.parse(text) as Record<string, unknown>;
            if (response.statusCode !== 200)
              throw new Error(typeof result.error === "string" ? result.error : text);
            resolve(result);
          } catch (error) {
            reject(
              error instanceof SyntaxError
                ? new Error(`Runner returned HTTP ${response.statusCode}: ${text.trim()}`)
                : error,
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function installedPackage(name: string, paths: readonly string[]) {
  if (name === "@tokamaq/build") return resolve(dirname(builder), "..");
  for (const location of paths) {
    const candidate = join(location, name);
    if (await exists(candidate)) return candidate;
  }
}

const fallbackPrefix = "tokamaq-build-";
const dependencyLink = process.platform === "win32" ? "junction" : "dir";
const detach = process.platform === "win32" ? rmdir : unlink;

async function hasBuildDependencies(modules: string) {
  try {
    if (!(await lstat(modules)).isSymbolicLink()) return true;
    const target = resolve(dirname(modules), await readlink(modules));
    if (
      dirname(target) === resolve(tmpdir()) &&
      /^tokamaq-build-[a-zA-Z0-9]{6}$/.test(basename(target)) &&
      !(await exists(target))
    ) {
      await detach(modules);
      return false;
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const linksTo = (link: string, target: string) =>
  readlink(link).then(
    (to) => resolve(dirname(link), to) === resolve(target),
    () => false,
  );

// The Runner refuses a report over 128 KiB and marks one it cuts at 64 KiB as truncated.
function boundedReport(message: string) {
  const bytes = Buffer.from(message, "utf8");
  if (bytes.length <= 60_000) return message;
  for (let size = 80_000; ; size -= 8_000) {
    const text = new TextDecoder().decode(bytes.subarray(0, size)).replace(/\uFFFD+$/, "");
    if (Buffer.byteLength(JSON.stringify(text)) <= 120_000) return text;
  }
}

async function withBuildDependencies<T>(root: string, build: () => Promise<T>): Promise<T> {
  const modules = join(root, "node_modules");
  if (await hasBuildDependencies(modules)) return build();

  // Existing build tools resolve packages from source (including tsconfig
  // extends, CSS imports and Bun's backend build).
  const fallback = await mkdtemp(join(tmpdir(), fallbackPrefix));
  let attached = false;
  const links: string[] = [];
  try {
    const paths = require.resolve.paths("@tokamaq/sdk") ?? [];
    for (const name of [
      "@tokamaq/build",
      "@tokamaq/sdk",
      "@tokamaq/ui",
      "@tokamaq/runtime",
      "@solidjs/web",
      "@types/node",
      "solid-js",
      "tailwindcss",
      "typescript",
      "vite",
    ]) {
      const target = await installedPackage(name, paths);
      if (!target) continue;
      const link = join(fallback, name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(target, link, dependencyLink);
      links.push(link);
    }
    await symlink(fallback, modules, dependencyLink);
    attached = true;
    return await build();
  } finally {
    // Detach only our own link: the folder may have been replaced during the build.
    if (attached && (await linksTo(modules, fallback))) await detach(modules);
    if (process.platform === "win32") {
      for (const link of links) await detach(link);
    }
    await rm(fallback, { recursive: true, force: true });
  }
}

let compiler: ChildProcess | undefined;
const shutdown = new AbortController();

function compile(root: string) {
  shutdown.signal.throwIfAborted();
  return new Promise<{ folder?: string; error: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [builder, root], {
      env: { ...process.env, TOKAMAQ_BUILD_PRINT_DIRECTORY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    compiler = child;
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      process.stderr.write(text);
      stderr += text;
    });
    let failure: Error | undefined;
    child.on("error", (error) => (failure = error));
    child.on("close", (code) => {
      compiler = undefined;
      if (failure) return reject(failure);
      if (shutdown.signal.aborted) return reject(shutdown.signal.reason);
      if (code === 0) {
        const lines = stdout.trimEnd().split("\n");
        try {
          const folder = JSON.parse(lines.pop() ?? "null") as unknown;
          if (lines.length > 0) console.error(lines.join("\n"));
          if (typeof folder !== "string") throw new Error("Missing artifact directory");
          resolve({ folder, error: "" });
        } catch (error) {
          reject(new Error("Builder did not report the artifact directory", { cause: error }));
        }
        return;
      } else if (stdout) process.stderr.write(stdout);
      resolve({ error: stderr.trim() || stdout.trim() || `Compiler exited with status ${code}` });
    });
  });
}

async function sourceId(root: string) {
  try {
    const id = readDescriptor(root)?.id;
    if (validId(id)) return id;
  } catch {
    // A broken descriptor still needs to report its build problem.
  }
  for (const path of [join(root, "dist/manifest.json"), join(root, "package.json")]) {
    try {
      const file = await json(path);
      const id =
        (file.plugin as { id?: string } | undefined)?.id ??
        (typeof file.name === "string" && file.name.replace(/^@/, "").replaceAll("/", "."));
      if (validId(id)) return id;
    } catch {
      // No previous artifact or readable package identity.
    }
  }
  const id = root.split(sep).at(-1);
  return validId(id) ? id : undefined;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function load(root: string) {
  if (shutdown.signal.aborted) return false;
  const id = await sourceId(root);
  const target = await connect().then(
    (runner) => ({ runner }),
    (error: unknown) => ({ error: reason(error) }),
  );
  let folder: string | undefined;
  let message: string;
  try {
    ({ folder, error: message } = await withBuildDependencies(root, () => compile(root)));
  } catch (error) {
    if (shutdown.signal.aborted) return false;
    message = reason(error);
    console.error(message);
  }
  if (shutdown.signal.aborted) return false;
  if (!folder) {
    if (id) {
      try {
        if (!("runner" in target)) throw new Error(target.error);
        const report = { id, phase: "build", message: boundedReport(withHeadline(message, root)) };
        await post(target.runner, "/plugins/problems", report);
      } catch (error) {
        console.error(`Could not report build problem: ${reason(error)}`);
      }
    }
    console.log("failed build");
    return false;
  }
  try {
    if (!("runner" in target)) throw new Error(target.error);
    const manifest = await json(join(folder, "manifest.json"));
    const built = (manifest.plugin as { id?: string } | undefined)?.id;
    if (!validId(built)) throw new Error("Built manifest has no valid plugin ID");
    if (interrupted.has(built)) {
      console.error(`Warning: loading ${built} can interrupt the current turn.`);
    }
    const result = await post(target.runner, "/plugins/local", { folder });
    if (result.id !== built || typeof result.revision !== "string") {
      throw new Error("Runner returned an invalid load result");
    }
    console.log(`loaded ${result.id} ${result.revision}`);
    return true;
  } catch (error) {
    if (shutdown.signal.aborted) return false;
    console.error(reason(error));
    console.log("failed load");
    return false;
  }
}

function stopCompiler(signal: NodeJS.Signals) {
  if (shutdown.signal.aborted) {
    compiler?.kill("SIGKILL");
    return;
  }
  shutdown.abort(new Error(`Interrupted by ${signal}`));
  if (compiler) {
    const child = compiler;
    child.kill(signal);
    const timeout = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    child.once("close", () => clearTimeout(timeout));
  }
}

export function watchSource(root: string, runLoad = load) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let queued = false;
  let stopped = false;
  async function run() {
    if (stopped) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    try {
      process.exitCode = (await runLoad(root)) || stopped ? 0 : 1;
    } catch (error) {
      console.error(reason(error));
      process.exitCode = 1;
    } finally {
      busy = false;
      if (queued) {
        queued = false;
        void run();
      }
    }
  }
  const watcher = watch(root, { recursive: true }, (_event, file) => {
    if (
      file
        ?.split(sep)
        .some(
          (part) =>
            ["node_modules", "dist", "_generated", ".tokamaq", ".git"].includes(part) ||
            part.startsWith(".tokamaq-"),
        )
    )
      return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 250);
  });
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    watcher.close();
  };
  shutdown.signal.addEventListener(
    "abort",
    () => {
      stop();
      process.exitCode = 0;
    },
    { once: true },
  );
  watcher.on("error", (error) => {
    console.error(reason(error));
    process.exitCode = 1;
    stop();
  });
  void run();
  return stop;
}

/** Builds and starts a plugin with only the named ones beside it, and prints what loaded. */
async function check(plugins: readonly string[], keep: boolean) {
  // Only this command needs the test client.
  const { startTokamaq } = await import("./testing.ts");
  const app = await startTokamaq({ plugins, keep });
  try {
    console.log(`Runner: ${app.runner}`);
    for (const { id, from, folder } of app.found) {
      const loaded = app.plugins.find((plugin) => plugin.id === id);
      const outcome = loaded ? `ok      ${id} ${loaded.version}` : `FAILED  ${id}`;
      const why = loaded ? "" : `: ${app.skipped[id] ?? "the Runner did not load it"}`;
      console.log(`${outcome} (${from === "source" ? "built from" : "existing build in"} ${folder})${why}`);
    }
    await app.window();
    const hooks = app.log.filter((line) => line.startsWith("Skipping hook"));
    for (const line of hooks) console.log(`FAILED  ${line}`);
    for (const { plugin, file, line, calls } of app.missing)
      console.log(`FAILED  ${plugin} calls ${calls}, which does not exist (${file}:${line})`);
    if (keep) console.log(`Kept: ${app.scratch}`);
    return (
      hooks.length + app.missing.length === 0 &&
      app.found.every(({ id }) => app.plugins.some((plugin) => plugin.id === id))
    );
  } finally {
    await app.close();
  }
}

const usage = `Usage: tokamaq-plugin load <folder> [--watch]
       tokamaq-plugin check <folder> [--with <plugin>]... [--keep]`;

function checkArguments(args: readonly string[]) {
  const plugins: string[] = [];
  let keep = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--keep") keep = true;
    else if (arg === "--with" && args[index + 1] && !args[index + 1]!.startsWith("--"))
      plugins.push(args[++index]!);
    // The checked plugin is a folder, even when it is written as a bare name.
    else if (!arg.startsWith("--") && index === 0) plugins.push(resolve(arg));
    else return;
  }
  return args[0] && !args[0].startsWith("--") ? { plugins, keep } : undefined;
}

if (import.meta.main && process.argv[2] === "check") {
  const args = checkArguments(process.argv.slice(3));
  if (!args) console.error(usage);
  process.exitCode =
    args &&
    (await check(args.plugins, args.keep).catch((error: unknown) => {
      console.error(reason(error));
      return false;
    }))
      ? 0
      : 1;
} else if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => stopCompiler(signal));
  }
  const [command, folder, flag, ...rest] = process.argv.slice(2);
  if (command !== "load" || !folder || (flag !== undefined && flag !== "--watch") || rest.length > 0) {
    console.error(usage);
    process.exitCode = 1;
  } else if (flag === "--watch") {
    watchSource(resolve(folder));
  } else {
    const ok = await load(resolve(folder));
    process.exitCode = shutdown.signal.aborted ? 130 : ok ? 0 : 1;
  }
}
