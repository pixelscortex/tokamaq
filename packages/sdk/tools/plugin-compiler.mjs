import { Visibility } from "../src/visibility.ts";
import ts from "typescript";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const generated = (root) => resolve(root, ".tokamaq/types");

export function serverConfigPath(directory, pluginRoot) {
  return (
    ts.findConfigFile(directory, (path) => {
      const fromPlugin = relative(pluginRoot, path);
      return !fromPlugin.startsWith(".." + sep) && ts.sys.fileExists(path);
    }) ?? fileURLToPath(new URL("../tsconfig.plugin-server.json", import.meta.url))
  );
}

export function pluginCompilerOptions(root, options) {
  // Resolve inherited paths at their declaring config, before adding our own.
  const base = options.baseUrl ?? options.pathsBasePath ?? root;
  const paths = Object.fromEntries(
    Object.entries(options.paths ?? {}).map(([key, values]) => [
      key,
      values.map((value) => resolve(base, value)),
    ]),
  );
  return {
    ...options,
    paths: {
      ...paths,
      "plugin:*/tables": [resolve(generated(root), "*/tables.d.ts")],
      "plugin:*/contracts": [resolve(generated(root), "*/contracts.d.ts")],
      "plugin:*/server": [resolve(generated(root), "*/server.d.ts")],
      "plugin:*/client": [resolve(generated(root), "*/client.d.ts")],
      "plugin:*": [resolve(generated(root), "*/server.d.ts")],
    },
  };
}

/** Runtime exports only: erased named/star re-exports must never grant references. */
export function runtimeExportNames(checker, module, seen = new Set()) {
  if (seen.has(module)) return new Set();
  seen.add(module);
  const file = module.declarations?.find(ts.isSourceFile);
  if (!file) return new Set();
  const names = new Set(
    checker
      .getExportsOfModule(module)
      .filter(
        (symbol) =>
          symbol.flags & ts.SymbolFlags.Value && symbol.declarations?.some((d) => d.getSourceFile() === file),
      )
      .map((symbol) => symbol.name),
  );
  for (const statement of file.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
    if (!statement.exportClause) {
      if (!statement.moduleSpecifier) continue;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      if (target)
        for (const name of runtimeExportNames(checker, target, new Set(seen))) {
          if (name !== "default") names.add(name);
        }
    } else if (ts.isNamedExports(statement.exportClause)) {
      for (const item of statement.exportClause.elements) if (!item.isTypeOnly) names.add(item.name.text);
    } else names.add(statement.exportClause.name.text);
  }
  return names;
}

export function definitionInfo(checker, symbol, source) {
  const info = definitionTypeInfo(checker, checker.getTypeOfSymbolAtLocation(symbol, source), source);
  if (info?.kind === "action" && info.on === undefined) {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    info.on = declaredActionPlacement(checker, target.valueDeclaration?.initializer);
  }
  return info;
}

export function declaredActionPlacement(checker, expression, seen = new Set()) {
  if (!expression || seen.has(expression)) return;
  seen.add(expression);
  if (ts.isIdentifier(expression)) {
    const symbol = checker.getSymbolAtLocation(expression);
    const target = symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return declaredActionPlacement(checker, target?.valueDeclaration?.initializer, seen);
  }
  if (!ts.isCallExpression(expression)) return;
  const definition = definitionTypeInfo(checker, checker.getTypeAtLocation(expression), expression);
  if (definition?.kind === "action" && definition.placement)
    return definition.placement === "runner" ? "caller" : "server";
  const options = expression.arguments[0];
  return actionPlacementLiteral(checker, options) ?? declaredActionPlacement(checker, options, seen);
}

export function actionPlacementLiteral(checker, options) {
  if (!options || !ts.isObjectLiteralExpression(options)) return;
  const field = [...options.properties].reverse().find((property) => {
    if (ts.isSpreadAssignment(property))
      return !!checker.getTypeAtLocation(property.expression).getProperty("on");
    const name = property.name;
    return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "on";
  });
  if (!field || !ts.isPropertyAssignment(field)) return;
  let value = field.initializer;
  while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
  if (!ts.isStringLiteralLike(value)) return;
  return /^(server|caller|machine:[\w-]+|device:[\w-]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
    value.text,
  )
    ? value.text
    : undefined;
}

export function definitionTypeInfo(checker, type, source) {
  if (type.getProperties().some((property) => property.name.startsWith("__@httpActionBrand@"))) {
    const path = type.getProperty("path");
    return {
      kind: "httpAction",
      path: path && checker.getTypeOfSymbolAtLocation(path, source).value,
      visibility: undefined,
    };
  }
  if (!type.getProperties().some((property) => property.name.startsWith("__@definitionBrand@"))) return;
  const kindField = type.getProperty("kind");
  const kind = kindField && checker.getTypeOfSymbolAtLocation(kindField, source).value;
  const placement = type.getProperty("placement");
  const owner = placement && checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(placement, source));
  const property = type.getProperty("visibility");
  const visibility = property && checker.getTypeOfSymbolAtLocation(property, source).value;
  return {
    kind,
    ...(owner?.isStringLiteral() ? { placement: owner.value } : {}),
    // Imported shorthand provider methods can lack an initializer in this
    // module. The placed definition still carries the literal owner.
    on:
      kind === "action" && owner?.isStringLiteral()
        ? owner.value === "runner"
          ? "caller"
          : "server"
        : type.getProperty("on") && checker.getTypeOfSymbolAtLocation(type.getProperty("on"), source).value,
    visibility: Object.values(Visibility).includes(visibility) ? visibility : undefined,
  };
}
