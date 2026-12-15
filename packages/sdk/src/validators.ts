// Validators retain a serializable description for host metadata and an inferred
// TypeScript type. Validation is deliberately non-transforming: wire and handler
// arguments mean the same thing, unlike general-purpose schema adapters.
import { assertId, assertJson, assertTable, isPlainObject } from "./values";
import type { Id, JsonValue } from "./values";

export type ValidatorDescription =
  | { kind: "string"; format?: "datetime" }
  | { kind: "number" | "boolean" | "null" | "any" }
  | { kind: "file"; accept: readonly string[]; maxSize: number }
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "id" | "ref"; table: string }
  | { kind: "array"; item: ValidatorDescription }
  | { kind: "optional"; inner: ValidatorDescription }
  | { kind: "object"; fields: Record<string, ValidatorDescription> }
  | { kind: "union"; members: ValidatorDescription[] };

declare const tableReference: unique symbol;

/** Generated table handle. Its document type is erased at runtime. */
export interface TableReference<Table extends string, Fields extends object = object> {
  readonly qualifiedName: Table;
  readonly [tableReference]: Fields & { _id: Id<Table>; _creationTime: number };
}
export type TableDocument<T extends TableReference<string>> = T[typeof tableReference];

export interface Validator<T, Optional extends boolean = false> {
  readonly description: ValidatorDescription;
  readonly optional: Optional extends true ? true : false | (() => Validator<T, true>);
  readonly _type?: T;
}

declare const refLocation: unique symbol;
type RefLocation<V> = V extends { readonly [refLocation]: infer Kind } ? Kind : never;
type MarkRef<V, Kind> = [Kind] extends [never] ? V : V & { readonly [refLocation]: Kind };
type NestRef<V, Result> = [RefLocation<V>] extends [never] ? Result : MarkRef<Result, "nested">;
export type TableField<V> = V extends { readonly [refLocation]: "nested" }
  ? "A ref must be a top-level field (optional allowed)"
  : V;

export type Fields = Record<string, Validator<unknown, boolean>>;

export type Infer<V> = V extends Validator<infer T, boolean> ? T : never;

type OptionalKeys<F extends Fields> = {
  [K in keyof F]: F[K] extends { readonly optional: true } ? K : never;
}[keyof F];

export type ObjectValue<F extends Fields> = keyof F extends never
  ? Record<string, never>
  : { [K in Exclude<keyof F, OptionalKeys<F>>]: Infer<F[K]> } & {
      [K in OptionalKeys<F>]?: Infer<F[K]>;
    };

function freezeDescription(description: ValidatorDescription): ValidatorDescription {
  if (description.kind === "array") freezeDescription(description.item);
  if (description.kind === "optional") freezeDescription(description.inner);
  if (description.kind === "object") {
    for (const field of Object.values(description.fields)) freezeDescription(field);
    Object.freeze(description.fields);
  }
  if (description.kind === "union") {
    for (const member of description.members) freezeDescription(member);
    Object.freeze(description.members);
  }
  return Object.freeze(description);
}

function validator<T>(description: ValidatorDescription): Validator<T> {
  return Object.freeze({
    description: freezeDescription(description),
    optional: false,
  });
}

export interface FileOptions {
  accept?: readonly string[];
  maxSize?: number;
}

export const v = {
  file: ({ accept = [], maxSize = 100_000_000 }: FileOptions = {}) => {
    if (!Number.isSafeInteger(maxSize) || maxSize < 0)
      throw new Error("v.file maxSize must be a nonnegative safe integer");
    if (!Array.isArray(accept) || [...accept].some((pattern) => typeof pattern !== "string"))
      throw new Error("v.file accept must be an array of MIME patterns");
    return validator<string>({ kind: "file", accept: Object.freeze([...accept]), maxSize });
  },
  string: () => validator<string>({ kind: "string" }),
  number: () => validator<number>({ kind: "number" }),
  boolean: () => validator<boolean>({ kind: "boolean" }),
  null: () => validator<null>({ kind: "null" }),

  // "any" means any JSON value, never TypeScript any or host-specific objects.
  any: () => validator<JsonValue>({ kind: "any" }),
  literal<const T extends string | number | boolean | null>(value: T): Validator<T> {
    assertJson(value, "literal");
    return validator({ kind: "literal", value });
  },
  id<T extends string>(table: T): Validator<Id<T>> {
    assertTable(table);
    return validator({ kind: "id", table });
  },
  ref<T extends string>(table: TableReference<T>): MarkRef<Validator<Id<T>>, "ref"> {
    return validator({ kind: "ref", table: table.qualifiedName }) as MarkRef<Validator<Id<T>>, "ref">;
  },
  array<V extends Validator<unknown>>(item: V): NestRef<V, Validator<Infer<V>[]>> {
    return validator({ kind: "array", item: item.description }) as NestRef<V, Validator<Infer<V>[]>>;
  },
  object<F extends Fields>(fields: F): NestRef<F[keyof F], Validator<ObjectValue<F>>> {
    return validator({
      kind: "object",
      fields: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.description])),
    }) as NestRef<F[keyof F], Validator<ObjectValue<F>>>;
  },

  optional<V extends Validator<unknown>>(inner: V): MarkRef<Validator<Infer<V>, true>, RefLocation<V>> {
    return Object.freeze({
      description: freezeDescription({
        kind: "optional",
        inner: inner.description,
      }),
      optional: true,
    }) as MarkRef<Validator<Infer<V>, true>, RefLocation<V>>;
  },
  union<V extends readonly [Validator<unknown>, ...Validator<unknown>[]]>(
    ...members: V
  ): NestRef<V[number], Validator<Infer<V[number]>>> {
    return validator({
      kind: "union",
      members: members.map((member) => member.description),
    }) as NestRef<V[number], Validator<Infer<V[number]>>>;
  },
};

