/** Finds the plugins an isolated run asks for, and builds copies of the ones given as source. */
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, readdir, symlink } from "node:fs/promises";
import { availableParallelism, homedir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readDescriptor } from "./descriptor.ts";
import { withHeadline } from "./problem-headline.ts";

const builder = fileURLToPath(new URL("./build.ts", import.meta.url));
const tools = resolve(dirname(builder), "..");
const link = process.platform === "win32" ? "junction" : "dir";
const omitted = new Set(["dist", "node_modules", ".tokamaq", "target", ".git"]);

/** `source` was compiled for this run; `build` was taken as it is. */
export type FoundPlugin = { id: string; from: "source" | "build"; folder: string };

/** Where the desktop app keeps its installed plugins. */
function installedPlugins() {
  if (process.platform === "darwin")
    return join(homedir(), "Library/Application Support/com.pixelscortex.Tokamaq/plugins");
  if (process.platform === "win32")
    return join(
      process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"),
      "pixelscortex/Tokamaq/data/plugins",
    );
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "tokamaq/plugins");
}

async function read(folder: string): Promise<FoundPlugin | undefined> {
  if (existsSync(join(folder, "plugin.ts"))) {
    const id = readDescriptor(folder)?.id;
    if (!id) throw new Error(`${folder}/plugin.ts has no plugin id`);
    return { id, from: "source", folder: realpathSync(folder) };
  }
  for (const build of [folder, join(folder, "dist")]) {
    const manifest = join(build, "manifest.json");
    if (!existsSync(manifest)) continue;
    const id = JSON.parse(await readFile(manifest, "utf8")).plugin?.id;
    if (typeof id !== "string") throw new Error(`${manifest} has no plugin id`);
    return { id, from: "build", folder: realpathSync(build) };
  }
}

/**
 * A path is a plugin's source or build. A bare id is looked for beside the
 * plugins given by path, so their source is used, then among the app's
 * installed plugins, which are only read.
 */
export async function findPlugins(wanted: readonly string[], from: string): Promise<FoundPlugin[]> {
  const isPath = (name: string) => name.startsWith(".") || /[\\/]/.test(name);
  const beside = wanted.filter(isPath).map((path) => dirname(resolve(from, path)));
  const found = new Map<string, FoundPlugin>();
  for (const name of wanted) {
    const places = isPath(name)
      ? [resolve(from, name)]
      : [...new Set([...beside, installedPlugins()])].map((folder) => join(folder, name));
    let plugin: FoundPlugin | undefined;
    for (const place of places) if ((plugin = await read(place))) break;
    if (!plugin) throw new Error(`No plugin source or build for "${name}" in ${places.join(", ")}`);
    if (found.has(plugin.id)) throw new Error(`Two plugins are called "${plugin.id}"`);
    found.set(plugin.id, plugin);
  }
  return [...found.values()];
}

/**
 * Gives a copy the packages its original could import: every node_modules from
 * the plugin's folder up, nearest first, then this package's own tools.
 */
async function linkModules(source: string, copy: string) {
  const folders: string[] = [];
  for (let at = source; ; at = dirname(at)) {
    folders.push(join(at, "node_modules"));
    if (dirname(at) === at) break;
  }
  for (let at = tools; dirname(at) !== at; at = dirname(at))
    folders.push(basename(at) === "node_modules" ? at : join(at, "node_modules"));
  const modules = join(copy, "node_modules");
  const add = async (name: string, target: string) => {
    const to = join(modules, name);
    if (existsSync(to)) return;
    await mkdir(dirname(to), { recursive: true });
    await symlink(realpathSync(target), to, link);
  };
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const name of await readdir(folder)) {
      if (name.startsWith(".")) continue;
      const names = name.startsWith("@")
        ? (await readdir(join(folder, name))).map((inner) => `${name}/${inner}`)
        : [name];
      for (const each of names) if (existsSync(join(folder, each))) await add(each, join(folder, each));
    }
  }
  await add("@tokamaq/build", tools);
}

function run(args: string[], cwd: string) {
  return new Promise<{ ok: boolean; output: string }>((done, fail) => {
    // Scripts call `bun` by name; give them this one, even when none is installed.
    const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? "") };
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => (output += text));
    child.once("error", fail);
    child.once("close", (code) => done({ ok: code === 0, output: output.trim() }));
  });
}

