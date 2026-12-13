import type { FilterExpr } from "./host";
import { jsonSnapshot } from "./values";

const exprState = Symbol("tokamaq.filterExpr");

export interface Expression<T> {
  readonly _type?: T;
  readonly [exprState]: FilterExpr;
}

export type ExpressionOrValue<T> = Expression<T> | T;

export interface FilterBuilder<D extends object> {
  field<K extends Extract<keyof D, string>>(fieldName: K): Expression<D[K]>;
  eq<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  neq<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  lt<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  lte<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  gt<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  gte<T>(l: ExpressionOrValue<T>, r: ExpressionOrValue<T>): Expression<boolean>;
  and(...exprs: ExpressionOrValue<boolean>[]): Expression<boolean>;
  or(...exprs: ExpressionOrValue<boolean>[]): Expression<boolean>;
  not(expr: ExpressionOrValue<boolean>): Expression<boolean>;
}

function wrap<T>(ast: FilterExpr): Expression<T> {
  return Object.freeze({ [exprState]: Object.freeze(ast) }) as Expression<T>;
}

function toAst(input: unknown): FilterExpr {
  if (input !== null && typeof input === "object" && exprState in input) {
    return (input as Expression<unknown>)[exprState];
  }
  return { kind: "literal", value: jsonSnapshot(input, "filter literal") };
}

function binary(kind: "eq" | "neq" | "lt" | "lte" | "gt" | "gte") {
  return (l: unknown, r: unknown): Expression<boolean> =>
    wrap<boolean>({ kind, left: toAst(l), right: toAst(r) });
}

export function buildFilter<D extends object>(
  predicate: (q: FilterBuilder<D>) => ExpressionOrValue<boolean>,
): FilterExpr {
  if (typeof predicate !== "function") throw new Error("filter requires a callback");
  const builder: FilterBuilder<D> = Object.freeze({
    field<K extends Extract<keyof D, string>>(fieldName: K): Expression<D[K]> {
      if (typeof fieldName !== "string" || fieldName.length === 0)
        throw new Error("Filter field must be a nonempty top-level name");
      return wrap<D[K]>({ kind: "field", field: fieldName });
    },
    eq: binary("eq"),
    neq: binary("neq"),
    lt: binary("lt"),
    lte: binary("lte"),
    gt: binary("gt"),
    gte: binary("gte"),
    and: (...exprs: unknown[]) => wrap<boolean>({ kind: "and", exprs: exprs.map(toAst) }),
    or: (...exprs: unknown[]) => wrap<boolean>({ kind: "or", exprs: exprs.map(toAst) }),
    not: (expr: unknown) => wrap<boolean>({ kind: "not", expr: toAst(expr) }),
  });
  const result = predicate(builder);
  return toAst(result);
}

export function combineFilters(existing: FilterExpr | undefined, next: FilterExpr): FilterExpr {
  if (!existing) return next;
  if (existing.kind === "and") return { kind: "and", exprs: [...existing.exprs, next] };
  return { kind: "and", exprs: [existing, next] };
}
