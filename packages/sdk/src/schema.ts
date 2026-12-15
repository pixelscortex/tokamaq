// Schemas provide authoring types and install index and reference metadata.
// General field validation and migrations remain deferred.
import { assertTable } from "./values";
import type { Fields, ObjectValue, TableField, ValidatorDescription } from "./validators";
import { containsKind, containsRef, v } from "./validators";

export interface IndexDefinition<F extends readonly string[] = readonly string[]> {
  readonly name: string;
  readonly fields: F;
  readonly unique: boolean;
}
export type Indexes = Record<string, readonly string[]>;

export interface SearchIndexConfig<
  SF extends string = string,
  FF extends readonly string[] = readonly string[],
> {
  readonly searchField: SF;
  readonly filterFields?: FF;
}

export interface SearchIndexDefinition<
  SF extends string = string,
  FF extends readonly string[] = readonly string[],
> {
  readonly name: string;
  readonly searchField: SF;
  readonly filterFields: FF;
}

export type SearchIndexes = Record<
  string,
  { readonly searchField: string; readonly filterFields: readonly string[] }
>;

export interface TableDefinition<
  F extends Fields = Fields,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
> {
  readonly fields: F;
  readonly description: ValidatorDescription;
  readonly indexes: readonly IndexDefinition[];
  readonly searchIndexes: readonly SearchIndexDefinition[];
  readonly placement?: "server" | "runner";
  readonly syncConfig?: {
    readonly mode: "one-way";
    readonly writer: "single-runner";
    readonly destination: "server";
    readonly visibleFields: readonly string[];
    readonly allowAppend: boolean;
    readonly allowUpdate: boolean;
    readonly allowDelete: boolean;
  };
  index<N extends string, const K extends readonly [Extract<keyof F, string>, ...Extract<keyof F, string>[]]>(
    name: N,
    fields: K,
  ): TableDefinition<F, I & Record<N, K>, S>;
  unique<
    N extends string,
    const K extends readonly [Extract<keyof F, string>, ...Extract<keyof F, string>[]],
  >(
    name: N,
    fields: K,
  ): TableDefinition<F, I & Record<N, K>, S>;
  searchIndex<
    N extends string,
    SF extends Extract<keyof F, string>,
    const FF extends readonly Extract<keyof F, string>[] = readonly [],
  >(
    name: N,
    config: { readonly searchField: SF; readonly filterFields?: FF },
  ): TableDefinition<F, I, S & Record<N, { readonly searchField: SF; readonly filterFields: FF }>>;
  readonly _indexes?: I;
  readonly _searchIndexes?: S;
}

export interface SchemaDefinition<
  T extends Record<string, TableDefinition> = Record<string, TableDefinition>,
> {
  readonly version?: 2;
  readonly tables: T;
}
export type DataModel = Record<string, object>;
// Metadata lives on the model, never on stored documents or writable fields.
declare const schemaIndexes: unique symbol;
declare const schemaSearchIndexes: unique symbol;
export type ModelFromSchema<S extends SchemaDefinition> = {
  [T in keyof S["tables"]]: ObjectValue<S["tables"][T]["fields"]>;
} & {
  readonly [schemaIndexes]: {
    [T in keyof S["tables"]]: NonNullable<S["tables"][T]["_indexes"]>;
  };
  readonly [schemaSearchIndexes]: {
    [T in keyof S["tables"]]: NonNullable<S["tables"][T]["_searchIndexes"]>;
  };
};
export type IndexesFor<M extends DataModel, T extends keyof M> = M extends {
  readonly [schemaIndexes]: infer I;
}
  ? T extends keyof I
    ? Extract<I[T], Indexes>
    : never
  : Indexes;

export type SearchIndexesFor<M extends DataModel, T extends keyof M> = M extends {
  readonly [schemaSearchIndexes]: infer S;
}
  ? T extends keyof S
    ? Extract<S[T], SearchIndexes>
    : never
  : SearchIndexes;

// The server enforces the same caps when a plugin loads (schema.rs); checking
// here reports the mistake at the declaration instead of at install.
const MAX_INDEXES_PER_TABLE = 32;
const MAX_INDEX_FIELDS = 16;
const MAX_NAME_LENGTH = 64;

export function assertIndexName(name: string): void {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error("Index name must match [A-Za-z_][A-Za-z0-9_]*");
  }
  if (name.length > MAX_NAME_LENGTH)
    throw new Error(`Index name is longer than ${MAX_NAME_LENGTH} characters`);
}