export function containsRef(description: ValidatorDescription): boolean {
  return containsKind(description, "ref");
}

export function containsKind(description: ValidatorDescription, kind: "ref" | "file"): boolean {
  if (description.kind === kind) return true;
  switch (description.kind) {
    case "array":
      return containsKind(description.item, kind);
    case "optional":
      return containsKind(description.inner, kind);
    case "object":
      return Object.values(description.fields).some((child) => containsKind(child, kind));
    case "union":
      return description.members.some((child) => containsKind(child, kind));
    default:
      return false;
  }
}

/** Optional means an absent object key; explicit undefined is never a wire value. */
export function validate(description: ValidatorDescription, value: unknown, path = "args"): void {
  const fail = (expected: string): never => {
    throw new Error(`${path}: expected ${expected}`);
  };
  switch (description.kind) {
    case "any":
      assertJson(value, path);
      return;
    case "optional":
      validate(description.inner, value, path);
      return;
    case "array":
      if (!Array.isArray(value)) return fail("array");
      for (let i = 0; i < value.length; i++) validate(description.item, value[i], `${path}[${i}]`);
      return;
    case "object":
      validateObject(description.fields, value, path);
      return;
    case "union":
      for (const member of description.members) {
        try {
          validate(member, value, path);
          return;
        } catch {
          /* Try the next alternative. */
        }
      }
      fail("one of the declared union members");
    default:
      validateScalar(description, value, path);
  }
}

function validateObject(fields: Record<string, ValidatorDescription>, value: unknown, path: string) {
  if (!isPlainObject(value)) throw new Error(`${path}: expected object`);
  for (const [key, field] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) {
      if (field.kind !== "optional") throw new Error(`${path}.${key}: required field is missing`);
    } else validate(field, value[key], `${path}.${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`${path}.${key}: unexpected field`);
  }
}

function validateScalar(description: ValidatorDescription, value: unknown, path: string) {
  const fail = (expected: string): never => {
    throw new Error(`${path}: expected ${expected}`);
  };
  switch (description.kind) {
    case "file":
      if (typeof value !== "string") fail("file id string");
      return;
    case "string":
      if (typeof value !== "string") return fail("string");
      if (description.format === "datetime" && !isIsoDateTime(value)) {
        return fail("ISO-8601 datetime string");
      }
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) fail("finite number");
      return;
    case "boolean":
      if (typeof value !== "boolean") fail("boolean");
      return;
    case "null":
      if (value !== null) fail("null");
      return;
    case "literal":
      if (value !== description.value) fail(JSON.stringify(description.value));
      return;
    case "ref":
      validateRef(description.table, value, path);
      return;
    case "id":
      try {
        assertId(value, description.table);
      } catch {
        fail(`id of table ${description.table}`);
      }
      return;
  }
}

function isIsoDateTime(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function validateRef(qualified: string, value: unknown, path: string): void {
  const dot = qualified.lastIndexOf(".");
  if (dot === -1) {
    try {
      assertId(value, qualified);
      return;
    } catch {
      throw new Error(`${path}: expected id of table ${qualified}`);
    }
  }
  const owner = qualified.slice(0, dot);
  const table = qualified.slice(dot + 1);
  try {
    assertId(value, table);
    if (value.startsWith(`${owner}/`)) return;
  } catch {
    // Report the fully qualified table for invalid and mismatched IDs.
  }
  throw new Error(`${path}: expected id of table ${qualified}`);
}
