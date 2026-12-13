import { expect, test } from "bun:test";
import { createFunctions, defineSchema, defineTable, schemaMetadata, v } from "../src/index.ts";

const schema = defineSchema({
  threads: defineTable({
    owner: v.string(),
    title: v.string(),
    archived: v.boolean(),
    score: v.number(),
  })
    .index("by_owner", ["owner", "score"])
    .searchIndex("search_title", { searchField: "title", filterFields: ["owner", "archived"] }),
  notes: defineTable({ body: v.string() }),
});

const { query, mutation } = createFunctions(schema);

function recordingHost(handler) {
  const requests = [];
  return {
    requests,
    host: {
      op(name, payload) {
        requests.push([name, payload]);
        return handler(name, payload);
      },
    },
  };
}

test("explicit (table, id) overloads enforce table match on get, patch, replace, delete", async () => {
  const { requests, host } = recordingHost((name, payload) => {
    if (name === "db.get") {
      return {
        _id: payload.id,
        _creationTime: 1000,
        owner: "u1",
        title: "Hello",
        archived: false,
        score: 1,
      };
    }
    return null;
  });

  const { createDatabase } = await import("../src/database.ts");
  const db = createDatabase(host, true, schema);
  const doc = await db.get("threads", "threads:t1");
  expect(doc?._id).toBe("threads:t1");
  await db.patch("threads", "threads:t1", { archived: true });
  await db.replace("threads", "threads:t1", { owner: "u1", title: "Updated", archived: true, score: 2 });
  await db.delete("threads", "threads:t1");
  expect(requests.map((r) => r[0])).toEqual(["db.get", "db.patch", "db.replace", "db.delete"]);

  await expect(db.get("threads", "notes:n1")).rejects.toThrow("Expected threads:key record id");
  await expect(db.delete("threads", "notes:n1")).rejects.toThrow("Expected threads:key record id");
  expect(mutation).toBeDefined();
});

test("filter builder chains after withIndex, fullTableScan, and combines multiple filters", async () => {
  const { requests, host } = recordingHost(() => []);
  const { createDatabase } = await import("../src/database.ts");
  const db = createDatabase(host, false, schema);

  await db
    .query("threads")
    .withIndex("by_owner", (q) => q.eq("owner", "alice").gte("score", 5))
    .filter((q) => q.and(q.eq(q.field("archived"), false), q.lt(q.field("score"), 100)))
    .filter((q) => q.neq(q.field("title"), "Skip"))
    .order("desc")
    .take(10);

  expect(requests).toHaveLength(1);
  expect(requests[0][0]).toBe("db.query");
  expect(requests[0][1]).toEqual({
    table: "threads",
    where: [],
    order: "desc",
    limit: 10,
    index: {
      name: "by_owner",
      eq: [{ field: "owner", value: "alice" }],
      range: [{ field: "score", operator: "gte", value: 5 }],
    },
    filter: {
      kind: "and",
      exprs: [
        {
          kind: "eq",
          left: { kind: "field", field: "archived" },
          right: { kind: "literal", value: false },
        },
        {
          kind: "lt",
          left: { kind: "field", field: "score" },
          right: { kind: "literal", value: 100 },
        },
        {
          kind: "neq",
          left: { kind: "field", field: "title" },
          right: { kind: "literal", value: "Skip" },
        },
      ],
    },
  });

  await db.query("threads").fullTableScan().first();
  expect(requests[1][1].limit).toBe(1);
});

test("unique() returns null/doc and throws on multiple matches", async () => {
  const { createDatabase } = await import("../src/database.ts");
  const row = (id) => ({ _id: id, _creationTime: 1, owner: "u", title: "T", archived: false, score: 1 });

  const emptyDb = createDatabase(recordingHost(() => []).host, false, schema);
  expect(await emptyDb.query("threads").unique()).toBeNull();

  const oneDb = createDatabase(recordingHost(() => [row("threads:1")]).host, false, schema);
  expect((await oneDb.query("threads").unique())?._id).toBe("threads:1");

  const twoDb = createDatabase(recordingHost(() => [row("threads:1"), row("threads:2")]).host, false, schema);
  await expect(twoDb.query("threads").unique()).rejects.toThrow("more than one document");
});

test("paginate() sends db.paginate with cursor and numItems", async () => {
  const { requests, host } = recordingHost(() => ({
    page: [{ _id: "threads:1", _creationTime: 10, owner: "u", title: "Hi", archived: false, score: 3 }],
    isDone: false,
    continueCursor: "offset:1",
  }));
  const { createDatabase } = await import("../src/database.ts");
  const db = createDatabase(host, false, schema);

  const page = await db.query("threads").order("desc").paginate({ numItems: 1, cursor: null });
  expect(page.isDone).toBe(false);
  expect(page.continueCursor).toBe("offset:1");
  expect(page.page).toHaveLength(1);
  expect(requests[0][0]).toBe("db.paginate");
  expect(requests[0][1].numItems).toBe(1);
  expect(requests[0][1].cursor).toBeNull();
});

test("searchIndex serializes metadata and withSearchIndex builds search query payload", async () => {
  const meta = schemaMetadata(schema);
  expect(meta.tables.threads.searchIndexes).toEqual([
    { name: "search_title", searchField: "title", filterFields: ["owner", "archived"] },
  ]);
  expect(meta.tables.notes.searchIndexes).toBeUndefined();

  const { requests, host } = recordingHost(() => []);
  const { createDatabase } = await import("../src/database.ts");
  const db = createDatabase(host, false, schema);

  await db
    .query("threads")
    .withSearchIndex("search_title", (q) => q.search("title", "staging").eq("archived", false))
    .take(5);

  expect(requests[0][1]).toEqual({
    table: "threads",
    where: [],
    order: "asc",
    limit: 5,
    search: {
      name: "search_title",
      searchField: "title",
      query: "staging",
      eq: [{ field: "archived", value: false }],
    },
  });

  // Ensure invalid search filter field is rejected
  expect(() =>
    db
      .query("threads")
      .withSearchIndex("search_title", (q) => q.search("title", "hi").eq("score", 1)),
  ).toThrow("not a filterField");

  expect(query).toBeDefined();
});
