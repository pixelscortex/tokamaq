# Tokamaq: live server functions on a managed database

2026-12-12 · Design research, not an implemented SDK. Companion to [the earlier composition experiments](live-relations.md). A local graph probe is reproduced below.

**Start with one database per workspace, one live result per screen, and one command path for humans and agents.** Use full SurrealDB if native graph navigation is a core feature. Turso is a credible alternative if the product needs independently movable, forkable SQL databases more. There is no reason to introduce both to get reactive screens.

## Change the boundary, not the whole runtime

The [current storage façade](../../packages/server/src/data/README.md) calls SurrealDB's internal storage, catalog and B-tree APIs. It bypasses the SurrealQL planner. That is why adopting ordinary SurrealDB via its SDK would change what queries Tokamaq can run. The server already tracks [what a read depends on](../../packages/server/src/data/changes.rs) and [subscriptions](../../packages/server/src/service/subscriptions.rs), including the important idea that a missing row or an empty filter is still a dependency. Keep those semantics. Replace the storage implementation and adapt dependency collection to the higher-level queries.

Think about two different lookups:

- **Database:** “Which records answer this question?” A query planner, indexes and graph traversal do that work.
- **Tokamaq:** “Which open screens might this commit have changed?” A reverse map of dependencies to active subscriptions does that work. A query plan or a list of returned IDs cannot fully answer it.

## What Convex owns

