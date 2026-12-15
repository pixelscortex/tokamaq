// Database capabilities are scoped to a handler. Query objects are immutable
// plans: reusing a base builder never inherits another caller's filters/limit.
// Only terminal methods reach the host, which owns storage and atomicity.
import type {
  EqualityClause,
  FilterExpr,
  HostBridge,
  IndexQuery,
  PaginationOptions,
  PaginationResult,
  RangeClause,
  SearchQuery,
  StoredDocument,
} from "./host";
import { callHost } from "./host";
import { buildFilter, combineFilters, type ExpressionOrValue, type FilterBuilder } from "./database-filter";
import type {
  DataModel,
  Indexes,
  IndexesFor,
  SchemaDefinition,
  SearchIndexes,
  SearchIndexesFor,
} from "./schema";
import { assertIndexName } from "./schema";
import type { Fields } from "./validators";
import type { WritableTable } from "./typed-schema";
import { validate } from "./validators";
import type { Id, JsonObject, JsonValue } from "./values";
import { assertId, assertJson, assertTable, isPlainObject, jsonSnapshot } from "./values";

type Table<M extends DataModel> = Extract<keyof M, string>;

export type Doc<M extends DataModel, T extends Table<M>> = M[T] & {
  _id: Id<T>;
  _creationTime: number;
};

declare const rangeType: unique symbol;
export interface IndexBounds {
  readonly [rangeType]: true;
}
type FieldValue<D, K extends string> = K extends keyof D ? D[K] : never;
type Lower<D, K extends string, R> = {
  gt(field: K, value: NoInfer<FieldValue<D, K>>): R;
  gte(field: K, value: NoInfer<FieldValue<D, K>>): R;
};
type Upper<D, K extends string, R> = {
  lt(field: K, value: NoInfer<FieldValue<D, K>>): R;
  lte(field: K, value: NoInfer<FieldValue<D, K>>): R;
};
export type IndexRange<D, F extends readonly string[]> = IndexBounds &
  (F extends readonly [infer K extends string, ...infer Rest extends string[]]
    ? { eq(field: K, value: NoInfer<FieldValue<D, K>>): IndexRange<D, Rest> } & Lower<
        D,
        K,
        IndexBounds & Upper<D, K, IndexBounds>
      > &
        Upper<D, K, IndexBounds & Lower<D, K, IndexBounds>>
    : number extends F["length"]
      ? { eq<K extends Extract<keyof D, string>>(field: K, value: NoInfer<D[K]>): IndexRange<D, F> } & Lower<
          D,
          Extract<keyof D, string>,
          IndexBounds & Upper<D, Extract<keyof D, string>, IndexBounds>
        > &
          Upper<D, Extract<keyof D, string>, IndexBounds & Lower<D, Extract<keyof D, string>, IndexBounds>>
      : Record<never, never>);

declare const searchType: unique symbol;
export interface SearchFilter {
  readonly [searchType]: true;
}
export interface SearchFilterFinalizer<D, FF extends readonly string[]> extends SearchFilter {
  eq<K extends FF[number] & Extract<keyof D, string>>(
    field: K,
    value: NoInfer<FieldValue<D, K>>,
  ): SearchFilterFinalizer<D, FF>;
}
export interface SearchFilterBuilder<
  D,
  Config extends { readonly searchField: string; readonly filterFields: readonly string[] },
> {
  search(field: Config["searchField"], query: string): SearchFilterFinalizer<D, Config["filterFields"]>;
}

export interface BaseQueryResult<D extends object> {
  filter(predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>): BaseQueryResult<D>;
  take(count: number): Promise<D[]>;
  first(): Promise<D | null>;
  unique(): Promise<D | null>;
  paginate(opts: PaginationOptions): Promise<PaginationResult<D>>;
  collect(): Promise<D[]>;
}

export interface QueryResult<D extends object> extends BaseQueryResult<D> {
  filter(predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>): QueryResult<D>;
  order(direction: "asc" | "desc"): QueryResult<D>;
}

// A query that already has a `where` filter. It has no `withIndex`: filters and
// an index cannot be mixed via `where` (use `.withIndex(...).filter(...)` instead).
export interface FilteredQuery<D extends object> extends QueryResult<D> {
  where<K extends Extract<keyof D, string>>(field: K, operator: "=", value: NoInfer<D[K]>): FilteredQuery<D>;
  filter(predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>): FilteredQuery<D>;
  order(direction: "asc" | "desc"): FilteredQuery<D>;
}

