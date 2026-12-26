# Tokamaq: compose the query before fetching the data

2026-12-12 · API design exploration. Two small executable experiments below; the proposed SDK is not implemented. Companion: [multiplayer primitives](multiplayer-primitives-evidence.md).

**Give plugins ownership of their data and let them publish a typed, scoped selection of it.** A selection another plugin can join is called a _relation_ here. It describes a set of rows, not a loaded array, a network endpoint or permission to access a table. A plugin that imports a relation may narrow it, join it, compute over it and subscribe to the result. It cannot change the producer's access policy. A command asks the owner to change something.

This is the missing middle between “import someone else's private tables” and “make an RPC per row.” The choice of physical database is separate. The guarantee about what is current **is** part of the interface.

## What authors would write

Borrow [Laravel's typed columns and scopes](https://laravel.com/rust/docs/models) and [Inertia's page props](https://laravel.com/rust/docs/inertia). Let an ordinary plugin start in two files. No schema for UI-only extensions, no process per plugin, no need to specify a sync vendor.

```ts
// catalog/server.ts — models and scoped reads live on the server
// Item is an existing model with a visibility policy and a rename method.
export const recent = relation(({ Item }) => Item.visible().orderBy("updatedAt", "desc").limit(50));

export const rename = command({ id: Item.id, title: text(), revision: int() }, async ({ Item }, input) => {
  const item = await Item.require(input.id, "edit");
  return item.rename(input.title, { ifRevision: input.revision });
});
```

```tsx
// catalog/window.tsx — the compiler supplies typed references
export default page("/catalog", { items: api.recent() }, ({ items }) => (
  <List rows={items()} onRename={(row, title) => api.rename({ id: row.id, revision: row.revision, title })} />
));
```

The page binds a live result. A job or agent can request a point-in-time answer from the same reference. A command returns a committed receipt or a typed rejection. A stale revision must be checked **in the write**, not only when the page loaded. Host identity is implicit; an agent cannot supply its own member or workspace.

### The compositional part

In addition to a convenient top-50 list, Catalog can export an **unpaginated, scoped** relation with only `id` and `title`. References exports a similar relation containing just permitted references. Another plugin can ask a question neither author anticipated:

```ts
import { visibleItems } from "plugin:catalog/relations";
import { visibleRefs } from "plugin:references/relations";

export const ranked = relation(({ db }) => {
  const i = db.use(visibleItems);
  const r = db.use(visibleRefs);
  return db
    .select({ id: i.id, title: i.title, uses: count(r.item) })
    .from(i)
    .innerJoin(r, eq(i.id, r.item))
    .groupBy(i.id, i.title)
    .orderBy(desc(count(r.item)), i.id)
    .limit(10);
});
```

No `await` on either import. The host resolves both references using the **same viewer** before execution. The SQL planner can work on the whole expression. The tie-breaker makes the top ten stable. If the references are private, filtering only the final list of items would leak counts. Apply each owner's policy **before** aggregation.

The Window can use `useLive(api.ranked())`; an agent can use `await api.ranked().get()`. The database can push changes or the host can rerun and replace the result. The contract is “current authorized result,” not “receive every event.” A complete audit log needs a separate ordered cursor.

This would extend the existing generated `plugin:<id>/server` and `plugin:<id>/tables` handles. The builder already checks dependencies and keeps server implementations out of Window code. In the cloud checkout see `packages/build/README.md:155`. Table references today do not give another plugin general query access. A relation export would be a **new, explicitly granted interface**, with its own version and output schema.

## What I actually ran

**[Experiment A: one SQL statement](live-relations.mts).** Two producer functions return [Drizzle subqueries](https://orm.drizzle.team/docs/select#select-from-subquery); the consumer produces one parameterized statement. No query runs while composing it. The statement joins scoped references to scoped items, counts, orders and limits. [PGlite live](https://pglite.dev/docs/live-queries) subscribed to it locally. Other-member and other-workspace rows were present throughout.

| Change                                     | Observed live winner |
| ------------------------------------------ | -------------------- |
| Initial rows were out of scope             | Empty                |
| First permitted reference                  | One, 1               |
| Add two references to Two in one statement | Two, 2               |
| Delete only the viewer's access to Two     | One, 1               |
| Rename One                                 | Renamed, 1           |
| Remove last permitted reference            | Empty                |

I also ran a recursive SQL traversal with a cycle, applying the visible relation on **each hop**. Reachable IDs went from `[1,2]` to `[1,2,4]` after an edge insert, then to `[1]` after revoking access to 2. Node 4 remained individually readable but there was no longer a visible path to it. This is a more useful correctness check than watching inserts on the table displayed in the UI.

**[Experiment B: two databases](split-relations.mts).** Two independent in-memory PGlite instances each publish a tiny result. TanStack DB core joins the feeds in JavaScript. After the item changes but before its derived report catches up, the join by ID is still valid SQL-style data and **wrong for the user**:

```text
item 1   report 1   show old
item 2   report 1   show pending
item 2   report 2   show new
```

The application compared the source revision with the report's input revision. TanStack did not infer this rule. Rendering the old report labeled “from version 1” is also defensible. An agent acting on the report should carry the expected revision into the authoritative command.

**Limits of the evidence:** TypeScript checked the examples, including two negative assertions for a non-exported field and an invalid integer comparison. Neon's Drizzle adapter prepared the ranked statement locally. No Neon connection, hosted replication, distributed transaction, browser or adversarial plugin ran. The fixtures are trusted functions, not isolated installations. Raw SQL row annotations are assertions. PGlite reruns a query on underlying table changes; this does not demonstrate incremental database performance. The second fixture uses snapshot replacement and no network. It demonstrates independent freshness, not throughput.

To reproduce, copy the two `.mts` files into an empty directory. I used Node 26.15.0:

```sh
npm install --ignore-scripts --no-save @electric-sql/pglite@0.6.3 drizzle-orm@0.45.4 @neon/realtime@0.2.2 @neon/realtime-drizzle@0.2.0 @tanstack/db@1.0.0-rc.1.8 typescript@5.9.3 @types/node@24.19.5
node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --target es2022 --module nodenext live-relations.mts split-relations.mts
node live-relations.mts
node split-relations.mts
```

## What belongs in the same database?

Start with one Postgres database for plugins that collaborate often, separate [namespaces and privileges](https://www.postgresql.org/docs/18/ddl-schemas.html) for ownership, and an explicit workspace key and access rules. This does not require provisioning a database or schema for every installation. A namespace alone is not tenant isolation. Group by **what has to commit together**, not by which UI a user installed.

| Placement                                  | Read across plugins                                                                                                                                                                                     | Write across plugins                                                            | Cost worth accepting when…                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Shared transaction owner                   | One SQL expression over scoped relations. No application RPC per joined row.                                                                                                                            | Owner commands may compose in one transaction. A veto can roll everything back. | Joins, hooks and invariants frequently cross plugins.                                                                      |
| Independent stores, small authorized feeds | Each source publishes changes; [TanStack DB](https://tanstack.com/db/latest/docs/guides/live-queries) joins the working set on the device. Further filtering costs no network while inputs are present. | Each owner commits independently. Revisions can disagree.                       | Private engines, bounded data, responsive local editing, or a lagging derived view are desirable.                          |
| Independent stores, shared read model      | Copy **only** published fields and policy dependencies into a queryable index. Read many times without contacting every source.                                                                         | Commands go back to owners. Index updates are asynchronous.                     | Large cross-source searches and dashboards justify a second copy, backfill, deletion, ordering and access-revocation work. |

The third option is useful but I wouldn't build it on day one. A stale access projection can disclose data. Recheck sensitive permissions with the authority, fail closed when access freshness is unknown, and clear affected caches. A delayed “remove permission” event is not a security design. [Postgres foreign tables](https://www.postgresql.org/docs/18/postgres-fdw.html) can help some reads but do not grant an atomic commit across arbitrary databases.

I'd expose two explicit consistency choices: ordinary `relation` must compile to a single authorized snapshot, while a joined `collection` means latest known values from independent feeds. If two relations are relocated to different stores, reject the now-impossible join at install time and explain the options. Silently turning a cheap join into network fan-out or changing the consistency guarantee would make the SDK hard to trust.

### Keeping the escape hatches honest

| Author needs                                                              | Execution and freshness                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary list or join                                                     | Infer SQL, keys, parameters and output from a typed builder. A subscription returns a snapshot, then changes or replacements. On a gap, resnapshot.                                                                                                                                                                                         |
| Recursive graph, windows, lateral joins, JSON, full-text or vector search | Allow a named SQL file for trusted extensions. Check parameters and results against the installed schema in CI with [SafeQL](https://safeql.dev/) or [PgTyped](https://github.com/adelsz/pgtyped). A specific plan can be subscribable, explicitly invalidated, or snapshot-only. Native SQL support does not by itself imply live support. |
| Existing imperative TypeScript query or WASM transformation               | Track reads or declare dependencies, then rerun the pure function on change. For costly work store derived rows tagged with the input revision. A new matching row must invalidate even an initially empty result.                                                                                                                          |
| HTTP or model output                                                      | A job imports it into a versioned resource via webhook, polling or explicit refresh. Join the local result. Surface last success, stale/error state and source revision. Subscription retries must never send email or buy inference.                                                                                                       |
| “Last 24 hours”                                                           | Define a clock input with an explicit refresh rate. Database writes alone cannot tell you when a row ages out.                                                                                                                                                                                                                              |

The existing server tracks table, point and filtered reads and falls back to broader invalidation. Retain the semantics even if storage changes. Arbitrary SQL needs a new dependency strategy; do not infer tables from a regex. On plain managed Postgres a simple conservative fallback is to bump a workspace or relation revision in the same transaction as covered writes and re-read after invalidation. It only works if **all** relevant writes advance it. Subscribe before taking the snapshot or verify the revision after subscribing. Coalesce invalidations and recover missed signals on reconnect; budget query time and result size.

## Which technology handles which part?

- **[Neon Realtime](https://neon.com/docs/realtime/overview):** closest managed fit for live SQL results. [The engine](https://neon.com/docs/realtime/how-it-works) consumes logical replication and emits an initial result and transaction batches. [Drizzle support](https://neon.com/docs/realtime/sdks/typescript/drizzle) and a [TanStack binding](https://neon.com/docs/realtime/guides/reactivity) exist. At research time it is beta, Postgres 18 only in supported regions, with no performance guarantees. [Query constraints](https://neon.com/docs/realtime/guides/queries): read-only deterministic queries, stable replica identity and **no RLS-enabled source tables**. An app using sealed queries must generate the permitted query server-side, join current membership into it and handle renewal/revocation. Never seal arbitrary plugin SQL. If RLS is required, use the normal server path with RLS and invalidation. Don't disable RLS to adopt a beta.
- **[Electric](https://electric.ax/docs/sync/guides/shapes)** syncs selected columns and rows of one root table per shape, with related-data filters via subqueries. It is a useful input to local queries. Distinct from having the database maintain a complex joined result. Send only rows the viewer may actually possess. [Shape recovery](https://electric.ax/docs/sync/api/http).
- **[TanStack DB](https://tanstack.com/db/latest/docs/guides/live-queries)** computes typed live queries over collections. Use the core when the client needs many local views, not reflexively for every server query. The [Solid adapter](https://tanstack.com/db/latest/docs/framework/solid/overview) at [1.0.0-rc.1.8](https://registry.npmjs.org/@tanstack%2fsolid-db/1.0.0-rc.1.8) declares `solid-js ^1.9.0`; Tokamaq pins 2.0.0. The experiment used framework-independent core. Check compatibility or bind a small lifecycle-aware signal before relying on the adapter.
- **[Postgres](https://www.postgresql.org/docs/18/datatype-json.html)** covers relational data, JSONB, [text search](https://www.postgresql.org/docs/18/textsearch.html), and [recursive traversal](https://www.postgresql.org/docs/19/queries-with.html). [pgvector, PostGIS and ltree](https://neon.com/docs/extensions/pg-extensions) add capabilities. [Apache AGE](https://age.apache.org/) adds Cypher on supported installations; don't assume availability on hosted Postgres. [pg_graphql](https://supabase.github.io/pg_graphql/) reflects a schema as a GraphQL API. GraphQL, graph traversal and maintaining a live result are separate choices.
- **[SurrealDB](https://surrealdb.com/docs/what-is-surrealdb)** is appealing if graph edges, traversals and documents are the everyday authoring model. Its [LIVE SELECT](https://surrealdb.com/docs/reference/query-language/statements/live-select) notifies about changes on a watched table. A node subscription doesn't wake for an edge-only write. Filter exits can require `$before`; Community subscriptions are node-local. Complex live traversals require extra invalidation or maintained projections. [surreal-codegen](https://github.com/siteforge-io/surreal-codegen#features-supported) is a schema-aware option with a documented subset. Tokamaq's present low-level storage integration is not a SurrealQL server; choosing SurrealDB Cloud would also involve new query execution code.
- **[PGlite](https://pglite.dev/docs/about)** made an excellent local, disposable Postgres-in-WASM test harness here. It does not by itself replicate the hosted workspace. Prove extension coverage, persistence and packaging before adopting it as a desktop store.

## What makes the interface useful to AI?

There are two consumers. **An agent writing a plugin** should get precise types, examples and fast errors without reverse-engineering the host. **An agent acting inside a workspace** should discover authorized operations and get exact receipts without needing to understand how plugins store their data.

Generate one catalog per installed build, filtered for the caller. A proposed interaction:

```text
search("references")  → catalog.visibleItems, references.visibleRefs, usage.ranked
describe(usage.ranked) → inputs, output columns, stable key, sample, freshness
explain(usage.ranked)  → one server query; depends on items, access, refs
describe(catalog.rename) → command; edits item; requires revision; conflict example
```

Give an author the relevant TypeScript module and a runnable example, not hundreds of definitions in every prompt. Provide a preview database with synthetic rows and test as two different viewers. Generate schemas for explicitly offered [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) from the same contracts; support [on-demand discovery](https://www.anthropic.com/research/code-execution-with-mcp). Let a runtime agent ask for a bounded result or a named command. Keep database credentials, unrestricted SQL, arbitrary hooks and unapproved commands out of that surface.

| Stage                   | What it can check                                                                                                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript              | Fields, arguments, result shapes, illegal references to non-exported columns. Provide typed IDs to avoid mixing unrelated IDs that happen to be strings.                                                                                                        |
| Plugin build            | Derive validators and operation metadata. Reject illegal imports. Check SQL files against a schema. Reject unsupported effects in restricted query definitions. Limit the compiler to an inspectable subset; arbitrary JS is not statically analyzable in full. |
| Installation or upgrade | Resolve actual plugin versions, execution capabilities and store placement. Reject missing contracts or a promised atomic join that now crosses stores. Validate migrations before promotion.                                                                   |
| Execution               | Verify current access, validate inputs and outputs, enforce budgets and revision checks, and handle retries. A TypeScript type is not a security control.                                                                                                       |

Candidate diagnostic: `usage.ranked promises one snapshot, but catalog and references use different stores. Use a collection join for independent revisions, or place both relations in the same store.` An agent can repair this without guessing. For untrusted plugins pass opaque relation handles and validate an allowlisted plan in the host. Drizzle's native SQL escape hatches make it a useful **trusted implementation**, not an isolation mechanism.

## Multiplayer and WASM without rebuilding the host

Give a plugin automatic distribution **after it declares the kind of state**. A local camera or selection can remain personal. Permissions, money and publication use transactional commands. Concurrent text or structured edits go in a shared document per authorization scope. Fast cursor/drag previews use presence; commit final state once. Audio, video and large binary assets move through dedicated transports. For shared simulations with strict invariants, an authoritative process can sequence input and publish snapshots. A CRDT is not a physics engine or an access policy. [Library choices and limitations](multiplayer-primitives-evidence.md).

Let a library/plugin provide each optional capability. A trusted UI can use a Web Worker for intensive WASM once binary delivery and desktop CSP allow it. For privileged background compute, use a separately authorized executor. Keep the existing restricted JS environment for transactional logic until a specific workload requires more. The [earlier measurements](crdt-runtime.md) showed why arbitrary WASM-backed npm libraries don't automatically work in QuickJS. The [WASM options note](plugin-wasm.md) covers native guests, limits and packaging. Those are historical experiments, not proof the current hosted build runs them.

**Bootstrap choice:** implement the smallest public idea first: a private model, a reusable scoped relation and a version-checked command. Use existing TypeScript, a mature query builder and the SDK's generated references. Keep atomic work together. Add a client collection where local interactions pay for it, an independent database where isolation or a specialized engine earns it, and an asynchronous shared index only when measured workloads need one. The durable product is the typed agreement between plugins, regardless of which provider executes a query.
