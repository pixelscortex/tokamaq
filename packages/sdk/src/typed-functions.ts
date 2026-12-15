// Plugin API v2: placement-explicit server/runner function builders.
// Reuses v1 function internals and lowers to the existing protocol with
// additive `placement` metadata ("server" | "runner").
import {
  action as v1Action,
  createFunctions,
  internalAction as v1InternalAction,
  internalMutation as v1InternalMutation,
  internalQuery as v1InternalQuery,
  mutation as v1Mutation,
  query as v1Query,
  type ActionContext,
  type CallerActionContext,
  type FunctionDefinition,
  type FunctionKind,
  type MachineFailure,
  type MutationContext,
  type QueryContext,
  type WireResult,
} from "./functions";
import type { DataModel } from "./schema";
import {
  filterSchemaByPlacement,
  resolveFieldsForRuntime,
  resolveValidatorForRuntime,
  type ModelForPlacement,
  type Placement,
  type ResolveHandleIds,
  type TypedSchemaDefinition,
  type TypedTableDefinition,
} from "./typed-schema";
import type { Fields, ObjectValue, Validator, ValidatorDescription } from "./validators";
import type { JsonObject } from "./values";
import type { Visibility } from "./visibility";

type ReturnValidator = Validator<unknown> | undefined;

type ResolvedArgs<
  F extends Fields,
  Tables extends Record<string, TypedTableDefinition>,
> = keyof Tables extends never ? ObjectValue<F> : ResolveHandleIds<ObjectValue<F>, Tables>;

type DatabaseFunctionOptions<
  K extends "query" | "mutation",
  M extends DataModel,
  F extends Fields,
  R,
  S,
  Tables extends Record<string, TypedTableDefinition>,
> = {
  args?: F;
  description?: string;
  returns?: S;
  /** Database functions cannot request network, process, or file capabilities. */
  capabilities?: never;
  on?: never;
  handler: (
    ctx: K extends "query" ? QueryContext<M> : MutationContext<M>,
    args: ResolvedArgs<F, Tables>,
  ) => R;
};

type PlacedFunctionDefinition<
  K extends FunctionKind,
  A,
  R,
  V extends Visibility,
  P extends Placement,
  S,
> = FunctionDefinition<K, A, WireResult<R>, V, P> & {
  readonly placement: P;
} & (S extends Validator<unknown> ? { readonly returns: ValidatorDescription } : unknown);

export type PlacedDatabaseBuilder<
  K extends "query" | "mutation",
  M extends DataModel,
  V extends Visibility,
  P extends Placement,
  Tables extends Record<string, TypedTableDefinition> = Record<never, never>,
> = {
  <F extends Fields = Record<never, never>, R = unknown, S extends ReturnValidator = undefined>(
    definition: DatabaseFunctionOptions<K, M, F, R, S, Tables>,
  ): PlacedFunctionDefinition<K, ResolvedArgs<F, Tables>, R, V, P, S>;
  <R = unknown>(
    handler: (ctx: K extends "query" ? QueryContext<M> : MutationContext<M>) => R,
  ): PlacedFunctionDefinition<K, Record<never, never>, R, V, P, undefined>;
};

export type PlacedActionBuilder<
  V extends Visibility,
  P extends Placement,
  Tables extends Record<string, TypedTableDefinition> = Record<never, never>,
> = {
  <F extends Fields = Record<never, never>, R = unknown, S extends ReturnValidator = undefined>(definition: {
    args?: F;
    description?: string;
    returns?: S;
    handler: (
      ctx: P extends "runner" ? CallerActionContext : ActionContext,
      args: ResolvedArgs<F, Tables>,
    ) => R;
  }): PlacedFunctionDefinition<
    "action",
    ResolvedArgs<F, Tables>,
    P extends "runner" ? R | MachineFailure : R,
    V,
    P,
    S
  > & { readonly on: P extends "runner" ? "caller" : "server" };
  // A caller contract supplies its input through its typed method signature.
  // Keep the explicit argument shape when the provider omits an args validator.
  <A, R, S extends ReturnValidator = undefined>(
    definition: P extends "runner"
      ? {
          args?: undefined;
          description?: string;
          returns?: S;
          handler: (ctx: CallerActionContext, args: A) => R;
        }
      : never,
  ): PlacedFunctionDefinition<"action", A, R | MachineFailure, V, P, S> & { readonly on: "caller" };
  <R = unknown>(
    handler: (ctx: P extends "runner" ? CallerActionContext : ActionContext) => R,
  ): PlacedFunctionDefinition<
    "action",
    Record<never, never>,
    P extends "runner" ? R | MachineFailure : R,
    V,
    P,
    undefined
  > & { readonly on: P extends "runner" ? "caller" : "server" };
};

export interface PlacedFunctionNamespace<
  M extends DataModel,
  P extends Placement,
  Tables extends Record<string, TypedTableDefinition> = Record<never, never>,