export interface TableQuery<
  D extends object,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
> extends QueryResult<D> {
  fullTableScan(): QueryResult<D>;
  where<K extends Extract<keyof D, string>>(field: K, operator: "=", value: NoInfer<D[K]>): FilteredQuery<D>;
  filter(predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>): QueryResult<D>;
  order(direction: "asc" | "desc"): TableQuery<D, I, S>;
  withIndex<N extends Extract<keyof I, string>>(
    name: N,
    range?: (q: IndexRange<D, I[N]>) => IndexBounds,
  ): QueryResult<D>;
  withSearchIndex<N extends Extract<keyof S, string>>(
    name: N,
    searchFilter: (q: SearchFilterBuilder<D, S[N]>) => SearchFilter,
  ): BaseQueryResult<D>;
}

export type ReservedDbKeys = "get" | "query" | "insert" | "patch" | "replace" | "delete";

export interface TableHandle<
  D extends object,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
  T extends string = string,
> extends TableQuery<D, I, S> {
  get(id: Id<T>): Promise<D | null>;
  where(filter: Partial<D>): FilteredQuery<D>;
  where<K extends Extract<keyof D, string>>(field: K, operator: "=", value: NoInfer<D[K]>): FilteredQuery<D>;
}

export interface WritableTableHandle<
  D extends object,
  V extends object,
  I extends Indexes = Indexes,
  S extends SearchIndexes = SearchIndexes,
  T extends string = string,
> extends TableHandle<D, I, S, T> {
  insert(value: NoInfer<V>): Promise<Id<T>>;
  patch(id: Id<T>, value: NoInfer<Partial<V>>): Promise<null>;
  replace(id: Id<T>, value: NoInfer<V>): Promise<null>;
  delete(id: Id<T>): Promise<null>;
}

export type TableHandles<M extends DataModel, Writable extends boolean> = string extends keyof M
  ? unknown
  : {
      readonly [T in Exclude<Table<M>, ReservedDbKeys>]: T extends (
        Writable extends true ? WritableTable<M> : never
      )
        ? WritableTableHandle<Doc<M, T>, M[T], IndexesFor<M, T>, SearchIndexesFor<M, T>, T>
        : TableHandle<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>, T>;
    };

export type DatabaseReader<M extends DataModel = DataModel> = {
  get<T extends Table<M>>(id: Id<T>): Promise<Doc<M, T> | null>;
  get<T extends Table<M>>(table: T, id: Id<T>): Promise<Doc<M, T> | null>;
  query<T extends Table<M>>(table: T): TableQuery<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>>;
} & TableHandles<M, false>;

export type DatabaseWriter<M extends DataModel = DataModel> = {
  get<T extends Table<M>>(id: Id<T>): Promise<Doc<M, T> | null>;
  get<T extends Table<M>>(table: T, id: Id<T>): Promise<Doc<M, T> | null>;
  query<T extends Table<M>>(table: T): TableQuery<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>>;
  insert<T extends WritableTable<M>>(table: T, value: NoInfer<M[T]>): Promise<Id<T>>;
  patch<T extends WritableTable<M>>(id: Id<T>, value: NoInfer<Partial<M[T]>>): Promise<null>;
  patch<T extends WritableTable<M>>(table: T, id: Id<T>, value: NoInfer<Partial<M[T]>>): Promise<null>;
  replace<T extends WritableTable<M>>(id: Id<T>, value: NoInfer<M[T]>): Promise<null>;
  replace<T extends WritableTable<M>>(table: T, id: Id<T>, value: NoInfer<M[T]>): Promise<null>;
  delete<T extends WritableTable<M>>(id: Id<T>): Promise<null>;
  delete<T extends WritableTable<M>>(table: T, id: Id<T>): Promise<null>;
} & TableHandles<M, true>;

function document(value: unknown, table?: string): asserts value is StoredDocument {
  assertJson(value, "host document");
  if (!isPlainObject(value)) throw new Error("Host returned a non-object document");
  assertId(value._id, table);
  if (typeof value._creationTime !== "number" || !Number.isFinite(value._creationTime)) {
    throw new Error("Host document needs a finite _creationTime in epoch milliseconds");
  }
}

function writeValue(value: unknown): JsonObject {
  assertJson(value, "document");
  if (!isPlainObject(value)) throw new Error("Document must be an object");
  if (Object.hasOwn(value, "_id") || Object.hasOwn(value, "_creationTime")) {
    throw new Error("Writes cannot set _id or _creationTime");
  }
  return jsonSnapshot(value) as JsonObject;
}