[Convex's architecture overview](https://docs.convex.dev/understanding/overview#database) lists PlanetScale/MySQL as hosted persistence. [Self-hosted Convex](https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/postgres_or_mysql.md) defaults to SQLite and supports PostgreSQL and MySQL. The [Postgres adapter](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/postgres/src/sql.rs#L59-L123) stores versioned documents and index entries. It does not delegate a developer's application query to an ordinary Postgres schema.

1. **One function, one snapshot.** Convex runs the server function against a logical timestamp. All its reads see the same version. [How Convex Works](https://stack.convex.dev/how-convex-works) explains its transaction log, indexes, query cache and subscriptions.
2. **Remember the question.** A scan of “my open items” records the interval examined even if it returned zero rows. With a limit, the [reader](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/database/src/query/index_range.rs#L215-L262) can stop tracking at the consumed boundary. A new match inside the range matters. A write far beyond it may not.
3. **Use that information twice.** For a mutation, [optimistic concurrency control](https://docs.convex.dev/database/advanced/occ) checks whether intervening writes made its reads stale and retries conflicts, providing serializability. For subscriptions, an [interval index](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/database/src/subscription.rs#L661-L682) identifies reads that might need to rerun. [Registration also checks intervening writes](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/database/src/subscription.rs#L416-L447). Network effects live in [actions](https://docs.convex.dev/functions/actions), outside replayable database functions.
4. **Advance a whole client together.** The [sync worker](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/sync/src/worker.rs#L982-L1035) chooses a target timestamp across subscriptions, revalidates or reruns them and [omits unchanged values](https://github.com/get-convex/convex-backend/blob/35ad56743480201746c3eeaab22e71d67dcf8784/crates/sync/src/state/mod.rs#L416-L447). The [JS client](https://github.com/get-convex/convex-js/blob/a463735cd3a2253db9c19d49561bf78cfdaee19f/src/browser/sync/request_manager.ts#L137-L215) waits for the matching state to catch up before resolving a successful mutation. A list and its badge agree even when they are different queries. That is a stronger [public guarantee](https://docs.convex.dev/realtime#consistent-data-across-your-app) than eventual refresh of each query.

## Proposed plugin API

```ts
// server.ts — Task belongs to this plugin; assignee is a typed record link.
// The host supplies identity, workspace, permission checks and a read-only session.
export const inbox = query(async ({ db, me }) => {
  const open = db.tasks.where({ assignee: me.id, done: false });
  return {
    items: await open.orderBy("updatedAt", "desc").take(50),
    total: await open.count(),
  };
});

export const complete = command({ id: Task.id }, ({ db }, { id }) => db.tasks.update(id, { done: true }));

// window.tsx
const inbox = useLive(api.inbox());

// A scheduled agent can take one snapshot and invoke the same authorized command.
const current = await ctx.run(api.inbox());
```

A normal reference is sufficient for a single assignee. Use an edge when the relationship is many-to-many, has its own attributes or must be traversed. Expose domain names like `person.assignedTasks` and `task.assignee.name` from the schema. No public `relation()` wrapper or handwritten join for ordinary use. A different plugin can export a read-only selection such as a member's display name. Resolve that selection in the same transaction, batching keys or projecting it into the query where possible. If it is only an opaque RPC, it cannot be pushed down into a database filter. Applying permission filters _after_ a limit, ranking or count gives wrong answers and can leak data.

[Surqlize](https://surrealdb.com/docs/libraries/surqlize-typescript) is worth studying before writing a new builder: [typed edges](https://surrealdb.com/docs/libraries/surqlize-typescript/edges-and-graph), [result inference](https://surrealdb.com/docs/libraries/surqlize-typescript/type-inference), bound values and result parsing already exist. It expects the JS SDK and does not generally install your tables. [SurrealKit](https://surrealdb.com/docs/operate/schema-migration/typegen) can generate schema types instead if SurrealQL is the source of truth. Neither alone implements Tokamaq's Rust host permissions or dependency tracking. Generate checked plugin contracts, not a new database optimizer. Reserve opaque SurrealQL for approved, parameterized server reads with runtime result validation and an enforced access boundary; never hand an untrusted plugin unrestricted database credentials.

## Local probe: where graph indexing kicks in

SurrealDB 4.0.2, in memory. Run this in a fresh database with `surreal sql --endpoint memory --namespace lab --database workspace --pretty`. Each transaction fits on one line for the REPL.

```surql
CREATE person:ada SET name='Ada';
CREATE task:one SET title='one';
DEFINE INDEX by_name ON person FIELDS name;
EXPLAIN SELECT id FROM person WHERE name='Ada';
DEFINE TABLE assigned TYPE RELATION IN person OUT task;
CREATE sync:workspace SET rev=0;
DEFINE EVENT bump ON TABLE assigned WHEN true THEN (UPDATE sync:workspace SET rev += 1);
BEGIN; SELECT VALUE rev FROM ONLY sync:workspace; SELECT ->assigned->task.title AS titles FROM person:ada; COMMIT;
BEGIN; RELATE person:ada->assigned->task:one; COMMIT;
BEGIN; SELECT VALUE rev FROM ONLY sync:workspace; SELECT ->assigned->task.title AS titles FROM person:ada; COMMIT;
SELECT ->assigned->task AS tasks FROM person:ada EXPLAIN FULL;
EXPLAIN SELECT out FROM assigned WHERE in IN [person:ada, person:ben];
DEFINE INDEX edge_pair ON assigned FIELDS in,out UNIQUE;
EXPLAIN SELECT out FROM assigned WHERE in IN [person:ada, person:ben];
DELETE assigned WHERE in = person:ada;
BEGIN; SELECT VALUE rev FROM ONLY sync:workspace; SELECT ->assigned->task.title AS titles FROM person:ada; COMMIT;
```

Observed `(0, []) → (1, ['one']) → (2, [])`. Neither endpoint changed. The [synchronous event](https://surrealdb.com/docs/reference/query-language/statements/define/event) recorded changes on the edge table in the same transaction. This is a demonstration of invalidation metadata, **not** a complete subscription service: it does not cover task renames or permission changes. The example uses a per-edge counter; a host can instead bump once per command. A separate local transaction with an explicit edge write and revision bump followed by `CANCEL` left both unchanged.

The name lookup used `IndexScan`. The arrow traversal worked before the secondary edge index existed: its local full plan showed `RecordIdScan` and `edges_scanned: 1`. The explicit `WHERE in IN ...` lookup went from `TableScan` to `UnionIndexScan` using the leading field of the compound index. Here uniqueness also forbids duplicate pairs; use a non-unique index if those are valid. The [planner walkthrough](https://surrealdb.com/blog/multi-hop-graph-traversal-inside-surrealdb#step-9-what-the-planner-actually-does) describes direct adjacency traversal as a graph edge scan. Bound depth and prune early: indexing the seed cannot make a high-fanout traversal cheap. A [live query on the person table](https://surrealdb.com/docs/reference/query-language/statements/live-select#relation-tables) would miss both edge-only updates. No hosted performance or concurrent load was tested.

## Smallest useful sync contract

1. **Subscribe to a function and its arguments.** Partition cached results by workspace, caller and grants, plugin version, function and arguments. Only share when visibility is demonstrably identical. Register with a workspace coordinator _before_ reading. Buffer changes during the read; get the result and revision in one [transaction](https://surrealdb.com/docs/reference/rust/methods/begin), then catch up or repeat if a later commit raced the read. Do the same when replacing dependencies. A transaction ends after the read, not when the screen closes.
2. **Track what could change the result.** For simple reads retain the current ID/filter logic, including both old and new values. For a graph, include root, edge, destination and policy tables even when empty. Use whole-workspace invalidation if an approved query hides dependencies. Changing code or grants expires old cache entries. On revocation clear affected data and reject late results from the old session. A clock, external API or agent completion needs a timer or an explicit write.
3. **Commit once.** Route requests through one logical writer per workspace initially. Store a caller-scoped command ID and outcome for retries, update the data and bump a durable workspace revision in the same transaction. Publish changed scopes only after success. Unknown side effects from triggers or cascades require broader invalidation. Retry conflicts by rerunning the whole command without external effects. For a model call, enqueue a job atomically and let a worker write results through another command.
4. **Refresh only active results.** Coalesce rapid writes. Replace a page's props atomically at a newer revision; acknowledge progress even when the value is unchanged. Ignore stale responses. On a gap, reconnect or uncertain commit, reread the latest authorized snapshot. If multiple servers or other writers can commit, add a durable change log in the same transaction plus a reliable catch-up mechanism. A revision detects a gap only when someone checks it. An in-memory notification alone cannot wake a different server after a crash.

[SurrealDB defaults to snapshot isolation](https://surrealdb.com/docs/learn/querying/concepts-and-guides/transactions#isolation-by-storage-engine); serializable mode is engine-dependent. Guard invariants with unique constraints, a shared record or supported serializable transactions and retry conflicts. A single workspace revision is intentionally a common write key; measure contention. This design promises a coherent page. Coherence across independent pages requires grouping reads at the same snapshot and applying a single client transition. Offline mutation merging and simultaneous text editing are separate problems.

## Where Turso fits

- [Cognee on Turso](https://turso.tech/blog/what-we-learned-running-cognees-agent-memory-on-turso): one engine, multiple files. Relational accounts and dataset registry are shared; graph and vector files belong to each dataset; sessions have a cache. The test used local pyturso 0.8.3 with one process per file set. Graphs used SQL node and edge tables, vectors used exact scans. The team dealt with ORM rewrites and retried replayable work. This does not test hosted sync or multiplayer.
- [Postgres 19 and database per agent](https://turso.tech/blog/what-postgres-19-is-built-for-and-where-a-database-per-agent-fits): Turso's argument is about lifecycle. Postgres improves maintenance, plan control and replica catch-up for busy shared data. Turso emphasizes databases that can be created, moved, archived and removed separately. Cross-tenant reporting and heavy shared writing favor a shared system. A team of agents can share a database.
- [Turso Cloud](https://docs.turso.tech/turso-cloud) distinguishes established libSQL from the newer concurrent Turso engine in opt-in beta. [Replica sync](https://docs.turso.tech/sync/usage) moves database changes, not authorized function results. [ATTACH](https://docs.turso.tech/features/attach-database) is deprecated for new Cloud users. [Branches](https://docs.turso.tech/features/branching) are independent; merging is a separate application concern. [Billing](https://docs.turso.tech/help/usage-and-billing) counts rows scanned, so frequent broad reruns have a real cost.

## Managed SurrealDB

[Multi-tenancy](https://surrealdb.com/docs/learn/schema-management/multi-tenancy/namespace-and-database-architecture) gives you instance → namespace → database → tables. Start with one logical database per workspace, prefixed plugin tables and host-enforced capabilities. A namespace per organization is useful if it administers multiple workspaces. In one instance a manual transaction can switch databases; a single graph query still runs in one database. Separate instances give independent placement and no shared transaction. Track schema versions for installed plugins per workspace.

[Earth](https://surrealdb.com/docs/operate/instances/earth) is the closest serverless analogue. Compute sleeps after about 60 idle seconds **per instance**. More cells increase concurrency; they do not multiply one instance's commit rate. Beta limitations include no native snapshots, changefeeds or database-side Wasm extensions. Keep compute in the host, avoid idle polling, and test exports and restore before relying on Earth for customer work. [Pricing](https://surrealdb.com/pricing) uses allowances; a single query can consume many request units.

**Decision test:** give two clients different permissions. Start empty. Add an edge, rename the destination, revoke one client's access, then disconnect immediately after committing a retried command. Check for zero leaks, no lost refreshes, one logical write and a coherent count/list. Measure reads and cost per useful screen change. This tests the product promise more directly than a database microbenchmark.
