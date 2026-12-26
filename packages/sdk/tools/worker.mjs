import { isServerRoot } from "./server-files.mjs";
import { Visibility } from "../src/visibility.ts";
import { join } from "node:path";
import { functionPlacement, lanes, placementTransform, registrySource } from "./placement.mjs";
import { bunPluginBoundary } from "./plugin-boundary.mjs";
import { contractTarget } from "./contracts.mjs";
import { serverBuiltins, workerBuiltins } from "./server-builtins.mjs";

// QuickJS retains every evaluated ESM until the world closes. Give the
// transaction engine a way to instantiate fresh lexical state without
// compiling a second copy of the entire SDK for every delegated call.
const transactionExports = [
  "describe",
  "functions",
  "hooks",
  "invoke",
  "invoke_hook",
  "invoke_trigger",
  "metadata",
  "schema",
];
const bindings = transactionExports.join(", ");
const transactionWrapper = {
  banner:
    "// tokamaq-transaction-factory-v1\nconst __tokamaqFresh = async (Math) => {\nlet __tokamaqExports;",
  footer: `return __tokamaqExports;
};
const { ${bindings} } = await __tokamaqFresh(Math);
export {
  ${transactionExports.join(",\n  ")},
  __tokamaqFresh
};`,
};

export function transactionSources({
  root,
  files,
  modules,
  hasSchema,
  header,
  pluginRoot,
  placement,
  namespace,
}) {
  const paths = files.map((file) => join(root, file));
  placement ??= functionPlacement(pluginRoot, { files: paths, configRoot: root }, namespace);
  const inLane = (keep) =>
    paths.flatMap((path, index) => {
      const definitions = placement?.modules.get(path);
      const names = definitions
        ? [...definitions]
            .filter(([, definition]) => keep(definition.kind, definition.placement))
            .map(([name]) => name)
        : [];
      return names.length ? [[path, modules[index], names]] : [];
    });
  const actions = inLane((kind) => kind === "action");
  // The action process validates arguments. Transactions only need the
  // action metadata to advertise and route those calls.
  const metadata = actions.flatMap(([path, module, names]) =>
    names.map((name) => ({
      name: `${module}:${name}`,
      kind: "action",
      args: { kind: "any" },
      visibility: placement.modules.get(path).get(name).visibility,
      on: placement.modules.get(path).get(name).on,
      placement: placement.modules.get(path).get(name).placement,
    })),
  );
  const providers = placement?.providers ?? [];
  for (const provider of providers)
    for (const method of provider.methods)
      if (method.kind === "action")
        metadata.push({
          name: contractTarget(provider, method),
          kind: "action",
          args: { kind: "any" },
          visibility: Visibility.Internal,
          on: method.on,
          placement: method.placement,
        });
  const registry = registrySource({
    root,
    modules: inLane(lanes.descriptor.keep),
    hasSchema,
    metadata,
    placement,
    hasActionHooks: inLane((kind) => kind === "actionHook").length > 0,
    results: placement?.results(root, isServerRoot(root)),
    points: placement?.points(root, isServerRoot(root)),
    providers,
    lane: lanes.descriptor,
    header,
    namespace,
  });
  return {
    // Only the generated entry is rewritten, never a plugin's own source.
    source: registry.replace(/^export const /gm, "const ") + `\n__tokamaqExports = { ${bindings} };\n`,
    wrapper: transactionWrapper,
    plugins: [
      serverBuiltins("transaction-builtins", pluginRoot, "queries and mutations"),
      ...(placement ? [placementTransform(placement, lanes.descriptor)] : []),
    ],
  };
}

export async function buildLocalBundle({ root, sdkRoot, pluginRoot, source, plugins, actionModules }) {
  const result = await Bun.build({
    entrypoints: ["tokamaq-worker:entry"],
    target: "node",
    format: "esm",
    packages: "bundle",
    sourcemap: "external",
    outdir: join(root, "dist"),
    naming: "local.js",
    env: "disable",
    plugins: [
      workerBuiltins(pluginRoot),
      bunPluginBoundary(pluginRoot, { publicOnly: (path) => !actionModules.has(path) }),
      ...plugins,
      {
        name: "worker-sdk",
        setup(build) {
          build.onResolve({ filter: /^@tokamaq\/sdk$/ }, () => ({ path: join(sdkRoot, "src/index.ts") }));
        },
      },
      {
        name: "worker-source",
        setup(build) {
          build.onResolve({ filter: /^tokamaq-worker:entry$/ }, () => ({
            path: "entry",
            namespace: "worker",
          }));
          build.onLoad({ filter: /.*/, namespace: "worker" }, () => ({
            contents: source,
            loader: "ts",
            resolveDir: join(sdkRoot, "worker"),
          }));
        },
      },
    ],
  });
  if (!result.success) throw new AggregateError(result.logs, "Local bundle failed");
}
