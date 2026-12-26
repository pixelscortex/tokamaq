import { functionName, type FunctionReference } from "./api";
import type { FunctionKind, functionMetadata } from "./functions";
import type { Visibility } from "./visibility";

const toolsBrand = Symbol("tokamaq.tools");
const toolName = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

type ToolReference = FunctionReference<FunctionKind, unknown, unknown, typeof Visibility.Public>;

/** The functions a plugin offers to agents, by the name agents see. */
export interface ToolSet {
  readonly [toolsBrand]: true;
  readonly tools: Readonly<Record<string, string>>;
}

export const mcp = Object.freeze({
  /**
   * Offer this plugin's public functions to agents. Export the result from a
   * server module. Each function needs a description. This only marks the
   * functions in `ctx.functions.list()`; an MCP plugin decides how to serve them.
   */
  register(tools: Readonly<Record<string, ToolReference>>): ToolSet {
    const names = Object.entries(tools).map(([name, reference]) => {
      if (!toolName.test(name))
        throw new Error(`Invalid tool name "${name}": use up to 40 letters, digits, "_" or "-"`);
      const target = reference?.[functionName];
      if (typeof target !== "string") throw new Error(`Tool "${name}" needs a function reference`);
      return [name, target] as const;
    });
    return Object.freeze({ [toolsBrand]: true as const, tools: Object.freeze(Object.fromEntries(names)) });
  },
});

type Metadata = ReturnType<typeof functionMetadata>;

/** Mark each registered function with its tool name, or refuse the plugin when one cannot be offered. */
export function markTools(
  modules: Record<string, object>,
  functions: Metadata,
  owner?: string,
  splitActions = false,
) {
  const marks = new Map<string, string>();
  const names = new Set<string>();
  const known = new Map(functions.map((entry) => [owner ? `${owner}/${entry.name}` : entry.name, entry]));
  const seen = new Set<ToolSet>();
  for (const exports of Object.values(modules)) {
    for (const value of Object.values(exports)) {
      if (value?.[toolsBrand] !== true) continue;
      const set = value as ToolSet;
      if (seen.has(set)) continue;
      seen.add(set);
      for (const [tool, target] of Object.entries(set.tools)) {
        const entry = known.get(target);
        if (!entry || entry.visibility !== "public")
          throw new Error(`Tool "${tool}" must name one of this plugin's public functions, not ${target}`);
        // The server checks actions: their descriptions live in a separate bundle.
        if (!(splitActions && entry.kind === "action") && !entry.description?.trim())
          throw new Error(`Tool "${tool}" needs a description on ${target}`);
        if (names.has(tool)) throw new Error(`Tool "${tool}" is registered twice`);
        if (marks.has(entry.name)) throw new Error(`${target} is registered as two tools`);
        names.add(tool);
        marks.set(entry.name, tool);
      }
    }
  }
  return functions.map((entry) => {
    const tool = marks.get(entry.name);
    return tool === undefined ? entry : { ...entry, tool };
  });
}
