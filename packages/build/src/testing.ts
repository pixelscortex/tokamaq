/**
 * An isolated Tokamaq for tests: a real Runner with only the plugins you name,
 * on a temporary home and data folder. The installed app, its data and its
 * plugins are never changed.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { TokamaqClient, WebSocketTransport, type FunctionReference } from "@tokamaq/sdk";
import { LocalFunctions } from "@tokamaq/runtime/local";
import { runnerDatabase, runnerLauncher } from "@tokamaq/runtime/runner";
import {
  findPlugins,
  installPlugins,
  missingFunctions,
  type FoundPlugin,
  type MissingFunction,
} from "./test-plugins.ts";

export type { FoundPlugin, MissingFunction };

export interface TokamaqOptions {
  /**
   * The only plugins that run. A path is a plugin's source or build folder. An
   * id is looked for beside those paths, then among the app's installed plugins.
   */
  plugins: readonly string[];
  /** Resolves relative paths. Defaults to the current folder. */
  cwd?: string;
  /** The `tokamaq-runner` to use. Defaults to TOKAMAQ_RUNNER_BIN, then the installed app's. */
  runner?: string;
  /** Added to the small environment plugins' programs get. Your own HOME and keys are not passed on. */
  env?: Record<string, string>;
  /** Keep the temporary folder after `close`. */
  keep?: boolean;
}

type Query<Args, Result> = FunctionReference<"query", Args, Result>;