> {
  readonly query: PlacedDatabaseBuilder<"query", M, typeof Visibility.Public, P, Tables>;
  readonly mutation: PlacedDatabaseBuilder<"mutation", M, typeof Visibility.Public, P, Tables>;
  readonly action: PlacedActionBuilder<typeof Visibility.Public, P, Tables>;
  readonly internalQuery: PlacedDatabaseBuilder<"query", M, typeof Visibility.Internal, P, Tables>;
  readonly internalMutation: PlacedDatabaseBuilder<"mutation", M, typeof Visibility.Internal, P, Tables>;
  readonly internalAction: PlacedActionBuilder<typeof Visibility.Internal, P, Tables>;
}

function assertNoForbiddenCapabilities(definition: object, kind: "query" | "mutation"): void {
  const record = definition as Record<string, unknown>;
  if ("capabilities" in record && record.capabilities !== undefined) {
    throw new Error(
      `Database ${kind} cannot request network, process, or file capabilities; use an action instead`,
    );
  }
  if ("on" in record && record.on !== undefined) {
    throw new Error(
      `Database ${kind} placement is declared via server.${kind}() or runner.${kind}(), not "on"`,
    );
  }
}

function stampPlacement<D extends FunctionDefinition, P extends Placement>(
  definition: D,
  placement: P,
): D & { readonly placement: P } {
  return Object.freeze({ ...definition, placement }) as D & { readonly placement: P };
}

function resolveDefinitionValidators(
  definition: Record<string, unknown>,
  label: string,
): Record<string, unknown> {
  const args = resolveFieldsForRuntime(definition.args as Fields | undefined, `${label} args`);
  const returns = definition.returns
    ? resolveValidatorForRuntime(definition.returns as Validator<unknown, boolean>, `${label} returns`)
    : undefined;
  if (args === definition.args && returns === definition.returns) {
    return definition;
  }
  return {
    ...definition,
    ...(args !== undefined ? { args } : {}),
    ...(returns !== undefined ? { returns } : {}),
  };
}

function wrapDatabaseBuilder<
  K extends "query" | "mutation",
  M extends DataModel,
  V extends Visibility,
  P extends Placement,
  Tables extends Record<string, TypedTableDefinition> = Record<never, never>,
>(
  baseBuilder: (definition: any) => FunctionDefinition,
  kind: K,
  placement: P,
): PlacedDatabaseBuilder<K, M, V, P, Tables> {
  return ((definitionOrHandler: unknown) => {
    if (typeof definitionOrHandler === "function") {
      return stampPlacement(baseBuilder({ handler: definitionOrHandler }), placement);
    }
    if (definitionOrHandler === null || typeof definitionOrHandler !== "object") {
      throw new Error(`${placement}.${kind}() requires a handler function or definition object`);
    }
    assertNoForbiddenCapabilities(definitionOrHandler, kind);
    const resolved = resolveDefinitionValidators(
      definitionOrHandler as Record<string, unknown>,
      `${placement}.${kind}`,
    );
    return stampPlacement(baseBuilder(resolved), placement);
  }) as PlacedDatabaseBuilder<K, M, V, P, Tables>;
}

function wrapActionBuilder<
  V extends Visibility,
  P extends Placement,
  Tables extends Record<string, TypedTableDefinition> = Record<never, never>,
>(baseAction: (definition: any) => FunctionDefinition, placement: P): PlacedActionBuilder<V, P, Tables> {
  const on = placement === "runner" ? "caller" : "server";
  return ((definitionOrHandler: unknown) => {
    if (typeof definitionOrHandler === "function") {
      return stampPlacement(baseAction({ on, handler: definitionOrHandler }), placement);
    }
    if (definitionOrHandler === null || typeof definitionOrHandler !== "object") {
      throw new Error(`${placement}.action() requires a handler function or definition object`);
    }
    const resolved = resolveDefinitionValidators(
      definitionOrHandler as Record<string, unknown>,
      `${placement}.action`,
    );
    return stampPlacement(baseAction({ ...resolved, on }), placement);
  }) as PlacedActionBuilder<V, P, Tables>;
}

type LooseModel = Record<string, JsonObject>;

/** Top-level server function builders (loose model; use createServer(schema) for typed db). */
export const server: PlacedFunctionNamespace<LooseModel, "server"> = Object.freeze({
  query: wrapDatabaseBuilder<"query", LooseModel, typeof Visibility.Public, "server">(
    v1Query,
    "query",
    "server",
  ),
  mutation: wrapDatabaseBuilder<"mutation", LooseModel, typeof Visibility.Public, "server">(
    v1Mutation,
    "mutation",
    "server",
  ),
  action: wrapActionBuilder<typeof Visibility.Public, "server">(v1Action, "server"),
  internalQuery: wrapDatabaseBuilder<"query", LooseModel, typeof Visibility.Internal, "server">(
    v1InternalQuery,
    "query",
    "server",
  ),
  internalMutation: wrapDatabaseBuilder<"mutation", LooseModel, typeof Visibility.Internal, "server">(
    v1InternalMutation,
    "mutation",
    "server",
  ),
  internalAction: wrapActionBuilder<typeof Visibility.Internal, "server">(v1InternalAction, "server"),
});

