// Standalone design experiment. See live-relations.md for versions and commands.
// Trusted, host-side query construction. No server, network or credentials.
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { PGlite } from "@electric-sql/pglite";
import { live } from "@electric-sql/pglite/live";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import { and, desc, eq, sql } from "drizzle-orm";
import { pgTable, text, integer, PgDialect, QueryBuilder } from "drizzle-orm/pg-core";

const db = new QueryBuilder();
type Scope = { workspace: string; member: string };

// Plugin A exports a scoped relation. Its private fields and membership table
// do not appear in the relation's type. The host supplies Scope, never the UI.
function visibleItems({ workspace, member }: Scope) {
  const items = pgTable("items", {
    id: integer().primaryKey(),
    workspace: text().notNull(),
    title: text().notNull(),
    privateNote: text().notNull(),
  });
  const access = pgTable("access", {
    id: integer().primaryKey(),
    item: integer().notNull(),
    member: text().notNull(),
  });
  return db
    .select({ id: items.id, title: items.title })
    .from(items)
    .innerJoin(access, eq(items.id, access.item))
    .where(and(eq(items.workspace, workspace), eq(access.member, member)))
    .as("visible_items");
}

// Plugin B exports only the references this member is allowed to see.
function visibleRefs({ workspace, member }: Scope) {
  const refs = pgTable("refs", {
    id: integer().primaryKey(),
    workspace: text().notNull(),
    member: text().notNull(),
    item: integer().notNull(),
  });
  return db
    .select({ item: refs.item })
    .from(refs)
    .where(and(eq(refs.workspace, workspace), eq(refs.member, member)))
    .as("visible_refs");
}

// Plugin C composes the two plans without fetching either result.
function mostReferenced(scope: Scope) {
  const i = visibleItems(scope);
  const r = visibleRefs(scope);
  if (false) {
    // @ts-expect-error The public relation does not include this column.
    void i.privateNote;
    // @ts-expect-error Wrong literal type for an integer column.
    eq(i.id, "oops");
  }
  return db
    .select({
      id: i.id,
      title: i.title,
      uses: sql<number>`count(${r.item})::int`.as("uses"),
    })
    .from(i)
    .innerJoin(r, eq(i.id, r.item))
    .groupBy(i.id, i.title)
    .orderBy(desc(sql`count(${r.item})`), i.id)
    .limit(1);
}

const scope = { workspace: "w", member: "a" };
const query = mostReferenced(scope);
type Result = (typeof query)["_"]["result"][number];
const { sql: statement, params } = query.toSQL();
assert.equal(drizzleAdapter().prepare(query).sql, statement); // Local preparation only.
console.log(statement);

const pg = await PGlite.create({ extensions: { live } });
try {
  await pg.exec(`
    CREATE TABLE items (id int PRIMARY KEY, workspace text NOT NULL,
      title text NOT NULL, "privateNote" text NOT NULL);
    CREATE TABLE access (id int PRIMARY KEY, item int NOT NULL,
      member text NOT NULL, UNIQUE(item, member));
    CREATE TABLE refs (id int PRIMARY KEY, workspace text NOT NULL,
      member text NOT NULL, item int NOT NULL);
    INSERT INTO items VALUES (1,'w','One','private'), (2,'w','Two','private'),
                             (3,'other','Other workspace','private');
    INSERT INTO access VALUES (1,1,'a'), (2,2,'a'), (3,3,'a');
    INSERT INTO refs VALUES (1,'w','b',1), (2,'other','a',3), (3,'other','a',3);
  `);
  // Arm before the write so a fast notification cannot be missed.
  const updates = new EventEmitter();
  const subscription = await pg.live.query<Result>(statement, params, ({ rows }) => {
    console.log("live", rows);
    updates.emit("rows", rows);
  });
  try {
    assert.deepEqual(subscription.initialResults.rows, []);
    async function change(write: string, expected: Result[]) {
      const next = once(updates, "rows", { signal: AbortSignal.timeout(5000) });
      await pg.exec(write);
      const [rows] = await next;
      assert.deepEqual(rows, expected);
    }
    const first = { id: 1, title: "One", uses: 1 };
    const second = { id: 2, title: "Two", uses: 2 };
    await change("INSERT INTO refs VALUES (4,'w','a',1)", [first]);
    await change("INSERT INTO refs VALUES (5,'w','a',2), (6,'w','a',2)", [second]);
    await change("DELETE FROM access WHERE item = 2 AND member = 'a'", [first]);
    await change("UPDATE items SET title = 'Renamed' WHERE id = 1", [{ ...first, title: "Renamed" }]);
    await change("DELETE FROM refs WHERE id = 4", []);
  } finally {
    await subscription.unsubscribe();
  }
  // Advanced escape hatch: recursive reachability through visible nodes only.
  // UNION (not UNION ALL) over node IDs terminates on cycles. This is a tiny
  // correctness fixture, not a claim about scaling arbitrary graph searches.
  await pg.exec(`
    CREATE TABLE edges (id int PRIMARY KEY, workspace text NOT NULL,
      source int NOT NULL, target int NOT NULL);
    INSERT INTO items VALUES (4, 'w', 'Four', 'private');
    INSERT INTO access VALUES (4,4,'a'), (5,2,'a');
    INSERT INTO edges VALUES (1,'w',1,2), (2,'w',2,1), (3,'other',1,4);
  `);
  const graph = new PgDialect().sqlToQuery(sql`
    WITH RECURSIVE allowed AS (SELECT id FROM ${visibleItems(scope)}),
    reached(id) AS (
      SELECT id FROM allowed WHERE id = ${1}
      UNION
      SELECT e.target FROM reached r JOIN edges e ON e.source = r.id
      JOIN allowed a ON a.id = e.target WHERE e.workspace = ${scope.workspace}
    )
    SELECT id FROM reached ORDER BY id`);
  const reach = await pg.live.query<{ id: number }>(graph.sql, graph.params, ({ rows }) => {
    const ids = rows.map((r) => r.id);
    console.log("reachable", ids);
    updates.emit("ids", ids);
  });
  try {
    assert.deepEqual(
      reach.initialResults.rows.map((r) => r.id),
      [1, 2],
    );
    const added = once(updates, "ids", { signal: AbortSignal.timeout(5000) });
    await pg.exec("INSERT INTO edges VALUES (4,'w',2,4)");
    assert.deepEqual((await added)[0], [1, 2, 4]);
    const revoked = once(updates, "ids", { signal: AbortSignal.timeout(5000) });
    await pg.exec("DELETE FROM access WHERE member = 'a' AND item = 2");
    assert.deepEqual((await revoked)[0], [1]);
  } finally {
    await reach.unsubscribe();
  }
} finally {
  await pg.close();
}