const rangeState = Symbol("tokamaq.indexRange");
interface RangeState {
  owner: object;
  eq: EqualityClause[];
  range: RangeClause[];
}
function indexRange(state: RangeState, fields?: readonly string[], validators?: Fields): object {
  const append = (operator: "eq" | RangeClause["operator"], field: string, value: unknown) => {
    if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))
      throw new Error("Index field must be a single ASCII identifier");
    if (fields && fields[state.eq.length] !== field)
      throw new Error(
        operator === "eq"
          ? "Index equalities must follow its leading field order"
          : "Index range must constrain the field after the equality prefix",
      );
    const snapshot = jsonSnapshot(value, "index value");
    if (validators?.[field]) validate(validators[field].description, snapshot, `index ${field}`);
    if (operator === "eq") {
      if (state.range.length) throw new Error("Cannot add equality after an index range");
      if (state.eq.some((clause) => clause.field === field)) throw new Error("Repeated index equality field");
      return indexRange({ ...state, eq: [...state.eq, { field, value: snapshot }] }, fields, validators);
    }
    const lower = operator === "gt" || operator === "gte";
    if (
      state.eq.some((clause) => clause.field === field) ||
      state.range.some((clause) => clause.field !== field)
    )
      throw new Error("Index range must constrain the field after the equality prefix");
    if (state.range.some((clause) => (clause.operator === "gt" || clause.operator === "gte") === lower))
      throw new Error("An index range accepts one lower and one upper bound");
    return indexRange(
      { ...state, range: [...state.range, { field, operator, value: snapshot }] },
      fields,
      validators,
    );
  };
  return Object.freeze({
    [rangeState]: state,
    eq: (field: string, value: unknown) => append("eq", field, value),
    gt: (field: string, value: unknown) => append("gt", field, value),
    gte: (field: string, value: unknown) => append("gte", field, value),
    lt: (field: string, value: unknown) => append("lt", field, value),
    lte: (field: string, value: unknown) => append("lte", field, value),
  });
}

const searchState = Symbol("tokamaq.searchState");
interface SearchBuilderState {
  owner: object;
  searchField?: string;
  query?: string;
  eq: EqualityClause[];
}
function searchFilterBuilder(
  state: SearchBuilderState,
  expectedSearchField?: string,
  allowedFilters?: readonly string[],
  validators?: Fields,
): object {
  const finalizer = (next: SearchBuilderState): object =>
    Object.freeze({
      [searchState]: next,
      eq(field: string, value: unknown) {
        if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))
          throw new Error("Search filter field must be a single ASCII identifier");
        if (allowedFilters && !allowedFilters.includes(field))
          throw new Error(`Field ${field} is not a filterField on this search index`);
        if (next.eq.some((clause) => clause.field === field))
          throw new Error(`Repeated search filter field: ${field}`);
        const snapshot = jsonSnapshot(value, "search filter value");
        if (validators?.[field]) validate(validators[field].description, snapshot, `search ${field}`);
        return finalizer({ ...next, eq: [...next.eq, { field, value: snapshot }] });
      },
    });

  return Object.freeze({
    [searchState]: state,
    search(field: string, query: string) {
      if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))
        throw new Error("Search field must be a single ASCII identifier");
      if (expectedSearchField && field !== expectedSearchField)
        throw new Error(`Search index searches ${expectedSearchField}, not ${field}`);
      if (typeof query !== "string") throw new Error("Search query must be a string");
      return finalizer({ ...state, searchField: field, query });
    },
  });
}

interface PlanState {
  host: HostBridge;
  table: string;
  where: EqualityClause[];
  direction: "asc" | "desc";
  schema?: SchemaDefinition;
  index?: IndexQuery;
  search?: SearchQuery;
  filter?: FilterExpr;
}