/** Top-level Runner function builders (loose model; use createRunner(schema) for typed db). */
export const runner: PlacedFunctionNamespace<LooseModel, "runner"> = Object.freeze({
  query: wrapDatabaseBuilder<"query", LooseModel, typeof Visibility.Public, "runner">(
    v1Query,
    "query",
    "runner",
  ),
  mutation: wrapDatabaseBuilder<"mutation", LooseModel, typeof Visibility.Public, "runner">(
    v1Mutation,
    "mutation",
    "runner",
  ),
  action: wrapActionBuilder<typeof Visibility.Public, "runner">(v1Action, "runner"),
  internalQuery: wrapDatabaseBuilder<"query", LooseModel, typeof Visibility.Internal, "runner">(
    v1InternalQuery,
    "query",
    "runner",
  ),
  internalMutation: wrapDatabaseBuilder<"mutation", LooseModel, typeof Visibility.Internal, "runner">(
    v1InternalMutation,
    "mutation",
    "runner",
  ),
  internalAction: wrapActionBuilder<typeof Visibility.Internal, "runner">(v1InternalAction, "runner"),
});

/** Create server function builders with writable .server() tables and read-only .sync() projections. */
export function createServer<S extends TypedSchemaDefinition>(
  schema: S,
): PlacedFunctionNamespace<ModelForPlacement<S, "server">, "server", S["tables"]> {
  const scoped = filterSchemaByPlacement(schema, "server");
  const fns = createFunctions(scoped);
  return Object.freeze({
    query: wrapDatabaseBuilder<
      "query",
      ModelForPlacement<S, "server">,
      typeof Visibility.Public,
      "server",
      S["tables"]
    >(fns.query, "query", "server"),
    mutation: wrapDatabaseBuilder<
      "mutation",
      ModelForPlacement<S, "server">,
      typeof Visibility.Public,
      "server",
      S["tables"]
    >(fns.mutation, "mutation", "server"),
    action: wrapActionBuilder<typeof Visibility.Public, "server", S["tables"]>(fns.action, "server"),
    internalQuery: wrapDatabaseBuilder<
      "query",
      ModelForPlacement<S, "server">,
      typeof Visibility.Internal,
      "server",
      S["tables"]
    >(fns.internalQuery, "query", "server"),
    internalMutation: wrapDatabaseBuilder<
      "mutation",
      ModelForPlacement<S, "server">,
      typeof Visibility.Internal,
      "server",
      S["tables"]
    >(fns.internalMutation, "mutation", "server"),
    internalAction: wrapActionBuilder<typeof Visibility.Internal, "server", S["tables"]>(
      fns.internalAction,
      "server",
    ),
  });
}

/** Create Runner function builders with ctx.db typed to only .runner() tables. */
export function createRunner<S extends TypedSchemaDefinition>(
  schema: S,
): PlacedFunctionNamespace<ModelForPlacement<S, "runner">, "runner", S["tables"]> {
  const scoped = filterSchemaByPlacement(schema, "runner");
  const fns = createFunctions(scoped);
  return Object.freeze({
    query: wrapDatabaseBuilder<
      "query",
      ModelForPlacement<S, "runner">,
      typeof Visibility.Public,
      "runner",
      S["tables"]
    >(fns.query, "query", "runner"),
    mutation: wrapDatabaseBuilder<
      "mutation",
      ModelForPlacement<S, "runner">,
      typeof Visibility.Public,
      "runner",
      S["tables"]
    >(fns.mutation, "mutation", "runner"),
    action: wrapActionBuilder<typeof Visibility.Public, "runner", S["tables"]>(fns.action, "runner"),
    internalQuery: wrapDatabaseBuilder<
      "query",
      ModelForPlacement<S, "runner">,
      typeof Visibility.Internal,
      "runner",
      S["tables"]
    >(fns.internalQuery, "query", "runner"),
    internalMutation: wrapDatabaseBuilder<
      "mutation",
      ModelForPlacement<S, "runner">,
      typeof Visibility.Internal,
      "runner",
      S["tables"]
    >(fns.internalMutation, "mutation", "runner"),
    internalAction: wrapActionBuilder<typeof Visibility.Internal, "runner", S["tables"]>(
      fns.internalAction,
      "runner",
    ),
  });
}

/** Create both server and Runner typed function namespaces from a v2 schema. */
export function createTypedFunctions<S extends TypedSchemaDefinition>(
  schema: S,
): {
  readonly server: PlacedFunctionNamespace<ModelForPlacement<S, "server">, "server", S["tables"]>;
  readonly runner: PlacedFunctionNamespace<ModelForPlacement<S, "runner">, "runner", S["tables"]>;
} {
  return Object.freeze({
    server: createServer(schema),
    runner: createRunner(schema),
  });
}
