// Plugin API v2: explicit placement, typed table handles, index callbacks, and
// strict same-store references. Lowers to the existing SchemaDefinition and
// ValidatorDescription shapes with additive placement/sync metadata.
import {
  assertIndexName,
  type IndexDefinition,
  type Indexes,
  type ModelFromSchema,
  type SchemaDefinition,
  type SearchIndexConfig,
  type SearchIndexDefinition,
  type SearchIndexes,
  type TableDefinition,
} from "./schema";
import {
  containsKind,
  containsRef,
  v,
  type Fields,
  type FileOptions,
  type Infer,
  type ObjectValue,
  type TableField,
  type TableReference,
  type Validator,
  type ValidatorDescription,
} from "./validators";
import { assertTable, type Id, type JsonValue } from "./values";

export type Placement = "server" | "runner";

export interface SyncOptions<F extends Fields = Fields> {
  readonly visibleFields?: readonly Extract<keyof F, string>[];
  readonly allowAppend?: boolean;
  readonly allowUpdate?: boolean;
  readonly allowDelete?: false;
}

export interface SyncMetadata {
  readonly mode: "one-way";
  readonly writer: "single-runner";
  readonly destination: "server";
  readonly visibleFields: readonly string[];
  readonly allowAppend: boolean;
  readonly allowUpdate: boolean;
  readonly allowDelete: false;
}

declare const tableHandleBrand: unique symbol;
declare const fieldTokenBrand: unique symbol;
declare const refPlacementBrand: unique symbol;
declare const idTargetBrand: unique symbol;

const HANDLE_SYMBOL = Symbol("tokamaq.v2.tableHandle");
const TARGET_HANDLE_SYMBOL = Symbol("tokamaq.v2.targetHandle");
const TARGET_KIND_SYMBOL = Symbol("tokamaq.v2.targetKind");
const RESOLVE_DESCRIPTION_SYMBOL = Symbol("tokamaq.v2.resolveDescription");
const FIELD_TOKEN_SYMBOL = Symbol("tokamaq.v2.fieldToken");

// Maps a placed table handle to its registered key in schema({ key: handle }).
const boundTableNames = new WeakMap<object, string>();

export interface FieldToken<K extends string = string> {
  readonly [fieldTokenBrand]: K;
  readonly name: K;
}

export type FieldSelector<F extends Fields> = {
  readonly [K in Extract<keyof F, string>]: FieldToken<K>;
};

type ExtractFieldNames<T extends readonly FieldToken[]> = {
  readonly [I in keyof T]: T[I] extends FieldToken<infer K> ? K : never;
};

type JoinFields<T extends readonly string[]> = T extends readonly [infer Head extends string]
  ? Head
  : T extends readonly [infer Head extends string, ...infer Tail extends readonly string[]]
    ? `${Head}_${JoinFields<Tail>}`
    : "";

type AutoIndexName<Prefix extends string, T extends readonly string[]> = `${Prefix}_${JoinFields<T>}`;

type RefPlacementOf<V> = V extends { readonly [refPlacementBrand]: infer P extends Placement } ? P : never;

type MarkRefPlacement<V, P extends Placement> = V & { readonly [refPlacementBrand]: P };

type AssertRefsMatchPlacement<F extends Fields, P extends Placement, Self> =
  Exclude<RefPlacementOf<F[keyof F]>, P> extends never ? Self : never;

export type TypedValidator<T, Optional extends boolean = false> = Optional extends true
  ? Validator<T, true>
  : Omit<Validator<T, false>, "optional"> & {
      readonly optional: () => TypedValidator<T, true>;
    };

export interface TypedTableDefinition<
  F extends Fields = Fields,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
  P extends Placement = Placement,
  Synced extends boolean = boolean,
  Name extends string = string,
  Visible extends string = string,
> extends TableDefinition<F, I, S> {
  readonly [tableHandleBrand]: true;
  readonly placement: P;
  readonly syncConfig?: SyncMetadata;
  readonly _placement?: P;
  readonly _synced?: Synced;
  readonly _tableName?: Name;
  readonly _visible?: Visible;
}

export interface RunnerTableDefinition<
  F extends Fields = Fields,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
  Synced extends boolean = false,
  Name extends string = string,
> extends TypedTableDefinition<F, I, S, "runner", Synced, Name> {
  sync<const Visible extends Extract<keyof F, string> = Extract<keyof F, string>>(
    options?: SyncOptions<F> & { readonly visibleFields?: readonly Visible[] },
  ): TypedTableDefinition<F, I, S, "runner", true, Name, Visible>;
}