function plan<D extends object, I extends Indexes = Indexes, S extends SearchIndexes = SearchIndexes>(
  s: PlanState,
): TableQuery<D, I, S> {
  const payload = (limit: number | null) => ({
    table: s.table,
    where: s.where,
    order: s.direction,
    limit,
    ...(s.index ? { index: s.index } : {}),
    ...(s.search ? { search: s.search } : {}),
    ...(s.filter ? { filter: s.filter } : {}),
  });

  const collect = async (limit: number | null): Promise<D[]> => {
    const rows = await callHost(s.host, "db.query", payload(limit));
    if (!Array.isArray(rows)) throw new Error("Host db.query must return an array");
    for (const row of rows) document(row, s.table);
    if (limit !== null && rows.length > limit) throw new Error("Host db.query exceeded its limit");
    return rows as unknown as D[];
  };

  return Object.freeze({
    fullTableScan() {
      if (s.index || s.search) throw new Error("fullTableScan cannot be combined with an index");
      return plan<D, I, S>({ ...s });
    },
    where<K extends Extract<keyof D, string>>(field: K, operator: "=", value: D[K]) {
      if (s.index || s.search) throw new Error("where cannot be combined with withIndex or withSearchIndex");
      if (typeof field !== "string" || field.length === 0)
        throw new Error("Filter field must be a nonempty top-level name");
      if (operator !== "=") throw new Error("Only equality filters are supported");
      return plan<D, I, S>({
        ...s,
        where: [...s.where, { field, value: jsonSnapshot(value, "filter value") }],
      });
    },
    filter(predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>) {
      const expr = buildFilter(predicate);
      return plan<D, I, S>({ ...s, filter: combineFilters(s.filter, expr) });
    },
    order(direction: "asc" | "desc") {
      if (s.search) throw new Error("order cannot be used on a search index query");
      if (direction !== "asc" && direction !== "desc") throw new Error("Order must be asc or desc");
      return plan<D, I, S>({ ...s, direction });
    },
    withIndex(name: string, range?: (q: IndexRange<D, readonly string[]>) => IndexBounds) {
      assertIndexName(name);
      if (s.index || s.search || s.where.length)
        throw new Error("withIndex must be selected once before any where filters");
      const definition = s.schema?.tables[s.table]?.indexes.find((index) => index.name === name);
      if (s.schema && !definition) throw new Error(`Unknown index on ${s.table}: ${name}`);
      if (range !== undefined && typeof range !== "function")
        throw new Error("Index range must be a callback");
      const owner = {};
      const base = indexRange(
        { owner, eq: [], range: [] },
        definition?.fields,
        s.schema?.tables[s.table]?.fields,
      );
      const result = range ? range(base as IndexRange<D, readonly string[]>) : base;
      const state = (result as { [rangeState]?: RangeState } | null)?.[rangeState];
      if (!state || state.owner !== owner) throw new Error("Index callback must return its range builder");
      return plan<D, I, S>({ ...s, index: { name, eq: state.eq, range: state.range } });
    },
    withSearchIndex(
      name: string,
      callback: (
        q: SearchFilterBuilder<D, { searchField: string; filterFields: readonly string[] }>,
      ) => SearchFilter,
    ) {
      assertIndexName(name);
      if (s.index || s.search || s.where.length)
        throw new Error("withSearchIndex must be selected once before any where filters");
      const definition = s.schema?.tables[s.table]?.searchIndexes.find((index) => index.name === name);
      if (s.schema && !definition) throw new Error(`Unknown search index on ${s.table}: ${name}`);
      if (typeof callback !== "function") throw new Error("withSearchIndex requires a callback");
      const owner = {};
      const base = searchFilterBuilder(
        { owner, eq: [] },
        definition?.searchField,
        definition?.filterFields,
        s.schema?.tables[s.table]?.fields,
      );
      const result = callback(
        base as SearchFilterBuilder<D, { searchField: string; filterFields: readonly string[] }>,
      );
      const state = (result as { [searchState]?: SearchBuilderState } | null)?.[searchState];
      if (!state || state.owner !== owner || !state.searchField || state.query === undefined) {
        throw new Error("withSearchIndex callback must call q.search(field, query)");
      }
      return plan<D, I, S>({
        ...s,
        search: { name, searchField: state.searchField, query: state.query, eq: state.eq },
      });
    },
    take(count: number) {
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error("take count must be a nonnegative safe integer");
      return collect(count);
    },
    async first() {
      return (await collect(1))[0] ?? null;
    },
    async unique() {
      const rows = await collect(2);
      if (rows.length > 1) throw new Error("unique() query returned more than one document");
      return rows[0] ?? null;
    },
    async paginate(opts: PaginationOptions): Promise<PaginationResult<D>> {
      if (!isPlainObject(opts)) throw new Error("paginate requires an options object");
      if (!Number.isSafeInteger(opts.numItems) || opts.numItems <= 0)
        throw new Error("paginate numItems must be a positive safe integer");
      if (opts.cursor !== null && typeof opts.cursor !== "string")
        throw new Error("paginate cursor must be a string or null");
      const result = await callHost(s.host, "db.paginate", {
        ...payload(null),
        numItems: opts.numItems,
        cursor: opts.cursor,
      });
      if (!isPlainObject(result) || !Array.isArray(result.page))
        throw new Error("Host db.paginate must return a PaginationResult");
      for (const row of result.page) document(row, s.table);
      return result as unknown as PaginationResult<D>;
    },
    collect() {
      return collect(null);
    },
  }) as unknown as TableQuery<D, I, S>;
}