export interface Tokamaq {
  /** Plugins the Runner loaded. */
  readonly plugins: readonly { id: string; version: string }[];
  /** Why the Runner left a plugin out, by plugin id. */
  readonly skipped: Readonly<Record<string, string>>;
  /** Hand-written `createApi` references to functions the other running plugins do not have. */
  readonly missing: readonly MissingFunction[];
  /** Where each requested plugin came from. */
  readonly found: readonly FoundPlugin[];
  readonly runner: string;
  /** The temporary folder that holds everything. */
  readonly scratch: string;
  /** The Runner's and the plugins' error output so far, one line each. */
  readonly log: readonly string[];
  /** Opens a window: a client that calls every function the way the app does. */
  window(): Promise<TokamaqClient>;
  /** Makes a folder in the temporary home, for example for a Git repository. */
  folder(name: string): Promise<string>;
  /** Follows a query until its result passes `check`. Fails after `ms`, 20 seconds by default. */
  until<Args extends object, Result>(
    window: TokamaqClient,
    query: Query<Args, Result>,
    args: Args,
    check: (result: Result) => boolean,
    ms?: number,
  ): Promise<Result>;
  /** Stops everything and deletes the temporary folder. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

function findRunner(chosen = process.env.TOKAMAQ_RUNNER_BIN) {
  const exe = process.platform === "win32" ? "tokamaq-runner.exe" : "tokamaq-runner";
  const places = chosen
    ? [resolve(chosen)]
    : process.platform === "darwin"
      ? ["/Applications", join(homedir(), "Applications")].map((apps) =>
          join(apps, "Tokamaq.app/Contents/MacOS", exe),
        )
      : process.platform === "win32"
        ? [join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "Tokamaq", exe)]
        : [];
  const runner = places.find((path) => existsSync(path));
  if (runner) return runner;
  throw new Error(
    `No Tokamaq Runner${places.length ? ` at ${places.join(" or ")}` : ""}. Install the Tokamaq app or set TOKAMAQ_RUNNER_BIN.`,
  );
}

function runnerEnv(home: string, runner: string, extra: Record<string, string> = {}) {
  const windows: Record<string, string> = {};
  if (process.platform === "win32")
    for (const name of ["SystemRoot", "ComSpec", "PATHEXT", "PATH"])
      if (process.env[name]) windows[name] = process.env[name];
  const host = process.env.TOKAMAQ_PLUGIN_HOST_BIN;
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    ...windows,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: join(home, "tmp"),
    TEMP: join(home, "tmp"),
    TOKAMAQ_APP_DATA_DIR: join(home, "app-data"),
    TOKAMAQ_PLUGIN_HOST: host
      ? resolve(host)
      : join(
          dirname(runner),
          process.platform === "win32" ? "tokamaq-plugin-host.exe" : "tokamaq-plugin-host",
        ),
    ...extra,
  };
}

const deadline = <T>(promise: Promise<T>, ms: number, message: () => string) => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message())), ms))),
  ]).finally(() => clearTimeout(timer));
};

async function startRunner(runner: string, scratch: string, plugins: string, env: Record<string, string>) {
  const token = randomBytes(32).toString("hex");
  const log: string[] = [];
  const child = spawn(runner, ["--desktop", "--data", join(scratch, "data"), "--plugins", plugins], {
    cwd: scratch,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdin.on("error", () => {});
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", (error) => {
      log.push(String(error));
      done();
    });
  });
  createInterface({ input: child.stderr }).on("line", (line) => log.push(line));
  const stop = async () => {
    // The Runner stops its plugins and exits when its input closes.
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(kill);
  };
  const recent = () => log.slice(-20).join("\n");
  try {
    const ws = await deadline(
      new Promise<string>((done, fail) => {
        createInterface({ input: child.stdout }).on("line", (line) => {
          const url = /^Tokamaq listening on (ws:\S+)$/.exec(line)?.[1];
          if (url) done(url);
        });
        void exited.then(() => fail(new Error(`The Runner stopped while starting:\n${recent()}`)));
        child.stdin.write(token + "\n");
      }),
      30_000,
      () => `The Runner did not start in 30 seconds:\n${recent()}`,
    );
    return { ws, token, log, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

type Catalog = {
  plugins: { plugin: { id: string; version: string } }[];
  functions: { name: string }[];
  skipped: Record<string, string>;
};

/** Every function the running plugins have. The catalog leaves out the ones only plugins may call. */
async function functionNames({ plugins, functions }: Catalog, folder: string) {
  const names = new Set(functions.map(({ name }) => name));
  for (const { plugin } of plugins) {
    const manifest = JSON.parse(await readFile(join(folder, plugin.id, "manifest.json"), "utf8"));
    for (const name of [...(manifest.pluginFunctions ?? []), ...(manifest.runnerFunctions ?? [])])
      names.add(`${plugin.id}/${name}`);
  }
  return names;
}

async function openWindow({ ws, token }: { ws: string; token: string }, cleanup: (() => unknown)[]) {
  const socket = new WebSocket(ws, ["tokamaq", `tokamaq.bearer.${token}`]);
  await deadline(
    new Promise<void>((done, fail) => {
      socket.addEventListener("open", () => done(), { once: true });
      socket.addEventListener("error", () => fail(new Error("Could not open a window on the Runner")), {
        once: true,
      });
    }),
    10_000,
    () => "The Runner did not accept a window in 10 seconds",
  );
  const transport = new WebSocketTransport(socket);
  const url = new URL(ws);
  const endpoint = async () => ({ ws, token });
  const local = new LocalFunctions(
    transport,
    runnerLauncher(endpoint),
    url.origin + url.pathname,
    undefined,
    runnerDatabase(endpoint),
  );
  cleanup.push(async () => {
    await local.close();
    transport.close();
  });
  return new TokamaqClient(transport, local);
}

/** Builds the plugins given as source, then starts a Runner with only `plugins`. */
export async function startTokamaq(options: TokamaqOptions): Promise<Tokamaq> {
  const runner = findRunner(options.runner);
  const found = await findPlugins(options.plugins, options.cwd ?? process.cwd());
  const scratch = await mkdtemp(join(realpathSync(tmpdir()), "tokamaq-test-"));
  const home = join(scratch, "home");
  const cleanup: (() => unknown)[] = [];
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      for (const stop of cleanup.reverse()) await stop();
      if (!options.keep) await rm(scratch, { recursive: true, force: true });
    })());
  try {
    await mkdir(join(home, "tmp"), { recursive: true });
    const plugins = join(scratch, "plugins");
    await installPlugins(found, scratch, plugins);
    const running = await startRunner(runner, scratch, plugins, runnerEnv(home, runner, options.env));
    cleanup.push(running.stop);
    const response = await fetch(new URL("/plugins", running.ws.replace(/^ws/, "http")), {
      headers: { authorization: `Bearer ${running.token}` },
    });
    if (!response.ok) throw new Error(`The Runner could not list its plugins: ${await response.text()}`);
    const catalog = (await response.json()) as Catalog;
    const loaded = new Set(catalog.plugins.map(({ plugin }) => plugin.id));
    const missing = await missingFunctions(found, loaded, await functionNames(catalog, plugins));
    return {
      plugins: catalog.plugins.map(({ plugin }) => ({ id: plugin.id, version: plugin.version })),
      skipped: catalog.skipped,
      missing,
      found,
      runner,
      scratch,
      log: running.log,
      window: () => openWindow(running, cleanup),
      async folder(name) {
        const path = join(home, name);
        await mkdir(path, { recursive: true });
        return path;
      },
      until(window, query, args, check, ms = 20_000) {
        let stop = () => {};
        let last: unknown;
        return deadline(
          new Promise<never>((done: (value: never) => void, fail) => {
            stop = window.subscribe(query, args, (event) => {
              if ("error" in event) return fail(event.error);
              last = event.value;
              if (check(event.value as never)) done(event.value as never);
            });
          }),
          ms,
          () => `The query's result did not pass in ${ms} ms. Last result: ${JSON.stringify(last)}`,
        ).finally(() => stop());
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
