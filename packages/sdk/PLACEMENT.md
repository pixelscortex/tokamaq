# Plugin Authoring API v2 — Placement & Schema Interface Contract

This document defines the exact runtime metadata, serialized shapes, and TypeScript
surfaces for Plugin API v2 in `@tokamaq/sdk`. It is the shared contract for the
SDK, host/runtime, compiler/generator, and client hooks (Solid).

All v2 metadata fields are **additive** on top of the existing v1 protocol. Existing
v1 definitions (`defineSchema`, `defineTable`, `v`, `query`, `mutation`, `action`,
`createFunctions`) remain supported without breaking changes.

---

## 1. Placement Values

```ts
export type Placement = "server" | "runner";
```

- `"server"`: owned by the workspace server database / server execution lane.
- `"runner"`: owned by a selected Runner machine's local database / Runner execution lane.

---

## 2. Schema & Table Metadata (`schemaMetadata(schema)`)

### Authoring surface

```ts
import { schema, table, t } from "@tokamaq/sdk";

export const threads = table({
  title: t.string(),
  archived: t.boolean(),
}).server();

export const messages = table({
  threadId: t.ref(threads),
  body: t.string(),
  createdAt: t.datetime(),
})
  .index((f) => [f.threadId, f.createdAt])
  .server();

export const checkouts = table({
  threadId: t.id(threads),
  root: t.string(),
  label: t.string().optional(),
}).runner();

export const replies = table({
  threadId: t.id(threads),
  runId: t.string(),
  text: t.string(),
})
  .runner()
  .sync();

export default schema({ threads, messages, checkouts, replies });
```

### Serialized `schemaMetadata(schema)` shape

```json
{
  "version": 2,
  "tables": {
    "threads": {
      "placement": "server",
      "description": {
        "kind": "object",
        "fields": {
          "title": { "kind": "string" },
          "archived": { "kind": "boolean" }
        }
      },
      "indexes": []
    },
    "messages": {
      "placement": "server",
      "description": {
        "kind": "object",
        "fields": {
          "threadId": { "kind": "ref", "table": "threads" },
          "body": { "kind": "string" },
          "createdAt": { "kind": "string", "format": "datetime" }
        }
      },
      "indexes": [
        {
          "name": "by_threadId_createdAt",
          "fields": ["threadId", "createdAt"],
          "unique": false
        }
      ]
    },
    "checkouts": {
      "placement": "runner",
      "description": {
        "kind": "object",
        "fields": {
          "threadId": { "kind": "id", "table": "threads" },
          "root": { "kind": "string" },
          "label": { "kind": "optional", "inner": { "kind": "string" } }
        }
      },
      "indexes": []
    },
    "replies": {
      "placement": "runner",
      "sync": {
        "mode": "one-way",
        "writer": "single-runner",
        "destination": "server",
        "visibleFields": ["threadId", "runId", "text"],
        "allowAppend": true,
        "allowUpdate": true,
        "allowDelete": false
      },
      "description": {
        "kind": "object",
        "fields": {
          "threadId": { "kind": "id", "table": "threads" },
          "runId": { "kind": "string" },
          "text": { "kind": "string" }
        }
      },
      "indexes": []
    }
  }
}
```

### Field details

- `version`: omitted for v1 `defineSchema(...)` (for full backwards compatibility); `2` when created via v2 `schema(...)`.
- `tables[name].placement`: `"server" | "runner"` (present on v2 tables; omitted on v1 tables, which default to `"server"`).
- `tables[name].sync`: present **only** on `.runner().sync(...)` tables. Plain `.runner()` tables never opt in automatically.
  - `mode`: `"one-way"` (no bidirectional mirroring or LWW).
  - `writer`: `"single-runner"` (one authorized Runner per attempt; workspace verifies thread access and writer identity).
  - `destination`: `"server"` (shared copy is read-only to other devices).
  - `visibleFields`: `readonly string[]` (subset of declared fields; defaults to all declared fields).
  - `allowAppend`: `boolean` (default `true`).
  - `allowUpdate`: `boolean` (default `true`).
  - `allowDelete`: `boolean` (default `false`).
- `t.datetime()`: lowers to `{ kind: "string", format: "datetime" }` so v1 hosts that only inspect `kind: "string"` remain compatible, while v2 validators enforce ISO-8601 datetime strings.
- `t.id(handle)`: lowers to `{ kind: "id", table: "<registeredKey>" }`. Allowed across stores. Checks target table type only, not existence.
- `t.ref(handle)`: lowers to `{ kind: "ref", table: "<registeredKey>" }`. Strictly same-store (`server` -> `server`, `runner` -> `runner`). Rejected at compile-time and runtime if placements differ or target handle is not registered in the same `schema(...)`.
- Unnamed `.index((f) => [f.a, f.b])`: auto-named `by_a_b` (or `uniq_a_b` for `.unique(...)`). Explicit name overload `.index("custom_name", (f) => [f.a, f.b])` is also supported.
- No defaults: `t` has no `.default()` or `.now()`. Omitted optional fields stay absent (`undefined` is never a wire value; `optional` does not allow `null`).