/** Separate objects, not just erased TS types: a query has no write methods. */
function* fileFields(schema: SchemaDefinition | undefined, table: string, value: JsonObject) {
  const tables = schema?.tables;
  if (!tables || !Object.hasOwn(tables, table)) return;
  const fields = tables[table].fields;
  for (const [name, id] of Object.entries(value)) {
    if (!Object.hasOwn(fields, name)) continue;
    const field = fields[name].description;
    const description = field.kind === "optional" ? field.inner : field;
    if (description.kind === "file") yield [`${table}.${name}`, id] as const;
  }
}

async function checkFile(host: HostBridge, target: string, id: JsonValue) {
  if (typeof id !== "string") throw new Error(`${target}: expected file id string`);
  const file = await callHost(host, "storage.get", { id });
  if (!file) throw new Error(`${target}: file does not exist`);
  if (file.field !== target) throw new Error(`${target}: file was uploaded for ${file.field}`);
}

function idTable(id: Id): string {
  const logical = id.slice(id.indexOf("/") + 1);
  return logical.slice(0, logical.indexOf(":"));
}

function resolveTableAndId(first: unknown, second?: unknown): { table?: string; id: Id } {
  if (second !== undefined) {
    if (typeof first !== "string") throw new Error("Expected table name string");
    assertTable(first);
    assertId(second, first);
    return { table: first, id: second };
  }
  assertId(first);
  return { id: first };
}

const RESERVED_DB_KEYS = new Set<string>(["get", "query", "insert", "patch", "replace", "delete"]);

function createTableHandle<M extends DataModel, T extends Table<M>>(
  table: T,
  reader: {
    get(table: T, id: Id<T>): Promise<Doc<M, T> | null>;
    query(table: T): TableQuery<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>>;
  },
  writer?: {
    insert(table: T, value: M[T]): Promise<Id<T>>;
    patch(table: T, id: Id<T>, value: Partial<M[T]>): Promise<null>;
    replace(table: T, id: Id<T>, value: M[T]): Promise<null>;
    delete(table: T, id: Id<T>): Promise<null>;
  },
) {
  const base = {
    get: (id: Id<T>) => reader.get(table, id),
    where(first: unknown, operator?: unknown, value?: unknown) {
      if (arguments.length === 1 && isPlainObject(first)) {
        let q: TableQuery<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>> | FilteredQuery<Doc<M, T>> =
          reader.query(table);
        for (const [k, v] of Object.entries(first)) {
          if (v !== undefined) {
            q = q.where(k as Extract<keyof Doc<M, T>, string>, "=", v as never);
          }
        }
        return q;
      }
      return reader
        .query(table)
        .where(first as Extract<keyof Doc<M, T>, string>, operator as "=", value as never);
    },
    filter: (predicate: (q: FilterBuilder<Doc<M, T>>) => ExpressionOrValue<boolean>) =>
      reader.query(table).filter(predicate),
    order: (direction: "asc" | "desc") => reader.query(table).order(direction),
    withIndex: (name: Extract<keyof IndexesFor<M, T>, string>, range?: any) =>
      reader.query(table).withIndex(name, range),
    withSearchIndex: (name: Extract<keyof SearchIndexesFor<M, T>, string>, searchFilter: any) =>
      reader.query(table).withSearchIndex(name, searchFilter),
    fullTableScan: () => reader.query(table).fullTableScan(),
    first: () => reader.query(table).first(),
    unique: () => reader.query(table).unique(),
    take: (count: number) => reader.query(table).take(count),
    collect: () => reader.query(table).collect(),
    paginate: (opts: PaginationOptions) => reader.query(table).paginate(opts),
    ...(writer
      ? {
          insert: (value: M[T]) => writer.insert(table, value),
          patch: (id: Id<T>, value: Partial<M[T]>) => writer.patch(table, id, value),
          replace: (id: Id<T>, value: M[T]) => writer.replace(table, id, value),
          delete: (id: Id<T>) => writer.delete(table, id),
        }
      : {}),
  };
  return Object.freeze(base);
}

