// Discover function placement from SDK types, including aliases and re-exports.
// Build entries name only their own definitions; transforms erase the others
// before either bundler reads their imports or emits any source.
import ts from "typescript";
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  actionPlacementLiteral,
  definitionInfo,
  definitionTypeInfo,
  pluginCompilerOptions,
  runtimeExportNames,
  serverConfigPath,
} from "./plugin-compiler.mjs";

import { suppliedNodeModules, nodeModule } from "./server-builtins.mjs";
import { resultValidator } from "./result-validator.mjs";
import { discoverPoints, originalSymbol } from "./points.mjs";
import { discoverProviders, contractTarget } from "./contracts.mjs";
import { serverDirectory } from "./server-files.mjs";
import { Visibility } from "../src/visibility.ts";

const hookable = (kind) => ["query", "mutation", "action"].includes(kind);
export const runnerFunction = (kind, placement) =>
  (kind === "action" && placement !== "server") || kind === "actionHook";
export function runnerProvider(provider) {
  return (
    localProvider(provider) ||
    provider.methods.some((method) => runnerFunction(method.kind, method.placement))
  );
}

export function runnerActionFiles(modules, providers, on) {
  const action = (entry) =>
    runnerFunction(entry.kind, entry.placement) &&
    (entry.kind === "actionHook" ||
      on === undefined ||
      (on === "caller" ? entry.on && entry.on !== "server" : entry.on === on));
  return new Set([
    ...[...modules].filter(([, exports]) => [...exports.values()].some(action)).map(([path]) => path),
    ...providers
      .filter((provider) => runnerProvider(provider) && provider.methods.some(action))
      .map((p) => p.path),
  ]);
}
const serverProvider = (provider) => provider.on === "server";
const localProvider = (provider) => provider.on === "caller";
const transaction = (kind) => !runnerFunction(kind) && kind !== "httpAction";
const runnerDatabase = (kind, placement) =>
  placement === "runner" && (kind === "query" || kind === "mutation");
const noFunctions = () => false;

export const lanes = {
  window: { keep: noFunctions, provider: noFunctions, method: noFunctions },
  http: { keep: (kind) => kind === "httpAction", provider: noFunctions, method: noFunctions },
  local: {
    keep: runnerFunction,
    provider: runnerProvider,
    method: runnerFunction,
  },
  runnerDb: { keep: runnerDatabase, provider: noFunctions, method: noFunctions },
  server: {
    keep: (kind, placement) => kind !== "httpAction" && !runnerDatabase(kind, placement),
    provider: serverProvider,
  },
  descriptor: {
    keep: (kind, placement) => transaction(kind) && !runnerDatabase(kind, placement),
    provider: serverProvider,
    method: transaction,
  },
};