---

## 3. Function Metadata (`functionMetadata(registry)`)

### Authoring surface

- Top-level (loose model): `server.query`, `server.mutation`, `server.action`, `server.internalQuery`, `server.internalMutation`, `server.internalAction`, and `runner.query`, `runner.mutation`, `runner.action`, `runner.internalQuery`, `runner.internalMutation`, `runner.internalAction`.
- Schema-typed: `createServer(schema)` and `createRunner(schema)` (or `createTypedFunctions(schema)` returning `{ server, runner }`) bind `ctx.db` to only the tables whose `placement` matches `"server"` or `"runner"`.
- Shorthand handler form is supported for no-arg queries/mutations/actions: `server.query(async (ctx) => ...)`.

### Serialized `functionMetadata(registry)` entry

```ts
{
  name: string;
  kind: "query" | "mutation" | "action";
  args: ValidatorDescription;
  returns?: ValidatorDescription;
  description?: string;
  visibility: "public" | "internal" | "pluginOnly";
  on?: ActionTarget;        // "server" for server.action, "caller" for runner.action
  placement?: Placement;    // "server" | "runner" (present on all v2 functions)
}
```

### Lowering to existing v1 protocol

| v2 Builder                                    | `kind`       | `placement` | `on`        |
| --------------------------------------------- | ------------ | ----------- | ----------- |
| `server.query` / `server.internalQuery`       | `"query"`    | `"server"`  | _(omitted)_ |
| `server.mutation` / `server.internalMutation` | `"mutation"` | `"server"`  | _(omitted)_ |
| `server.action` / `server.internalAction`     | `"action"`   | `"server"`  | `"server"`  |
| `runner.query` / `runner.internalQuery`       | `"query"`    | `"runner"`  | _(omitted)_ |
| `runner.mutation` / `runner.internalMutation` | `"mutation"` | `"runner"`  | _(omitted)_ |
| `runner.action` / `runner.internalAction`     | `"action"`   | `"runner"`  | `"caller"`  |

### Capability restrictions

- `query` and `mutation` definitions (both `server` and `runner`) reject `capabilities` requesting `"network"`, `"process"`, or `"file"` at both compile time and runtime.
- Their handler contexts never expose `proc`, `fs`, or `env`.

---

## 4. Generated Reference Placement Types (`src/api.ts`)

`FunctionReference` gains an additive 6th type parameter `P extends Placement = Placement` and an optional runtime symbol `functionPlacement`:

```ts
export const functionPlacement: unique symbol = Symbol("tokamaq.function.placement");

export interface FunctionReference<
  K extends FunctionKind,
  A,
  R,
  V extends Visibility = Visibility,
  Owner extends string = string,
  P extends Placement = Placement,
> {
  readonly [callableReference]: true;
  readonly [functionName]: string;
  readonly [functionKind]?: K;
  readonly [functionPlacement]?: P;
  readonly [referenceTypes]: {
    kind: K;
    args: A;
    result: R;
    visibility: V;
    owner: Owner;
    placement: P;
  };
}
```

Helper types for client hooks (Fable) and generators:

- `PlacementOf<Ref>`: extracts `"server" | "runner"` from a `FunctionReference`.
- `RunnerTargetOptions`: `{ readonly on?: MachineId | "caller" }`.
- `CallOptionsFor<Ref>`: `PlacementOf<Ref> extends "runner" ? RunnerTargetOptions : never`.
- `createApi(namespace, names, kinds, points, placements?)`: accepts an optional 5th argument `placements?: Readonly<Record<string, Placement>>` and attaches `[functionPlacement]` to each reference.

---

## 5. Publication Receiver & Reconciled Reads (`publication:receive`, `published`)

- **Mandatory receiver**: any plugin declaring one or more `.runner().sync()` tables **must** export `receive` as a `server.internalMutation` from `src/server/publication.ts` (wire name `<plugin>/publication:receive`, visibility `"internal"`, kind `"mutation"`). The server refuses to load a plugin with published tables if `publication:receive` is missing or public.
- **Receiver payload**: `{ table: string, record: Doc, previous: Doc | null, version: number }`. The server stages the projection and receipt in the same transaction, then invokes `publication:receive` with the authenticated writer's `ctx.auth`. Returning `fail(...)` rejects the publication and rolls back the staged projection.
- **Reconciled window reads**: `published(local, shared)` binds a public `"runner"` query and a public `"server"` query from the same plugin, returning `LocalPublishedValue<T> | null` and `PublishedValue<T> | null` respectively. The local value adds `writer` (the synced row ID) to `{ key, version, producer?, value }`. The transport/cache reconciles local and shared versions automatically; plugins must not implement manual retry or merge loops.