function validateDeclaredField(snapshot: Fields, key: string, kind: string): void {
  if (typeof key !== "string" || !Object.hasOwn(snapshot, key))
    throw new Error(`Undeclared ${kind} field: ${key}`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid ${kind} field: ${key}`);
}

export function defineTable<F extends Fields>(
  fields: F & { [K in keyof F]: TableField<F[K]> },
): TableDefinition<F, Record<never, never>, Record<never, never>> {
  if (Object.hasOwn(fields, "_id") || Object.hasOwn(fields, "_creationTime")) {
    throw new Error("Table fields cannot declare _id or _creationTime: the host owns them");
  }
  const snapshot: F = Object.freeze({ ...fields });
  const description = v.object(snapshot).description;
  const table = (
    indexes: readonly IndexDefinition[],
    searchIndexes: readonly SearchIndexDefinition[],
  ): TableDefinition<F, Indexes, SearchIndexes> => {
    const add = (name: string, keys: readonly string[], unique: boolean) => {
      assertIndexName(name);
      if (indexes.some((index) => index.name === name)) throw new Error(`Duplicate index: ${name}`);
      if (!Array.isArray(keys) || keys.length === 0) throw new Error("An index needs at least one field");
      if (keys.length > MAX_INDEX_FIELDS) throw new Error(`An index has at most ${MAX_INDEX_FIELDS} fields`);
      if (indexes.length >= MAX_INDEXES_PER_TABLE)
        throw new Error(`A table has at most ${MAX_INDEXES_PER_TABLE} indexes`);
      const seen = new Set<string>();
      for (const key of keys) {
        validateDeclaredField(snapshot, key, "index");
        if (seen.has(key)) throw new Error(`Repeated index field: ${key}`);
        seen.add(key);
      }
      return table(
        Object.freeze([...indexes, Object.freeze({ name, fields: Object.freeze([...keys]), unique })]),
        searchIndexes,
      );
    };
    const addSearch = (name: string, config: SearchIndexConfig) => {
      assertIndexName(name);
      if (searchIndexes.some((index) => index.name === name))
        throw new Error(`Duplicate search index: ${name}`);
      if (searchIndexes.length >= MAX_INDEXES_PER_TABLE)
        throw new Error(`A table has at most ${MAX_INDEXES_PER_TABLE} search indexes`);
      validateDeclaredField(snapshot, config.searchField, "search");
      const filterFields = config.filterFields ?? [];
      if (filterFields.length > MAX_INDEX_FIELDS)
        throw new Error(`A search index has at most ${MAX_INDEX_FIELDS} filter fields`);
      const seen = new Set<string>();
      for (const key of filterFields) {
        validateDeclaredField(snapshot, key, "search filter");
        if (seen.has(key)) throw new Error(`Repeated search filter field: ${key}`);
        seen.add(key);
      }
      return table(
        indexes,
        Object.freeze([
          ...searchIndexes,
          Object.freeze({
            name,
            searchField: config.searchField,
            filterFields: Object.freeze([...filterFields]),
          }),
        ]),
      );
    };
    return Object.freeze({
      fields: snapshot,
      description,
      indexes,
      searchIndexes,
      index: (name: string, keys: readonly string[]) => add(name, keys, false),
      unique: (name: string, keys: readonly string[]) => add(name, keys, true),
      searchIndex: (name: string, config: SearchIndexConfig) => addSearch(name, config),
    }) as TableDefinition<F, Indexes, SearchIndexes>;
  };
  return table(Object.freeze([]), Object.freeze([])) as TableDefinition<
    F,
    Record<never, never>,
    Record<never, never>
  >;
}

export function defineSchema<T extends Record<string, TableDefinition>>(tables: T): SchemaDefinition<T> {
  for (const [table, definition] of Object.entries(tables)) {
    assertTable(table);

    for (const [name, { description }] of Object.entries(definition.fields)) {
      const field = description.kind === "optional" ? description.inner : description;
      if (field.kind !== "ref" && containsRef(field))
        throw new Error(`Ref ${table}.${name} must be a top-level table field`);
      if (field.kind !== "file" && containsKind(field, "file"))
        throw new Error(`File ${table}.${name} must be a top-level table field`);
      if (field.kind === "file" && (!name || name.includes(".")))
        throw new Error(`File field name must be nonempty and contain no dots: ${table}.${name}`);
    }
  }
  return Object.freeze({ tables: Object.freeze({ ...tables }) });
}

/** Inspect the same schema as handlers, without serializing builder methods. */
export function schemaMetadata(schema: SchemaDefinition | null) {
  return {
    ...(schema?.version === 2 ? { version: 2 as const } : {}),
    tables: Object.fromEntries(
      Object.entries(schema?.tables ?? {}).map(([name, table]) => [
        name,
        {
          ...(table.placement !== undefined ? { placement: table.placement } : {}),
          ...("legacy" in table && table.legacy === true ? { legacy: true } : {}),
          ...(table.syncConfig !== undefined ? { sync: table.syncConfig } : {}),
          description: table.description,
          indexes: table.indexes,
          ...(table.searchIndexes.length > 0 ? { searchIndexes: table.searchIndexes } : {}),
        },
      ]),
    ),
  };
}