function isProjection(schema: SchemaDefinition | undefined, table: string) {
  const definition = schema?.tables[table];
  return definition?.placement === "server" && !!definition.syncConfig;
}

function attachTableHandles<M extends DataModel>(
  target: Record<string, unknown>,
  schema: SchemaDefinition | undefined,
  reader: any,
  writer?: any,
): void {
  if (!schema?.tables) return;
  for (const tableName of Object.keys(schema.tables)) {
    if (
      RESERVED_DB_KEYS.has(tableName) ||
      tableName in Object.prototype ||
      Object.hasOwn(target, tableName)
    ) {
      continue;
    }
    target[tableName] = createTableHandle(
      tableName as Table<M>,
      reader,
      isProjection(schema, tableName) ? undefined : writer,
    );
  }
}

export function createDatabase<M extends DataModel>(
  host: HostBridge,
  writable: false,
  schema?: SchemaDefinition,
): DatabaseReader<M>;
export function createDatabase<M extends DataModel>(
  host: HostBridge,
  writable: true,
  schema?: SchemaDefinition,
): DatabaseWriter<M>;
export function createDatabase<M extends DataModel>(
  host: HostBridge,
  writable: boolean,
  schema?: SchemaDefinition,
): DatabaseReader<M> | DatabaseWriter<M> {
  const reader = {
    async get<T extends Table<M>>(first: T | Id<T>, second?: Id<T>): Promise<Doc<M, T> | null> {
      const { table, id } = resolveTableAndId(first, second);
      const row = await callHost(host, "db.get", { id });
      if (row === null) return null;
      document(row, table);
      if (row._id !== id) throw new Error("Host db.get returned the wrong id");
      return row as unknown as Doc<M, T>;
    },
    query<T extends Table<M>>(table: T) {
      assertTable(table);
      return plan<Doc<M, T>, IndexesFor<M, T>, SearchIndexesFor<M, T>>({
        host,
        table,
        where: [],
        direction: "asc",
        schema,
      });
    },
  };
  if (!writable) {
    attachTableHandles<M>(reader as Record<string, unknown>, schema, reader);
    return Object.freeze(reader) as unknown as DatabaseReader<M>;
  }
  const fileSchema = host.bundleSchema ?? schema;
  function assertWritable(table: string) {
    if (isProjection(schema, table)) throw new Error(`Published table "${table}" is read-only on the server`);
  }
  const writer = {
    ...reader,
    async insert<T extends Table<M>>(table: T, value: M[T]) {
      assertTable(table);
      assertWritable(table);
      const snapshot = writeValue(value);
      for (const [field, file] of fileFields(fileSchema, table, snapshot)) await checkFile(host, field, file);
      const id = await callHost(host, "db.insert", {
        table,
        value: snapshot,
      });
      assertId(id, table);
      return id as Id<T>;
    },
    async patch(first: unknown, second: unknown, third?: unknown) {
      const hasTable = third !== undefined;
      const { table, id } = hasTable ? resolveTableAndId(first, second) : resolveTableAndId(first);
      assertWritable(table ?? idTable(id));
      const value = hasTable ? third : second;
      const snapshot = writeValue(value);
      for (const [field, file] of fileFields(fileSchema, table ?? idTable(id), snapshot))
        await checkFile(host, field, file);
      const result = await callHost(host, "db.patch", {
        id,
        value: snapshot,
      });
      if (result !== null) throw new Error("Host db.patch must return null");
      return result;
    },
    async replace(first: unknown, second: unknown, third?: unknown) {
      const hasTable = third !== undefined;
      const { table, id } = hasTable ? resolveTableAndId(first, second) : resolveTableAndId(first);
      assertWritable(table ?? idTable(id));
      const value = hasTable ? third : second;
      const snapshot = writeValue(value);
      for (const [field, file] of fileFields(fileSchema, table ?? idTable(id), snapshot))
        await checkFile(host, field, file);
      const result = await callHost(host, "db.replace", {
        id,
        value: snapshot,
      });
      if (result !== null) throw new Error("Host db.replace must return null");
      return result;
    },
    async delete(first: unknown, second?: unknown) {
      const { id } = resolveTableAndId(first, second);
      assertWritable(idTable(id));
      const result = await callHost(host, "db.delete", { id });
      if (result !== null) throw new Error("Host db.delete must return null");
      return result;
    },
  };
  attachTableHandles<M>(writer as Record<string, unknown>, schema, reader, writer);
  return Object.freeze(writer) as unknown as DatabaseWriter<M>;
}
