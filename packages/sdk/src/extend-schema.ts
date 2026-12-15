import type { SchemaDefinition } from "./schema";
import type { TypedSchemaDefinition } from "./typed-schema";

/** Migrate a plugin one table at a time without silently changing old write rules. */
export function extendSchema<L extends SchemaDefinition, S extends TypedSchemaDefinition>(
  legacy: L,
  typed: S,
): SchemaDefinition<L["tables"] & S["tables"]> & { readonly version: 2 } {
  if (legacy.version !== undefined || typed.version !== 2 || !Object.keys(typed.tables).length) {
    throw new Error("extendSchema expects a legacy schema and at least one explicitly placed table");
  }
  const old = Object.entries(legacy.tables).map(([name, table]) => {
    if (table.placement !== undefined || Object.hasOwn(typed.tables, name)) {
      throw new Error(`Invalid or duplicated legacy table: ${name}`);
    }
    return [name, Object.freeze({ ...table, placement: "server", legacy: true })] as const;
  });
  return Object.freeze({
    version: 2 as const,
    tables: Object.freeze({ ...Object.fromEntries(old), ...typed.tables }) as L["tables"] & S["tables"],
  });
}