export type TableHandleTarget<P extends Placement = Placement> =
  | TypedTableDefinition<Fields, Indexes, SearchIndexes, P, boolean, string>
  | TableReference<string>;

type IdTypeForTarget<Target> =
  Target extends TableReference<infer Name>
    ? Id<Name>
    : Target extends TypedTableDefinition<Fields, Indexes, SearchIndexes, Placement, boolean, infer Name>
      ? string extends Name
        ? Id<string> & { readonly [idTargetBrand]: Target }
        : Id<Name>
      : never;

type PlacementOfTarget<Target> =
  Target extends TypedTableDefinition<Fields, Indexes, SearchIndexes, infer P, boolean, string>
    ? P
    : Target extends TableReference<string>
      ? "server"
      : never;

type HandleLookup = (handle: object, kind: "id" | "ref") => string;
type DescriptionResolver = (lookup: HandleLookup) => ValidatorDescription;

interface DeferredTargetValidator {
  readonly [TARGET_HANDLE_SYMBOL]?: object;
  readonly [TARGET_KIND_SYMBOL]?: "id" | "ref";
  readonly [RESOLVE_DESCRIPTION_SYMBOL]?: DescriptionResolver;
}

function getResolver(validator: Validator<unknown, boolean>): DescriptionResolver | undefined {
  return (validator as unknown as DeferredTargetValidator)[RESOLVE_DESCRIPTION_SYMBOL];
}

function resolveWithLookup(
  validator: Validator<unknown, boolean>,
  lookup: HandleLookup,
): ValidatorDescription {
  const resolver = getResolver(validator);
  return resolver ? resolver(lookup) : validator.description;
}

function makeTypedValidator<T, Extra extends object = Record<never, never>>(
  base: Validator<T, false>,
  extra?: Extra,
): TypedValidator<T, false> & Extra {
  const baseResolver = extra ? (extra as DeferredTargetValidator)[RESOLVE_DESCRIPTION_SYMBOL] : undefined;
  const result = {
    ...base,
    ...extra,
    optional() {
      const optBase = v.optional(base);
      const optExtra: DeferredTargetValidator = baseResolver
        ? {
            ...(extra as DeferredTargetValidator),
            [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
              Object.freeze({ kind: "optional" as const, inner: baseResolver(lookup) }),
          }
        : { ...(extra as DeferredTargetValidator) };
      return Object.freeze({
        ...optBase,
        ...optExtra,
      });
    },
  };
  return Object.freeze(result) as unknown as TypedValidator<T, false> & Extra;
}

function isTableHandle(value: unknown): value is TypedTableDefinition {
  return (
    value !== null && typeof value === "object" && (value as Record<symbol, unknown>)[HANDLE_SYMBOL] === true
  );
}

function isTableReference(value: unknown): value is TableReference<string> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Partial<TableReference<string>>).qualifiedName === "string"
  );
}

function resolveHandleDescription(
  kind: "id" | "ref",
  target: TableHandleTarget,
): { description: ValidatorDescription; handle?: object } {
  if (isTableHandle(target)) {
    const bound = boundTableNames.get(target);
    return {
      description: Object.freeze({ kind, table: bound ?? "" }),
      handle: target,
    };
  }
  if (isTableReference(target)) {
    return {
      description: Object.freeze({ kind, table: target.qualifiedName }),
    };
  }
  throw new Error(`t.${kind}() requires a placed table handle (call .server() or .runner() first)`);
}

function datetimeValidator(): TypedValidator<string, false> {
  return makeTypedValidator<string>({
    description: Object.freeze({ kind: "string", format: "datetime" }),
    optional: false,
  });
}