export function functionPlacement(root, selected, namespace) {
  root = realpathSync(root);
  const src = resolve(root, "src");
  const files = selected ? [...selected.files] : [];
  function scan(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (/^[._]|^(dist|node_modules|tests)$/.test(item.name)) continue;
      const path = resolve(dir, item.name);
      if (item.isDirectory()) scan(path);
      else if (/\.tsx?$/.test(path) && !/\.(d|test|spec)\.tsx?$/.test(path)) files.push(path);
    }
  }
  for (const directory of selected ? [] : [src]) {
    try {
      scan(directory);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!files.length) return;
  const config = serverConfigPath(selected?.configRoot ?? root, root);
  const options = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic() {},
    },
  )?.options;
  const program = ts.createProgram(files.sort(), pluginCompilerOptions(root, options ?? {}));
  // An incomplete edit can erase the last recognizable definition in a
  // module. Diagnose it before partitioning, or no bundle will import it
  // and a reload will silently remove the previously working function.
  // The window bundler owns src/client diagnostics. A backend-only build
  // must still work while the disabled window is being edited.
  const clientDir = resolve(src, "client") + sep;
  for (const path of files) {
    if (path.startsWith(clientDir)) continue;
    const source = program.getSourceFile(path);
    const [error] = program.getSyntacticDiagnostics(source);
    if (!error) continue;
    const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(error.messageText, "\n");
    throw new Error(`${path}:${line + 1}:${character + 1}: TS${error.code}: ${message}`);
  }
  const checker = program.getTypeChecker();
  const modules = new Map();
  // Detect even a schema-only v2 feature through the inferred export. Never
  // execute a plugin in the build host just to decide the wire version.
  const schemaFile = program.getSourceFile(join(serverDirectory(root), "schema.ts"));
  const schemaModule = schemaFile && checker.getSymbolAtLocation(schemaFile);
  const schema = schemaModule && checker.getExportsOfModule(schemaModule).find((s) => s.name === "default");
  const schemaType = schema && checker.getTypeOfSymbolAtLocation(schema, schemaFile);
  const version = schemaType?.getProperty("version");
  const typedSchema = version && checker.getTypeOfSymbolAtLocation(version, schemaFile).value === 2;
  const stageKind = (type) =>
    ["hook", "trigger", "tools"].find((kind) =>
      type.getProperties().some((p) => p.name.startsWith(`__@${kind}Brand@`)),
    );
  function targetsStage(symbol) {
    const expression = originalSymbol(checker, symbol)?.valueDeclaration?.initializer;
    const target = expression && ts.isCallExpression(expression) && expression.arguments[0];
    return target && stageKind(checker.getTypeAtLocation(target));
  }
  function hookInfo(type, source) {
    const reference = checker.getTypeOfSymbolAtLocation(type.getProperty("reference"), source);
    const brand = reference.getProperties().find((p) => p.name.startsWith("__@referenceTypes@"));
    const metadata = brand && checker.getTypeOfSymbolAtLocation(brand, source);
    const literal = (property) => {
      const symbol = metadata?.getProperty(property);
      return symbol && checker.getTypeOfSymbolAtLocation(symbol, source).value;
    };
    const targetKey = reference.getProperties().find((p) => p.name.startsWith("__@functionName@"));
    return {
      kind: literal("kind") === "action" ? "actionHook" : "hook",
      targetKind: literal("kind"),
      owner: literal("owner"),
      target: targetKey && checker.getTypeOfSymbolAtLocation(targetKey, source).value,
    };
  }
  const providers = discoverProviders(root, files, program, checker);
  for (const path of files) {
    if (path === resolve(src, "server/api.ts")) continue;
    const source = program.getSourceFile(path);
    const symbol = checker.getSymbolAtLocation(source);
    const exports = new Map();
    const runtime = symbol && runtimeExportNames(checker, symbol);
    for (const value of symbol ? checker.getExportsOfModule(symbol) : []) {
      if (!runtime.has(value.name)) continue;
      const definition = definitionInfo(checker, value, source);
      const type = checker.getTypeOfSymbolAtLocation(value, source);
      const stage = stageKind(type);
      if (stage === "trigger") {
        if (["client", "local"].some((part) => path.startsWith(resolve(src, part) + sep)))
          throw new Error("Triggers must be exported from the plugin's server part");
        exports.set(value.name, { kind: stage });
      } else if (stage === "tools") {
        if (["client", "local"].some((part) => path.startsWith(resolve(src, part) + sep)))
          throw new Error("Tools must be registered in the plugin's server part");
        exports.set(value.name, { kind: stage });
      } else if (stage === "hook") {
        if (path.startsWith(resolve(src, "client") + sep))
          throw new Error("Hooks must be exported from the plugin's server part");
        const info = hookInfo(type, source);
        if (info.targetKind ? !hookable(info.targetKind) : targetsStage(value))
          throw new Error("Only queries, mutations and actions can be hooked");
        if (!info.targetKind) throw new Error("Hook target reference could not be resolved");
        if (namespace && info.owner === namespace) throw new Error("Hooks must target another plugin");
        exports.set(value.name, info);
      } else if (definition?.kind) {
        if (definition.placement && !["server", "runner"].includes(definition.placement)) {
          throw new Error(`Invalid placement for ${path}:${value.name}`);
        }
        exports.set(value.name, {
          ...definition,
          ...(hookable(definition.kind) ? { type, source, symbol: originalSymbol(checker, value) } : {}),
        });
      }
    }
    if (exports.size) modules.set(path, exports);
  }

  const allDefinitions = [...modules.values()].flatMap((definitions) => [...definitions.values()]);
  const namedPoints = discoverPoints(
    files.map((file) => program.getSourceFile(file)),
    checker,
    allDefinitions.map(({ symbol }) => symbol).filter(Boolean),
    console.warn,
  );
  for (const definition of allDefinitions) definition.points = namedPoints.get(definition.symbol);

  function edits(path, lane) {
    const file = program.getSourceFile(path);
    if (!file || !files.includes(path)) return [];
    const cuts = [];
    const retained = new Set();
    const discard = new Set();
    const helpers = new Map();
    const symbolOf = (node) => checker.getSymbolAtLocation(node);

    const calls = new Map(providers.filter((p) => p.path === path).map((p) => [p.call, p]));
    const fields = new Map(
      providers.filter((p) => p.path === path).flatMap((p) => p.methods.map((m) => [m.field, m])),
    );
    function references(node, into, erased = false) {
      const provider = !erased && calls.get(node);
      if (provider && !lane.provider(provider)) {
        cuts.push([node.getStart(file), node.end, "undefined"]);
        references(node, discard, true);
        return;
      }
      const method = !erased && fields.get(node);
      if (method && lane.method && !lane.method(method.kind, method.placement)) {
        cuts.push([
          node.getStart(file),
          node.end,
          method.argument ? "undefined" : `${JSON.stringify(method.member)}: undefined`,
        ]);
        references(node, discard, true);
        return;
      }
      if (!erased && ts.isVariableDeclaration(node) && node.initializer) {
        const type = checker.getTypeAtLocation(node.initializer);
        const stage = stageKind(type);
        const definition = !stage && definitionTypeInfo(checker, type, node);
        const target = stage === "hook" ? hookInfo(type, node).kind : (stage ?? definition?.kind);
        if (target && lane.keep && !lane.keep(target, definition?.placement)) {
          cuts.push([node.initializer.getStart(file), node.initializer.end, "undefined"]);
          references(node.initializer, discard, true);
          return;
        }
      }
      if (ts.isIdentifier(node) && !isDeclarationName(node)) {
        const symbol = ts.isExportSpecifier(node.parent)
          ? checker.getExportSpecifierLocalTargetSymbol(node.parent)
          : ts.isShorthandPropertyAssignment(node.parent)
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : symbolOf(node);
        if (symbol) into.add(symbol);
      }
      ts.forEachChild(node, (child) => references(child, into, erased));
    }
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement)) continue;
      const helper = helperName(statement);
      const symbol = helper && symbolOf(helper);
      if (symbol) {
        const refs = new Set();
        references(statement, refs);
        helpers.set(symbol, { statement, refs });
      } else {
        references(statement, retained);
      }
    }

    // Follow private helper chains reachable from an erased handler. Shared
    // helpers and independent top-level effects stay in the entry's graph.
    function expand(symbols) {
      for (const symbol of symbols) for (const ref of helpers.get(symbol)?.refs ?? []) symbols.add(ref);
    }
    expand(discard);
    for (const symbol of helpers.keys()) if (!discard.has(symbol)) retained.add(symbol);
    expand(retained);
    const dropped = [];
    for (const [symbol, { statement }] of helpers)
      if (discard.has(symbol) && !retained.has(symbol))
        dropped.push([statement.getStart(file), statement.end, ""]);

    const imports = importEdits(file, (name) => {
      const symbol = symbolOf(name);
      return discard.has(symbol) && !retained.has(symbol);
    });
    return [
      ...dropped,
      ...imports,
      ...cuts.filter(([start]) => !dropped.some(([left, right]) => start >= left && start < right)),
    ];
  }

  function transform(path, lane) {
    const cuts = edits(path, lane);
    if (!cuts.length) return;
    let contents = program.getSourceFile(path).text;
    for (const [start, end, replacement] of cuts.sort((a, b) => b[0] - a[0]))
      contents = contents.slice(0, start) + replacement + contents.slice(end);
    return contents;
  }
  function points(server, organized, keep = lanes.server.keep) {
    return Object.fromEntries(
      [...modules].flatMap(([path, definitions]) =>
        [...definitions].flatMap(([name, definition]) =>
          keep(definition.kind, definition.placement) && definition.points?.size
            ? [
                [
                  `${moduleName(server, path, organized)}:${name}`,
                  Object.fromEntries([...definition.points].map(([name, point]) => [name, point.validators])),
                ],
              ]
            : [],
        ),
      ),
    );
  }

  function results(server, organized, keep = lanes.server.keep) {
    return Object.fromEntries(
      [...modules].flatMap(([path, definitions]) =>
        [...definitions].flatMap(([name, { kind, type, source, placement }]) => {
          const result = keep(kind, placement) && hookable(kind) && resultValidator(checker, type, source);
          return result ? [[`${moduleName(server, path, organized)}:${name}`, result]] : [];
        }),
      ),
    );
  }
  const callerFiles = runnerActionFiles(modules, providers, "caller");
  for (const path of callerFiles) {
    const file = program.getSourceFile(path);
    if (!file) continue;
    const stubbed = new Set();
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      if (!suppliedNodeModules.local.includes(nodeModule(statement.moduleSpecifier.text))) continue;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const add = (binding) => {
        if (binding) stubbed.add(checker.getSymbolAtLocation(binding));
      };
      add(clause.name);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(bindings.name);
      else for (const binding of bindings?.elements ?? []) if (!binding.isTypeOnly) add(binding.name);
    }
    function checkModuleLoad(node) {
      if (ts.isImportDeclaration(node) || ts.isFunctionLike(node) || ts.isTypeNode(node)) return;
      if (
        ts.isPropertyDeclaration(node) &&
        !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
      ) {
        if (ts.isComputedPropertyName(node.name)) checkModuleLoad(node.name);
        return;
      }
      if (
        ts.isIdentifier(node) &&
        !isDeclarationName(node) &&
        stubbed.has(checker.getSymbolAtLocation(node))
      ) {
        throw new Error(
          `Plugin import boundary: ${relative(root, path)} uses ${node.text} at module load. Move it inside the handler.`,
        );
      }
      ts.forEachChild(node, checkModuleLoad);
    }
    if (stubbed.size) checkModuleLoad(file);

    function visit(node) {
      const specifier =
        (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(node) && !node.isTypeOnly)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const dependency = checker.getSymbolAtLocation(specifier)?.declarations?.find(ts.isSourceFile);
        // TypeScript names files with "/" on Windows too; match the bundler's paths.
        const fileName = dependency && resolve(dependency.fileName);
        if (dependency && !dependency.isDeclarationFile && fileName.startsWith(root + sep))
          callerFiles.add(fileName);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }

  for (const path of files) {
    const file = program.getSourceFile(path);
    function visit(node) {
      const def =
        ts.isCallExpression(node) && definitionTypeInfo(checker, checker.getTypeAtLocation(node), node);
      if (def?.placement && ["query", "mutation"].includes(def.kind)) {
        const options = node.arguments[0];
        if (options) checkTransactionGlobals(checker, options, path);
      }
      if (def?.kind === "action") {
        const options = node.arguments[0];
        const type = options && checker.getTypeAtLocation(options);
        if (type?.getProperty("handler") && type.getProperty("on")) {
          if (!actionPlacementLiteral(checker, options))
            throw new Error(
              `Action placement in ${path} must use a literal: "caller", "server", or a machine id`,
            );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }

  const formatVersion =
    typedSchema ||
    allDefinitions.some((def) => def.placement) ||
    providers.some((p) => p.methods.some((m) => m.placement))
      ? 2
      : 1;
  if (formatVersion === 2 && schemaType && !typedSchema && !selected) {
    throw new Error("Plugin API v2 requires schema(...) or extendSchema(legacy, typed) in schema.ts");
  }
  if (typedSchema && !selected) {
    const tables = checker.getTypeOfSymbolAtLocation(schemaType.getProperty("tables"), schemaFile);
    const published = tables.getProperties().some((table) => {
      const marker = checker.getTypeOfSymbolAtLocation(table, schemaFile).getProperty("_synced");
      return (
        marker &&
        checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(marker, schemaFile)).intrinsicName ===
          "true"
      );
    });
    if (published) {
      const directory = serverDirectory(root);
      const receive = [...modules]
        .find(
          ([file]) =>
            moduleName(directory, file, directory === resolve(root, "src/server")) === "publication",
        )?.[1]
        .get("receive");
      if (
        receive?.kind !== "mutation" ||
        receive.placement === "runner" ||
        receive.visibility !== Visibility.Internal
      )
        throw new Error("Published tables require a server.internalMutation named publication:receive");
    }
  }
  return { modules, providers, callerFiles, transform, edits, results, points, formatVersion };
}

// A mixed file has DOM and Node typings for actions. Do not let those ambient
// declarations make direct I/O in database handlers appear valid. Host grants
// and the transaction VM remain the authority for dynamically constructed code.
const ioGlobals = new Set(["fetch", "WebSocket", "XMLHttpRequest", "EventSource", "process", "Bun", "Deno"]);
function checkTransactionGlobals(checker, options, path) {
  function visit(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && ioGlobals.has(node.text)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      const access = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
      if (
        (!access || node.parent.expression.getText() === "globalThis") &&
        (!declaration || declaration.getSourceFile().isDeclarationFile) &&
        !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
      ) {
        throw new Error(`${path}: ${node.text} is unavailable in queries and mutations; use an action`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(options);
}

function isDeclarationName(node) {
  return (
    (ts.isVariableDeclaration(node.parent) || ts.isFunctionDeclaration(node.parent)) &&
    node.parent.name === node
  );
}

function helperName(statement) {
  if (statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return;
  if (ts.isFunctionDeclaration(statement)) return statement.name;
  if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) return;
  const declaration = statement.declarationList.declarations[0];
  if (ts.isIdentifier(declaration.name)) return declaration.name;
}

function importEdits(file, unused) {
  const edits = [];
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause || node.importClause.isTypeOnly) continue;
    const clause = node.importClause;
    const defaultName = clause.name && (!unused(clause.name) ? clause.name.text : "");
    const bindings = clause.namedBindings;
    let changed = clause.name && !defaultName;
    let named = "";
    if (bindings && ts.isNamespaceImport(bindings)) {
      if (!unused(bindings.name)) named = bindings.getText(file);
      else changed = true;
    } else if (bindings) {
      const kept = bindings.elements.filter((item) => !unused(item.name));
      changed ||= kept.length !== bindings.elements.length;
      if (kept.length) named = "{ " + kept.map((item) => item.getText(file)).join(", ") + " }";
    }
    if (!changed) continue;
    const names = [defaultName, named].filter(Boolean).join(", ");
    const replacement = names ? `import ${names} from ${node.moduleSpecifier.getText(file)};` : "";
    edits.push([node.getStart(file), node.end, replacement]);
  }
  return edits;
}

export function moduleName(root, file, organized) {
  const path = relative(root, file)
    .split(sep)
    .join("/")
    .replace(/\.tsx?$/, "");
  return organized && !path.startsWith("../") ? path.split("/").at(-1) : path.replace(/^\.\.\//, "");
}

export function placedModules(placement, root, organized, keep) {
  return [...placement.modules].flatMap(([path, exports]) => {
    const names = keep
      ? [...exports]
          .filter(([, definition]) => keep(definition.kind, definition.placement))
          .map(([name]) => name)
      : [...exports.keys()];
    return names.length ? [[path, moduleName(root, path, organized), names]] : [];
  });
}

export function registrySource({
  root,
  modules,
  hasSchema,
  metadata,
  hasActionHooks,
  placement,
  results,
  points,
  providers = [],
  lane = lanes.server,
  worker = false,
  header = "",
  namespace,
}) {
  const imports = [];
  const entries = [];
  for (const [index, [path, module, names]] of modules.entries()) {
    const source = JSON.stringify(path.replace(/\.tsx?$/, ""));
    if (!names) {
      // Standalone features have always registered every exported SDK definition.
      imports.push(`import * as m${index} from ${source};`);
      entries.push(`${JSON.stringify(module)}: m${index}`);
      continue;
    }
    const namesWithBindings = names.map((name, i) => [name, `f${index}_${i}`]);
    imports.push(
      `import { ${namesWithBindings.map(([name, binding]) => `${JSON.stringify(name)} as ${binding}`).join(", ")} } from ${source};`,
    );
    entries.push(
      `${JSON.stringify(module)}: {${namesWithBindings.map(([name, binding]) => `${JSON.stringify(name)}: ${binding}`).join(", ")}}`,
    );
  }
  const registrations = providers.filter(lane.provider);
  const contractImports = registrations.map((p, i) => {
    const name = p.exported === "default" ? `provider${i}` : `{ ${p.exported} as provider${i} }`;
    return `import ${name} from ${JSON.stringify(p.path.replace(/\.tsx?$/, ""))};`;
  });
  imports.push(...contractImports);
  const localProviders = registrations.flatMap((p, i) =>
    localProvider(p) ? [`${JSON.stringify(p.registration)}: provider${i}`] : [],
  );
  const serverData = registrations.map(
    (p, i) =>
      `${JSON.stringify(p.registration)}: contractData(provider${i}.implementation, ${JSON.stringify(p.methods.map((m) => m.member))})`,
  );
  const targets = registrations.flatMap((p, i) =>
    (localProvider(p) ? [] : p.methods)
      .filter((m) => lane.method?.(m.kind, m.placement) !== false)
      .map(
        (m) =>
          `${JSON.stringify(contractTarget(p, m))}: provider${i}.implementation[${JSON.stringify(m.member)}]`,
      ),
  );
  const declaredPoints = Object.fromEntries(
    Object.entries(points ?? {}).map(([name, points]) => [name, Object.keys(points)]),
  );
  const registry = `createRegistry({${entries.join(",")}}, {${targets.join(",")}}, ${JSON.stringify(declaredPoints)})`;
  const definitions = imports.join("\n");
  const hookKinds = JSON.stringify(
    Object.fromEntries(
      modules.flatMap(([path, module, names]) =>
        [...(placement?.modules.get(path) ?? [])].flatMap(([name, definition]) =>
          definition.targetKind && (!names || names.includes(name))
            ? [[`${module}:${name}`, definition.targetKind]]
            : [],
        ),
      ),
    ),
  );
  if (worker)
    return (
      header +
      `import {createRegistry,createHookRegistry} from "@tokamaq/sdk";\n${definitions}\nexport const functions = ${registry};\nexport const hooks = createHookRegistry({${entries.join(",")}}, ${hookKinds});\n${localProviders.length && lane === lanes.local ? `export const contractProviders = {${localProviders.join(",")}};\n` : ""}`
    );
  const boundHost = hasSchema ? "{ ...host, bundleSchema: schemaValue }" : "host";
  const v2 = placement?.formatVersion === 2;
  const target = v2 ? `placement: "${lane === lanes.runnerDb ? "runner" : "server"}", ` : "";
  return (
    header +
    'import {createRegistry, functionMetadata, schemaMetadata, invokeFunction, createHookRegistry, hookMetadata, invokeHook, createTriggerRegistry, triggerMetadata, invokeTrigger, markTools, type HostBridge, type JsonValue} from "@tokamaq/sdk";\n' +
    (serverData.length ? 'import {contractData} from "@tokamaq/sdk/internal/contracts";\n' : "") +
    definitions +
    "\n" +
    (hasSchema
      ? `import schemaValue from ${JSON.stringify(join(root, "schema"))};\nexport const schema = schemaMetadata(schemaValue);\n`
      : v2
        ? "export const schema = {version: 2, tables: {}};\n"
        : "export const schema = schemaMetadata(null);\n") +
    `export const functions = ${registry};\nexport const metadata = markTools({${entries.join(",")}}, ${
      metadata?.length
        ? `[...functionMetadata(functions), ...${JSON.stringify(metadata)}]`
        : "functionMetadata(functions)"
    }, ${JSON.stringify(namespace)}, ${lane === lanes.descriptor});\n` +
    `export const hooks = createHookRegistry({${entries.join(",")}}, ${hookKinds});\n` +
    `const triggers = createTriggerRegistry({${entries.join(",")}});\n` +
    `export const describe = () => ({${target}schema, functions: metadata, hooks: hookMetadata(hooks), triggers: triggerMetadata(triggers),${hasActionHooks ? " actionHooks: true," : ""} results: ${JSON.stringify(results ?? {})}${points && Object.keys(points).length ? `, points: ${JSON.stringify(points)}` : ""}${serverData.length ? `, contractProviders: {${serverData.join(",")}}` : ""}});\n` +
    `export const invoke = (request: {name: string; args: JsonValue}, host: HostBridge) => invokeFunction(functions, request, ${boundHost});\n` +
    `export const invoke_hook = (request: Parameters<typeof invokeHook>[1], host: HostBridge) => invokeHook(hooks, request, ${boundHost});\n` +
    `export const invoke_trigger = (request: Parameters<typeof invokeTrigger>[1], host: HostBridge) => invokeTrigger(triggers, request, ${boundHost});\n`
  );
}

export function placementTransform(placement, lane) {
  return {
    name: "tokamaq-function-placement",
    setup(build) {
      build.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
        const contents = placement.transform(path, lane);
        if (contents !== undefined)
          return { contents, loader: path.endsWith(".tsx") ? "tsx" : "ts", resolveDir: dirname(path) };
      });
    },
  };
}
