// Two independent Postgres databases. In-process only. See live-relations.md.
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { PGlite } from "@electric-sql/pglite";
import { live, type PGliteWithLive } from "@electric-sql/pglite/live";
import { BasicIndex, createCollection, createLiveQueryCollection, eq } from "@tanstack/db";

// In a hosted app each feed would already be authorized for this exact viewer.
// Full snapshots for the tiny fixture. Do not copy entire plugin tables.
function feed<T extends { id: number }>(db: PGliteWithLive, statement: string) {
  return createCollection<T, number>({
    getKey: (row) => row.id,
    sync: {
      sync({ begin, write, commit, markReady, fail }) {
        let open = true;
        const sub = db.live.query<T>(statement, [], ({ rows }) => {
          if (!open) return;
          begin({ snapshot: true });
          for (const value of rows) write({ type: "insert", value });
          commit();
          markReady();
        });
        sub.catch((error) => {
          if (open) fail(error);
        });
        return async () => {
          open = false;
          await (await sub).unsubscribe();
        };
      },
    },
  });
}

const a = await PGlite.create({ extensions: { live } });
const b = await PGlite.create({ extensions: { live } });
await a.exec("CREATE TABLE items (id int PRIMARY KEY, rev int); INSERT INTO items VALUES (1,1)");
await b.exec(
  "CREATE TABLE reports (id int PRIMARY KEY, rev int, result text); INSERT INTO reports VALUES (1,1,'old')",
);
const items = feed<{ id: number; rev: number }>(a, "SELECT id, rev FROM items");
const reports = feed<{ id: number; rev: number; result: string }>(b, "SELECT id, rev, result FROM reports");
items.createIndex((item) => item.id, { indexType: BasicIndex });
reports.createIndex((report) => report.id, { indexType: BasicIndex });
const joined = createLiveQueryCollection((q) =>
  q
    .from({ item: items })
    .innerJoin({ report: reports }, ({ item, report }) => eq(item.id, report.id))
    .select(({ item, report }) => ({
      id: item.id,
      current: item.rev,
      computed: report.rev,
      result: report.result,
    })),
);

const updates = new EventEmitter();
const listen = joined.subscribeChanges(() => updates.emit("updated"));
function inspect(expected: string) {
  const row = joined.toArray[0]!;
  // Never claim that a report about an older revision describes the new one.
  const label = row.current === row.computed ? row.result : "pending";
  console.log("item", row.current, "report", row.computed, "show", label);
  assert.equal(label, expected);
}
async function advance(write: () => Promise<unknown>) {
  const next = once(updates, "updated", { signal: AbortSignal.timeout(5000) });
  await write();
  await next;
}
try {
  await joined.preload();
  inspect("old");
  await advance(() => a.exec("UPDATE items SET rev = 2 WHERE id = 1"));
  inspect("pending");
  await advance(() => b.exec("UPDATE reports SET rev = 2, result = 'new' WHERE id = 1"));
  inspect("new");
} finally {
  listen.unsubscribe();
  await joined.cleanup();
  await items.cleanup();
  await reports.cleanup();
  await a.close();
  await b.close();
}