export const t = {
  string: (): TypedValidator<string, false> => makeTypedValidator(v.string()),
  number: (): TypedValidator<number, false> => makeTypedValidator(v.number()),
  boolean: (): TypedValidator<boolean, false> => makeTypedValidator(v.boolean()),
  null: (): TypedValidator<null, false> => makeTypedValidator(v.null()),
  any: (): TypedValidator<JsonValue, false> => makeTypedValidator(v.any()),
  datetime: (): TypedValidator<string, false> => datetimeValidator(),
  file: (options?: FileOptions): TypedValidator<string, false> => makeTypedValidator(v.file(options)),
  literal<const T extends string | number | boolean | null>(value: T): TypedValidator<T, false> {
    return makeTypedValidator(v.literal(value));
  },
  id<Target extends TableHandleTarget>(target: Target): TypedValidator<IdTypeForTarget<Target>, false> {
    const { description, handle } = resolveHandleDescription("id", target);
    const extra: DeferredTargetValidator = handle
      ? {
          [TARGET_HANDLE_SYMBOL]: handle,
          [TARGET_KIND_SYMBOL]: "id",
          [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
            Object.freeze({ kind: "id" as const, table: lookup(handle, "id") }),
        }
      : {};
    return makeTypedValidator<IdTypeForTarget<Target>, DeferredTargetValidator>(
      { description, optional: false },
      extra,
    ) as TypedValidator<IdTypeForTarget<Target>, false>;
  },
  ref<Target extends TableHandleTarget>(
    target: Target,
  ): MarkRefPlacement<TypedValidator<IdTypeForTarget<Target>, false>, PlacementOfTarget<Target>> {
    const { description, handle } = resolveHandleDescription("ref", target);
    const extra: DeferredTargetValidator = handle
      ? {
          [TARGET_HANDLE_SYMBOL]: handle,
          [TARGET_KIND_SYMBOL]: "ref",
          [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
            Object.freeze({ kind: "ref" as const, table: lookup(handle, "ref") }),
        }
      : {};
    return makeTypedValidator<IdTypeForTarget<Target>, DeferredTargetValidator>(
      { description, optional: false },
      extra,
    ) as unknown as MarkRefPlacement<
      TypedValidator<IdTypeForTarget<Target>, false>,
      PlacementOfTarget<Target>
    >;
  },
  array<V extends Validator<unknown, boolean>>(item: V): TypedValidator<Infer<V>[], false> {
    const itemResolver = getResolver(item);
    const extra: DeferredTargetValidator = itemResolver
      ? {
          [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
            Object.freeze({ kind: "array" as const, item: itemResolver(lookup) }),
        }
      : {};
    return makeTypedValidator(v.array(item), extra);
  },
  object<F extends Fields>(fields: F): TypedValidator<ObjectValue<F>, false> {
    const entries = Object.entries(fields);
    const hasDeferred = entries.some(([, field]) => getResolver(field) !== undefined);
    const extra: DeferredTargetValidator = hasDeferred
      ? {
          [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) => {
            const resolvedFields: Record<string, ValidatorDescription> = {};
            for (const [key, field] of entries) {
              resolvedFields[key] = resolveWithLookup(field, lookup);
            }
            return Object.freeze({
              kind: "object" as const,
              fields: Object.freeze(resolvedFields),
            });
          },
        }
      : {};
    return makeTypedValidator(v.object(fields), extra);
  },
  optional<V extends Validator<unknown, boolean>>(
    inner: V,
  ): MarkRefPlacement<TypedValidator<Infer<V>, true>, RefPlacementOf<V>> {
    const base = v.optional(inner);
    const deferred = inner as unknown as DeferredTargetValidator;
    const innerResolver = getResolver(inner);
    const extra: DeferredTargetValidator = {
      ...(deferred[TARGET_HANDLE_SYMBOL]
        ? {
            [TARGET_HANDLE_SYMBOL]: deferred[TARGET_HANDLE_SYMBOL],
            [TARGET_KIND_SYMBOL]: deferred[TARGET_KIND_SYMBOL],
          }
        : {}),
      ...(innerResolver
        ? {
            [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
              Object.freeze({ kind: "optional" as const, inner: innerResolver(lookup) }),
          }
        : {}),
    };
    return Object.freeze({
      ...base,
      ...extra,
    }) as unknown as MarkRefPlacement<TypedValidator<Infer<V>, true>, RefPlacementOf<V>>;
  },
  union<V extends readonly [Validator<unknown, boolean>, ...Validator<unknown, boolean>[]]>(
    ...members: V
  ): TypedValidator<Infer<V[number]>, false> {
    const hasDeferred = members.some((member) => getResolver(member) !== undefined);
    const extra: DeferredTargetValidator = hasDeferred
      ? {
          [RESOLVE_DESCRIPTION_SYMBOL]: (lookup) =>
            Object.freeze({
              kind: "union" as const,
              members: members.map((member) => resolveWithLookup(member, lookup)),
            }),
        }
      : {};
    return makeTypedValidator(v.union(...members), extra);
  },
};

export interface UnplacedTableBuilder<
  F extends Fields = Fields,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
> {
  index<
    const K extends readonly [
      FieldToken<Extract<keyof F, string>>,
      ...FieldToken<Extract<keyof F, string>>[],
    ],
  >(
    selector: (fields: FieldSelector<F>) => K,
  ): UnplacedTableBuilder<F, I & Record<AutoIndexName<"by", ExtractFieldNames<K>>, ExtractFieldNames<K>>, S>;
  index<
    N extends string,
    const K extends readonly [
      FieldToken<Extract<keyof F, string>>,
      ...FieldToken<Extract<keyof F, string>>[],
    ],
  >(
    name: N,
    selector: (fields: FieldSelector<F>) => K,
  ): UnplacedTableBuilder<F, I & Record<N, ExtractFieldNames<K>>, S>;
  unique<
    const K extends readonly [
      FieldToken<Extract<keyof F, string>>,
      ...FieldToken<Extract<keyof F, string>>[],
    ],
  >(
    selector: (fields: FieldSelector<F>) => K,
  ): UnplacedTableBuilder<
    F,
    I & Record<AutoIndexName<"uniq", ExtractFieldNames<K>>, ExtractFieldNames<K>>,
    S
  >;
  unique<
    N extends string,
    const K extends readonly [
      FieldToken<Extract<keyof F, string>>,
      ...FieldToken<Extract<keyof F, string>>[],
    ],
  >(
    name: N,
    selector: (fields: FieldSelector<F>) => K,
  ): UnplacedTableBuilder<F, I & Record<N, ExtractFieldNames<K>>, S>;
  searchIndex<
    N extends string,
    SF extends Extract<keyof F, string>,
    const FF extends readonly Extract<keyof F, string>[] = readonly [],
  >(
    name: N,
    config: { readonly searchField: SF; readonly filterFields?: FF },
  ): UnplacedTableBuilder<F, I, S & Record<N, { readonly searchField: SF; readonly filterFields: FF }>>;
  server(
    this: AssertRefsMatchPlacement<F, "server", UnplacedTableBuilder<F, I, S>>,
  ): TypedTableDefinition<F, I, S, "server", false>;
  runner(
    this: AssertRefsMatchPlacement<F, "runner", UnplacedTableBuilder<F, I, S>>,
  ): RunnerTableDefinition<F, I, S, false>;
}

const MAX_INDEXES_PER_TABLE = 32;
const MAX_INDEX_FIELDS = 16;

function createFieldSelector<F extends Fields>(snapshot: F): FieldSelector<F> {
  const selector: Record<string, FieldToken> = Object.create(null);
  for (const key of Object.keys(snapshot)) {
    selector[key] = Object.freeze({
      [FIELD_TOKEN_SYMBOL]: true,
      name: key,
    }) as unknown as FieldToken;
  }
  return Object.freeze(selector) as FieldSelector<F>;
}

function extractTokenNames(snapshot: Fields, tokens: readonly unknown[]): string[] {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    throw new Error("An index needs at least one field");
  }
  if (tokens.length > MAX_INDEX_FIELDS) {
    throw new Error(`An index has at most ${MAX_INDEX_FIELDS} fields`);
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const token of tokens) {
    if (
      token === null ||
      typeof token !== "object" ||
      (token as Record<symbol, unknown>)[FIELD_TOKEN_SYMBOL] !== true ||
      typeof (token as FieldToken).name !== "string"
    ) {
      throw new Error("Index callback must return field tokens from its parameter");
    }
    const name = (token as FieldToken).name;
    if (!Object.hasOwn(snapshot, name)) {
      throw new Error(`Undeclared index field: ${name}`);
    }
    if (seen.has(name)) {
      throw new Error(`Repeated index field: ${name}`);
    }
    seen.add(name);
    names.push(name);
  }
  return names;
}

function assertSameStoreRefs(fields: Fields, placement: Placement): void {
  for (const [fieldName, validator] of Object.entries(fields)) {
    const deferred = validator as unknown as DeferredTargetValidator;
    if (deferred[TARGET_KIND_SYMBOL] === "ref" && deferred[TARGET_HANDLE_SYMBOL]) {
      const target = deferred[TARGET_HANDLE_SYMBOL] as TypedTableDefinition;
      if (target.placement !== placement) {
        throw new Error(
          `Cross-store ref is not allowed on field "${fieldName}": ${placement} table cannot ref ${target.placement} table (use t.id() instead)`,
        );
      }
    }
  }
}

function buildSyncMetadata<F extends Fields>(fields: F, options?: SyncOptions<F>): SyncMetadata {
  if (options?.allowDelete !== undefined && options.allowDelete !== false) {
    throw new Error("Sync does not support allowDelete in v2");
  }
  const allFields = Object.keys(fields);
  let visibleFields: string[];
  if (options?.visibleFields !== undefined) {
    if (!Array.isArray(options.visibleFields)) {
      throw new Error("Sync visibleFields must be an array of declared field names");
    }
    const seen = new Set<string>();
    visibleFields = [];
    for (const field of options.visibleFields) {
      if (typeof field !== "string" || !Object.hasOwn(fields, field)) {
        throw new Error(`Sync visibleField "${String(field)}" is not declared on this table`);
      }
      if (seen.has(field)) {
        throw new Error(`Sync visibleField "${field}" is listed more than once`);
      }
      seen.add(field);
      visibleFields.push(field);
    }
    for (const field of allFields) {
      if (!seen.has(field) && fields[field].description.kind !== "optional") {
        throw new Error(`Sync visibleFields cannot hide required field "${field}"`);
      }
    }
  } else {
    visibleFields = allFields;
  }
  for (const field of visibleFields) {
    if (containsRef(fields[field].description)) {
      throw new Error(`Sync cannot expose ref "${field}"; use t.id() instead`);
    }
  }
  return Object.freeze({
    mode: "one-way" as const,
    writer: "single-runner" as const,
    destination: "server" as const,
    visibleFields: Object.freeze(visibleFields),
    allowAppend: options?.allowAppend ?? true,
    allowUpdate: options?.allowUpdate ?? true,
    allowDelete: false as const,
  });
}

function buildPlacedTable<
  F extends Fields,
  I extends Indexes,
  S extends SearchIndexes,
  P extends Placement,
  Synced extends boolean,
>(
  snapshot: F,
  indexes: readonly IndexDefinition[],
  searchIndexes: readonly SearchIndexDefinition[],
  placement: P,
  sync?: SyncMetadata,
): TypedTableDefinition<F, I, S, P, Synced> {
  const description = v.object(snapshot).description;
  const base = {
    [HANDLE_SYMBOL]: true as const,
    fields: snapshot,
    description,
    indexes,
    searchIndexes,
    placement,
    ...(sync ? { syncConfig: sync } : {}),
    index: () => {
      throw new Error("Declare indexes before calling .server() or .runner()");
    },
    unique: () => {
      throw new Error("Declare unique indexes before calling .server() or .runner()");
    },
    searchIndex: () => {
      throw new Error("Declare search indexes before calling .server() or .runner()");
    },
    ...(placement === "runner" && !sync
      ? {
          sync(options?: SyncOptions<F>) {
            return buildPlacedTable<F, I, S, "runner", true>(
              snapshot,
              indexes,
              searchIndexes,
              "runner",
              buildSyncMetadata(snapshot, options),
            );
          },
        }
      : {}),
  };
  return Object.freeze(base) as unknown as TypedTableDefinition<F, I, S, P, Synced>;
}

export function table<F extends Fields>(
  fields: F & { [K in keyof F]: TableField<F[K]> },
): UnplacedTableBuilder<F, Record<never, never>, Record<never, never>> {
  if (Object.hasOwn(fields, "_id") || Object.hasOwn(fields, "_creationTime")) {
    throw new Error("Table fields cannot declare _id or _creationTime: the host owns them");
  }
  const snapshot: F = Object.freeze({ ...fields });
  const selector = createFieldSelector(snapshot);

  const makeBuilder = (
    indexes: readonly IndexDefinition[],
    searchIndexes: readonly SearchIndexDefinition[],
  ): UnplacedTableBuilder<F, Indexes, SearchIndexes> => {
    const addIndex = (
      nameOrSelector: string | ((f: FieldSelector<F>) => readonly FieldToken[]),
      maybeSelector: ((f: FieldSelector<F>) => readonly FieldToken[]) | undefined,
      unique: boolean,
    ) => {
      const hasExplicitName = typeof nameOrSelector === "string";
      const fn = hasExplicitName ? maybeSelector : nameOrSelector;
      if (typeof fn !== "function") {
        throw new Error("Index declaration requires a field selector callback");
      }
      const fieldNames = extractTokenNames(snapshot, fn(selector));
      const name = hasExplicitName ? nameOrSelector : `${unique ? "uniq" : "by"}_${fieldNames.join("_")}`;
      assertIndexName(name);
      if (indexes.some((idx) => idx.name === name)) {
        throw new Error(`Duplicate index: ${name}`);
      }
      if (indexes.length >= MAX_INDEXES_PER_TABLE) {
        throw new Error(`A table has at most ${MAX_INDEXES_PER_TABLE} indexes`);
      }
      return makeBuilder(
        Object.freeze([...indexes, Object.freeze({ name, fields: Object.freeze(fieldNames), unique })]),
        searchIndexes,
      );
    };

    const addSearch = (name: string, config: SearchIndexConfig) => {
      assertIndexName(name);
      if (searchIndexes.some((idx) => idx.name === name)) {
        throw new Error(`Duplicate search index: ${name}`);
      }
      if (searchIndexes.length >= MAX_INDEXES_PER_TABLE) {
        throw new Error(`A table has at most ${MAX_INDEXES_PER_TABLE} search indexes`);
      }
      if (!Object.hasOwn(snapshot, config.searchField)) {
        throw new Error(`Undeclared search field: ${config.searchField}`);
      }
      const filterFields = config.filterFields ?? [];
      if (filterFields.length > MAX_INDEX_FIELDS) {
        throw new Error(`A search index has at most ${MAX_INDEX_FIELDS} filter fields`);
      }
      for (const field of filterFields) {
        if (!Object.hasOwn(snapshot, field)) {
          throw new Error(`Undeclared search filter field: ${field}`);
        }
      }
      return makeBuilder(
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
      index: (
        nameOrSelector: string | ((f: FieldSelector<F>) => readonly FieldToken[]),
        maybeSelector?: (f: FieldSelector<F>) => readonly FieldToken[],
      ) => addIndex(nameOrSelector, maybeSelector, false),
      unique: (
        nameOrSelector: string | ((f: FieldSelector<F>) => readonly FieldToken[]),
        maybeSelector?: (f: FieldSelector<F>) => readonly FieldToken[],
      ) => addIndex(nameOrSelector, maybeSelector, true),
      searchIndex: (name: string, config: SearchIndexConfig) => addSearch(name, config),
      server() {
        assertSameStoreRefs(snapshot, "server");
        return buildPlacedTable<F, Indexes, SearchIndexes, "server", false>(
          snapshot,
          indexes,
          searchIndexes,
          "server",
        );
      },
      runner() {
        assertSameStoreRefs(snapshot, "runner");
        return buildPlacedTable<F, Indexes, SearchIndexes, "runner", false>(
          snapshot,
          indexes,
          searchIndexes,
          "runner",
        );
      },
    }) as unknown as UnplacedTableBuilder<F, Indexes, SearchIndexes>;
  };

  return makeBuilder(Object.freeze([]), Object.freeze([])) as unknown as UnplacedTableBuilder<
    F,
    Record<never, never>,
    Record<never, never>
  >;
}

export interface TypedSchemaDefinition<
  T extends Record<string, TypedTableDefinition> = Record<string, TypedTableDefinition>,
> extends SchemaDefinition<T> {
  readonly version: 2;
}

export type WithTableName<T extends TypedTableDefinition, Name extends string> =
  T extends TypedTableDefinition<infer F, infer I, infer S, infer P, infer Synced, string, infer Visible>
    ? TypedTableDefinition<F, I, S, P, Synced, Name, Visible>
    : T;

export type NamedTables<T extends Record<string, TypedTableDefinition>> = {
  readonly [K in keyof T]: K extends string ? WithTableName<T[K], K> : T[K];
};

type TableNameForHandle<Tables extends Record<string, TypedTableDefinition>, Target> = {
  [K in Extract<keyof Tables, string>]: Tables[K] extends TypedTableDefinition<
    infer TF,
    infer TI,
    infer TS,
    infer TP,
    infer TSynced,
    string
  >
    ? Target extends TypedTableDefinition<infer F, infer I, infer S, infer P, infer Synced, string>
      ? [TF, TI, TS, TP, TSynced] extends [F, I, S, P, Synced]
        ? [F, I, S, P, Synced] extends [TF, TI, TS, TP, TSynced]
          ? K
          : never
        : never
      : never
    : never;
}[Extract<keyof Tables, string>];

export type ResolveHandleIds<
  V,
  Tables extends Record<string, TypedTableDefinition>,
> = V extends Id<string> & { readonly [idTargetBrand]: infer Target }
  ? [TableNameForHandle<Tables, Target>] extends [never]
    ? Id<string>
    : Id<TableNameForHandle<Tables, Target>>
  : V extends string
    ? V
    : V extends readonly (infer Item)[]
      ? ResolveHandleIds<Item, Tables>[]
      : V extends object
        ? { [K in keyof V]: ResolveHandleIds<V[K], Tables> }
        : V;

type ResolveTablesModel<
  M extends Record<string, object>,
  Tables extends Record<string, TypedTableDefinition>,
> = {
  [K in keyof M]: K extends string ? ResolveHandleIds<M[K], Tables> : M[K];
};

// A server reads only projected columns and indexes whose entire definition
// is visible. The Runner retains the original table and its write methods.
type Projection<T extends TypedTableDefinition> =
  T extends TypedTableDefinition<infer F, infer I, infer S, "runner", true, string, infer Visible>
    ? TableDefinition<
        Pick<F, Extract<keyof F, Visible>>,
        { [N in keyof I as I[N][number] extends Visible ? N : never]: I[N] },
        {
          [
            N in keyof S as S[N]["searchField"] | S[N]["filterFields"][number] extends Visible ? N : never
          ]: S[N];
        }
      >
    : never;

type ProjectionKeys<S extends TypedSchemaDefinition> = {
  [K in keyof S["tables"]]: S["tables"][K] extends TypedTableDefinition<
    Fields,
    Indexes,
    SearchIndexes,
    "runner",
    true
  >
    ? K
    : never;
}[keyof S["tables"]];

export type TablesByPlacement<S extends TypedSchemaDefinition, P extends Placement> = {
  [
    K in keyof S["tables"] as S["tables"][K]["placement"] extends P
      ? K
      : P extends "server"
        ? K & ProjectionKeys<S>
        : never
  ]: S["tables"][K]["placement"] extends P ? S["tables"][K] : Projection<S["tables"][K]>;
};

declare const readOnlyTables: unique symbol;

export type WritableTable<M> = Exclude<
  Extract<keyof M, string>,
  M extends { readonly [readOnlyTables]: infer K } ? K : never
>;

export type ModelForPlacement<S extends TypedSchemaDefinition, P extends Placement> = ResolveTablesModel<
  ModelFromSchema<SchemaDefinition<TablesByPlacement<S, P>>>,
  S["tables"]
> &
  (P extends "server"
    ? [ProjectionKeys<S>] extends [never]
      ? unknown
      : { readonly [readOnlyTables]: ProjectionKeys<S> }
    : unknown);

/** Hooks and triggers run on the server and see its projections just like
 * createServer. A v1 schema has no placement metadata. */
export type ServerModel<S extends SchemaDefinition> = S extends TypedSchemaDefinition
  ? ModelForPlacement<S, "server">
  : ModelFromSchema<S>;

export function filterSchemaByPlacement(schema: SchemaDefinition, placement: Placement): SchemaDefinition {
  if (schema.version !== 2) return schema;
  const tables: Record<string, TableDefinition> = {};
  for (const [name, table] of Object.entries(schema.tables)) {
    if (table.placement === placement) {
      tables[name] = table;
    } else if (placement === "server" && table.syncConfig) {
      const visible = new Set(table.syncConfig.visibleFields);
      tables[name] = Object.freeze({
        ...table,
        placement: "server",
        fields: Object.freeze(
          Object.fromEntries(Object.entries(table.fields).filter(([key]) => visible.has(key))),
        ),
        indexes: table.indexes.filter((index) => index.fields.every((key) => visible.has(key))),
        searchIndexes: table.searchIndexes.filter(
          (index) => visible.has(index.searchField) && index.filterFields.every((key) => visible.has(key)),
        ),
      });
    }
  }
  return Object.freeze({ version: 2 as const, tables: Object.freeze(tables) });
}

function resolveValidatorDescription(
  validator: Validator<unknown, boolean>,
  tableName: string,
  fieldName: string,
  placement: Placement,
  handleToName: Map<object, string>,
): ValidatorDescription {
  return resolveWithLookup(validator, (targetHandle, targetKind) => {
    const resolvedName = handleToName.get(targetHandle) ?? boundTableNames.get(targetHandle);
    if (!resolvedName) {
      throw new Error(
        `Field ${tableName}.${fieldName} references a table handle that is not registered in schema()`,
      );
    }
    if (targetKind === "ref") {
      if (!handleToName.has(targetHandle)) {
        throw new Error(`Ref ${tableName}.${fieldName} must reference a table in the same schema()`);
      }
      const targetTable = targetHandle as TypedTableDefinition;
      if (targetTable.placement !== placement) {
        throw new Error(
          `Cross-store ref ${tableName}.${fieldName} is not allowed: ${placement} table cannot ref ${targetTable.placement} table`,
        );
      }
    }
    return resolvedName;
  });
}

/** Resolve any deferred t.id(handle)/t.ref(handle) validators for runtime function args/returns. */
export function resolveValidatorForRuntime<V extends Validator<unknown, boolean>>(
  validator: V,
  contextLabel: string,
): V {
  const resolver = getResolver(validator);
  if (!resolver) return validator;
  const description = resolver((targetHandle) => {
    const resolvedName = boundTableNames.get(targetHandle);
    if (!resolvedName) {
      throw new Error(`${contextLabel} references a table handle that is not registered in schema()`);
    }
    return resolvedName;
  });
  return Object.freeze({
    ...validator,
    description,
  });
}

export function resolveFieldsForRuntime<F extends Fields>(
  fields: F | undefined,
  contextLabel: string,
): F | undefined {
  if (!fields) return fields;
  let changed = false;
  const resolved: Record<string, Validator<unknown, boolean>> = {};
  for (const [key, field] of Object.entries(fields)) {
    const next = resolveValidatorForRuntime(field, `${contextLabel}.${key}`);
    if (next !== field) changed = true;
    resolved[key] = next;
  }
  return changed ? (Object.freeze(resolved) as F) : fields;
}

export function schema<T extends Record<string, TypedTableDefinition>>(
  tables: T,
): TypedSchemaDefinition<NamedTables<T>> {
  const handleToName = new Map<object, string>();
  for (const [name, definition] of Object.entries(tables)) {
    assertTable(name);
    if (
      !isTableHandle(definition) ||
      (definition.placement !== "server" && definition.placement !== "runner")
    ) {
      throw new Error(`Table "${name}" must declare explicit placement via .server() or .runner()`);
    }
    if (handleToName.has(definition)) {
      throw new Error(
        `Table handle cannot be registered under multiple names ("${handleToName.get(definition)}" and "${name}")`,
      );
    }
    handleToName.set(definition, name);
  }

  // Bind handles so t.id(handle) in function args resolves to the registered key.
  for (const [handle, name] of handleToName) {
    boundTableNames.set(handle, name);
  }

  const resolvedTables: Record<string, TypedTableDefinition> = {};
  for (const [tableName, definition] of Object.entries(tables)) {
    const resolvedFieldDescriptions: Record<string, ValidatorDescription> = {};
    const resolvedFields: Record<string, Validator<unknown, boolean>> = {};
    for (const [fieldName, fieldValidator] of Object.entries(definition.fields)) {
      const description = resolveValidatorDescription(
        fieldValidator,
        tableName,
        fieldName,
        definition.placement,
        handleToName,
      );
      const inner = description.kind === "optional" ? description.inner : description;
      if (inner.kind !== "ref" && containsRef(inner)) {
        throw new Error(`Ref ${tableName}.${fieldName} must be a top-level table field`);
      }
      if (inner.kind !== "file" && containsKind(inner, "file")) {
        throw new Error(`File ${tableName}.${fieldName} must be a top-level table field`);
      }
      if (inner.kind === "file" && (!fieldName || fieldName.includes("."))) {
        throw new Error(`File field name must be nonempty and contain no dots: ${tableName}.${fieldName}`);
      }
      resolvedFieldDescriptions[fieldName] = description;
      // Index predicates validate against the field itself, not the table
      // description. Keep deferred ID/ref targets resolved in both places.
      resolvedFields[fieldName] =
        description === fieldValidator.description
          ? fieldValidator
          : Object.freeze({ ...fieldValidator, description });
    }

    resolvedTables[tableName] = Object.freeze({
      ...definition,
      fields: Object.freeze(resolvedFields),
      description: Object.freeze({
        kind: "object" as const,
        fields: Object.freeze(resolvedFieldDescriptions),
      }),
    }) as TypedTableDefinition;
  }

  return Object.freeze({
    version: 2 as const,
    tables: Object.freeze(resolvedTables) as NamedTables<T>,
  });
}