/** Builds one copied plugin, after its package.json's `prebuild` script if it has one. */
async function build(plugin: FoundPlugin, folder: string) {
  const manifest = join(folder, "package.json");
  const scripts = existsSync(manifest) ? JSON.parse(await readFile(manifest, "utf8")).scripts : undefined;
  for (const args of [...(scripts?.prebuild ? [["run", "prebuild"]] : []), [builder, folder]]) {
    const { ok, output } = await run(args, folder);
    if (!ok)
      throw new Error(`${plugin.id} does not build with these plugins:\n${withHeadline(output, folder)}`);
  }
}

/**
 * Puts a build of every plugin in `into`. Sources are copied beside each other
 * in `scratch` first: imports between plugins resolve there, the types are
 * checked against exactly these versions, and the originals stay untouched.
 */
export async function installPlugins(plugins: readonly FoundPlugin[], scratch: string, into: string) {
  const copies = join(scratch, "sources");
  await mkdir(into, { recursive: true });
  await mkdir(copies, { recursive: true });
  const sources = plugins.filter(({ from }) => from === "source");
  for (const { id, folder } of sources) {
    const copy = join(copies, id);
    await cp(folder, copy, { recursive: true, filter: (path) => !omitted.has(basename(path)) });
    await linkModules(folder, copy);
  }
  // A failure does not stop the others: one run reports every plugin that no longer builds.
  const waiting = [...sources];
  const failed: string[] = [];
  const worker = async () => {
    for (let plugin = waiting.shift(); plugin; plugin = waiting.shift())
      await build(plugin, join(copies, plugin.id)).catch((error: Error) => failed.push(error.message));
  };
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
  if (failed.length) throw new Error(failed.join("\n\n"));
  for (const { id, from, folder } of plugins)
    await cp(from === "source" ? join(copies, id, "dist") : folder, join(into, id), { recursive: true });
}

/** A call into another plugin that nothing there answers. */
export type MissingFunction = { plugin: string; file: string; line: number; calls: string };

/** `{ module: { function: … } }` as `module:function`, each with the node that names it. */
function typedNames(type: ts.TypeNode | undefined): [string, ts.Node][] {
  if (!type || !ts.isTypeLiteralNode(type)) return [];
  const named = (literal: ts.TypeLiteralNode) =>
    literal.members.flatMap((member) =>
      ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
        ? [{ name: member.name, type: member.type }]
        : [],
    );
  return named(type).flatMap((module) =>
    module.type && ts.isTypeLiteralNode(module.type)
      ? named(module.type).map(({ name }): [string, ts.Node] => [`${module.name.text}:${name.text}`, name])
      : [],
  );
}

/** Functions a source file names by hand: `createApi<{ module: { function } }>("<plugin>", ["module:function"])`. */
function writtenReferences(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<string, number>();
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createApi"
    ) {
      const [owner, names] = node.arguments;
      if (owner && ts.isStringLiteralLike(owner)) {
        const listed = names && ts.isArrayLiteralExpression(names) ? names.elements : [];
        for (const [name, at] of [
          ...typedNames(node.typeArguments?.[0]),
          ...listed.flatMap((each): [string, ts.Node][] =>
            ts.isStringLiteralLike(each) ? [[each.text, each]] : [],
          ),
        ])
          found.set(
            `${owner.text}/${name}`,
            source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
          );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * The type check covers `plugin:<id>/server` imports. References written by
 * hand carry their own types, so compare those with the functions that exist.
 * Calls into plugins that are not running are left alone: they may be optional.
 */
export async function missingFunctions(
  plugins: readonly FoundPlugin[],
  running: ReadonlySet<string>,
  functions: ReadonlySet<string>,
) {
  const missing: MissingFunction[] = [];
  for (const { id, folder } of plugins.filter(({ from }) => from === "source")) {
    const root = join(folder, "src");
    if (!existsSync(root)) continue;
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile() || !/\.tsx?$/.test(path) || /[\\/](?:_generated|dist)[\\/]/.test(path)) continue;
      const text = await readFile(path, "utf8");
      if (!text.includes("createApi")) continue;
      for (const [calls, line] of writtenReferences(path, text))
        if (running.has(calls.split("/")[0]!) && !functions.has(calls))
          missing.push({ plugin: id, file: relative(folder, path), line, calls });
    }
  }
  return missing;
}
