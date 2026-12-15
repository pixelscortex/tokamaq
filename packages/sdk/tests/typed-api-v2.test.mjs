import { describe, expect, test } from "bun:test";
import {
  createApi,
  createRegistry,
  createHook,
  createTrigger,
  createRunner,
  createServer,
  createTypedFunctions,
  defineSchema,
  defineTable,
  functionMetadata,
  functionPlacement,
  runner,
  schema,
  schemaMetadata,
  server,
  t,
  table,
  v,
  validate,
} from "../src/index.ts";

describe("Plugin Authoring API v2: schema, table, t", () => {
  test("serializes placement, sync, datetime, indexes, and resolved id/ref handles", () => {
    const threads = table({
      title: t.string(),
      archived: t.boolean(),
    }).server();

    const messages = table({
      threadId: t.ref(threads),
      body: t.string(),
      createdAt: t.datetime(),
    })
      .index((f) => [f.threadId, f.createdAt])
      .server();

    const checkouts = table({
      threadId: t.id(threads),
      root: t.string(),
      label: t.string().optional(),
    }).runner();

    const replies = table({
      threadId: t.id(threads),
      runId: t.string(),
      text: t.string(),
    })
      .runner()
      .sync();

    const appSchema = schema({ threads, messages, checkouts, replies });
    const meta = schemaMetadata(appSchema);

    expect(meta).toEqual({
      version: 2,
      tables: {
        threads: {
          placement: "server",
          description: {
            kind: "object",
            fields: {
              title: { kind: "string" },
              archived: { kind: "boolean" },
            },
          },
          indexes: [],
        },
        messages: {
          placement: "server",
          description: {
            kind: "object",
            fields: {
              threadId: { kind: "ref", table: "threads" },
              body: { kind: "string" },
              createdAt: { kind: "string", format: "datetime" },
            },
          },
          indexes: [
            {
              name: "by_threadId_createdAt",
              fields: ["threadId", "createdAt"],
              unique: false,
            },
          ],
        },
        checkouts: {
          placement: "runner",
          description: {
            kind: "object",
            fields: {
              threadId: { kind: "id", table: "threads" },
              root: { kind: "string" },
              label: { kind: "optional", inner: { kind: "string" } },
            },
          },
          indexes: [],
        },
        replies: {
          placement: "runner",
          sync: {
            mode: "one-way",
            writer: "single-runner",
            destination: "server",
            visibleFields: ["threadId", "runId", "text"],
            allowAppend: true,
            allowUpdate: true,
            allowDelete: false,
          },
          description: {
            kind: "object",
            fields: {
              threadId: { kind: "id", table: "threads" },
              runId: { kind: "string" },
              text: { kind: "string" },
            },
          },
          indexes: [],
        },
      },
    });
  });

  test("rejects unplaced tables, cross-store refs, unregistered refs, and invalid sync fields", () => {
    const unplaced = table({ title: t.string() });
    expect(() => schema({ unplaced })).toThrow(/explicit placement/);

    const threads = table({ title: t.string() }).server();
    const checkouts = table({ root: t.string() }).runner();

    expect(() => table({ threadId: t.ref(threads) }).runner()).toThrow(/Cross-store ref/);
    expect(() => table({ checkoutId: t.ref(checkouts) }).server()).toThrow(/Cross-store ref/);

    const orphan = table({ title: t.string() }).server();
    const dangling = table({ orphanId: t.ref(orphan) }).server();
    expect(() => schema({ dangling })).toThrow(/not registered in schema/);

    expect(() => schema({ a: threads, b: threads })).toThrow(/multiple names/);
    expect(() => table({ _id: t.string() })).toThrow(/_id/);
    expect(() =>
      table({ text: t.string() })
        .runner()
        .sync({ visibleFields: ["missing"] }),
    ).toThrow(/not declared/);
  });

  test("validates t.datetime() and same-plugin t.ref() values at runtime", () => {
    const dt = t.datetime().description;
    expect(() => validate(dt, "2026-12-15T10:30:00.000Z")).not.toThrow();
    expect(() => validate(dt, "2026-12-15T10:30:00+02:00")).not.toThrow();
    expect(() => validate(dt, "not-a-date")).toThrow(/ISO-8601 datetime/);
    expect(() => validate(dt, 1700000000000)).toThrow(/expected string/);

    const threads = table({ title: t.string() }).server();
    const messages = table({ threadId: t.ref(threads) }).server();
    const appSchema = schema({ threads, messages });
    const msgDesc = appSchema.tables.messages.description;
    expect(() => validate(msgDesc, { threadId: "threads:abc_1" })).not.toThrow();
    expect(() => validate(msgDesc, { threadId: "other:abc_1" })).toThrow(/expected id of table threads/);
  });

  test("preserves v1 defineSchema/defineTable metadata without v2 fields", () => {
    const v1 = defineSchema({
      notes: defineTable({ title: v.string() }),
    });
    const meta = schemaMetadata(v1);
    expect("version" in meta).toBe(false);
    expect("placement" in meta.tables.notes).toBe(false);
    expect("sync" in meta.tables.notes).toBe(false);
  });
});

describe("Plugin Authoring API v2: server/runner functions and reference placement", () => {
  test("lowers placement and action targets to functionMetadata and rejects forbidden capabilities", () => {
    const threads = table({ title: t.string() }).server();
    const checkouts = table({ threadId: t.id(threads), root: t.string() }).runner();
    const appSchema = schema({ threads, checkouts });
    const { server: srv, runner: run } = createTypedFunctions(appSchema);

    const mod = {
      list: srv.query(async () => []),
      create: srv.mutation({ args: { title: t.string() }, handler: async () => null }),
      ping: srv.action(async () => "ok"),
      find: run.query({ args: { threadId: t.id(threads) }, handler: async () => null }),
      bind: run.internalMutation({ args: { root: t.string() }, handler: async () => null }),
      attach: run.action({ args: { threadId: t.id(threads) }, handler: async () => null }),
    };

    const registry = createRegistry({ threads: mod });
    const meta = Object.fromEntries(functionMetadata(registry).map((m) => [m.name, m]));

    expect(meta["threads:list"].placement).toBe("server");
    expect(meta["threads:list"].on).toBeUndefined();
    expect(meta["threads:create"].placement).toBe("server");
    expect(meta["threads:ping"].placement).toBe("server");
    expect(meta["threads:ping"].on).toBe("server");

    expect(meta["threads:find"].placement).toBe("runner");
    expect(meta["threads:find"].args).toEqual({
      kind: "object",
      fields: { threadId: { kind: "id", table: "threads" } },
    });
    expect(meta["threads:bind"].placement).toBe("runner");
    expect(meta["threads:bind"].visibility).toBe("internal");
    expect(meta["threads:attach"].placement).toBe("runner");
    expect(meta["threads:attach"].on).toBe("caller");

    expect(() => server.query({ capabilities: ["network"], handler: () => null })).toThrow(
      /cannot request network, process, or file capabilities/,
    );
    expect(() => runner.mutation({ capabilities: ["process"], handler: () => null })).toThrow(
      /cannot request network, process, or file capabilities/,
    );
    expect(() => server.query({ on: "caller", handler: () => null })).toThrow(/placement is declared via/);
  });

  test("createApi attaches functionPlacement when placements map is provided", () => {
    const api = createApi(
      "demo",
      ["threads:list", "checkouts:attach"],
      { "threads:list": "query", "checkouts:attach": "action" },
      undefined,
      { "threads:list": "server", "checkouts:attach": "runner" },
    );
    expect(api.threads.list[functionPlacement]).toBe("server");
    expect(api.checkouts.attach[functionPlacement]).toBe("runner");
  });

  test("createServer and createRunner work independently", () => {
    const threads = table({ title: t.string() }).server();
    const appSchema = schema({ threads });
    const srv = createServer(appSchema);
    const run = createRunner(appSchema);
    expect(srv.query(() => 1).placement).toBe("server");
    expect(run.query(() => 1).placement).toBe("runner");
  });

  test("resolves nested t.id(handle) in array/object/union/optional and rejects nested t.ref", () => {
    const profiles = table({ name: t.string() }).server();
    const posts = table({
      authorId: t.id(profiles),
      coAuthorId: t.id(profiles).optional(),
      reviewerIds: t.array(t.id(profiles)),
      meta: t.object({
        primary: t.id(profiles),
        fallback: t.union(t.id(profiles), t.null()),
        optionalList: t.array(t.id(profiles)).optional(),
      }),
    }).server();

    const appSchema = schema({ profiles, posts });
    const meta = schemaMetadata(appSchema);

    expect(meta.tables.posts.description).toEqual({
      kind: "object",
      fields: {
        authorId: { kind: "id", table: "profiles" },
        coAuthorId: { kind: "optional", inner: { kind: "id", table: "profiles" } },
        reviewerIds: { kind: "array", item: { kind: "id", table: "profiles" } },
        meta: {
          kind: "object",
          fields: {
            primary: { kind: "id", table: "profiles" },
            fallback: { kind: "union", members: [{ kind: "id", table: "profiles" }, { kind: "null" }] },
            optionalList: {
              kind: "optional",
              inner: { kind: "array", item: { kind: "id", table: "profiles" } },
            },
          },
        },
      },
    });

    // Runtime validation of required vs optional nested records and IDs
    const desc = appSchema.tables.posts.description;
    expect(() =>
      validate(desc, {
        authorId: "profiles:1",
        reviewerIds: ["profiles:2"],
        meta: { primary: "profiles:1", fallback: null },
      }),
    ).not.toThrow();
    expect(() =>
      validate(desc, {
        // missing required authorId
        reviewerIds: ["profiles:2"],
        meta: { primary: "profiles:1", fallback: null },
      }),
    ).toThrow(/authorId: required field is missing/);
    expect(() =>
      validate(desc, {
        authorId: "profiles:1",
        reviewerIds: ["other:2"],
        meta: { primary: "profiles:1", fallback: null },
      }),
    ).toThrow(/expected id of table profiles/);

    // Nested t.ref inside t.array is rejected
    const bad = table({ refs: t.array(t.ref(profiles)) }).server();
    expect(() => schema({ profiles, bad })).toThrow(/must be a top-level table field/);
  });

  test("resolves deferred function arg validators (including pre-schema and nested) and rejects unregistered handles", async () => {
    const profiles = table({ name: t.string() }).server();
    // Created BEFORE schema() is called
    const deferredIds = t.array(t.id(profiles));
    const appSchema = schema({ profiles });
    const srv = createServer(appSchema);

    const fn = srv.query({
      args: {
        profileId: t.id(profiles),
        profileIds: deferredIds,
        note: t.string().optional(),
      },
      handler: async (_ctx, args) => args,
    });

    const registry = createRegistry({ profiles: { lookup: fn } });
    const meta = functionMetadata(registry)[0];
    expect(meta.args).toEqual({
      kind: "object",
      fields: {
        profileId: { kind: "id", table: "profiles" },
        profileIds: { kind: "array", item: { kind: "id", table: "profiles" } },
        note: { kind: "optional", inner: { kind: "string" } },
      },
    });

    const stubHost = { call: async () => null };
    const ok = await fn.invoke({ profileId: "profiles:1", profileIds: ["profiles:2"] }, stubHost);
    expect(ok).toEqual({ profileId: "profiles:1", profileIds: ["profiles:2"] });
    await expect(fn.invoke({ profileId: "other:1", profileIds: ["profiles:2"] }, stubHost)).rejects.toThrow(
      /expected id of table profiles/,
    );
    await expect(fn.invoke({ profileIds: ["profiles:2"] }, stubHost)).rejects.toThrow(
      /profileId: required field is missing/,
    );

    const unregistered = table({ x: t.string() }).server();
    expect(() =>
      srv.query({
        args: { bad: t.array(t.id(unregistered)) },
        handler: async () => null,
      }),
    ).toThrow(/not registered in schema/);
  });

  test("enforces v2 .sync() restrictions: no allowDelete, no hiding required fields, no duplicates", () => {
    expect(() => table({ text: t.string() }).runner().sync({ allowDelete: true })).toThrow(
      /does not support allowDelete/,
    );

    expect(() =>
      table({ requiredField: t.string(), optionalField: t.string().optional() })
        .runner()
        .sync({ visibleFields: ["optionalField"] }),
    ).toThrow(/cannot hide required field "requiredField"/);

    expect(() =>
      table({ a: t.string(), b: t.string().optional() })
        .runner()
        .sync({ visibleFields: ["a", "a"] }),
    ).toThrow(/listed more than once/);

    // Hiding an optional field is allowed
    const synced = table({ requiredField: t.string(), optionalField: t.string().optional() })
      .runner()
      .sync({ visibleFields: ["requiredField"] });
    expect(synced.syncConfig).toEqual({
      mode: "one-way",
      writer: "single-runner",
      destination: "server",
      visibleFields: ["requiredField"],
      allowAppend: true,
      allowUpdate: true,
      allowDelete: false,
    });
  });

  test("only private Runner fields can reference other rows in a published table", () => {
    const parent = table({ title: t.string() }).runner().sync();
    expect(() =>
      table({ parent: t.ref(parent) })
        .runner()
        .sync(),
    ).toThrow(/cannot expose ref/);
    const child = table({ parent: t.ref(parent).optional(), id: t.id(parent) }).runner();
    expect(() => child.sync()).toThrow(/cannot expose ref/);
    const app = schema({ parent, child: child.sync({ visibleFields: ["id"] }) });
    expect(app.tables.child.syncConfig.visibleFields).toEqual(["id"]);
  });

  test("v2 hooks and triggers share the server view while v1 keeps its tables", async () => {
    const app = schema({
      threads: table({ title: t.string() }).server(),
      privateData: table({ path: t.string() }).runner(),
      output: table({ title: t.string() }).runner().sync(),
    });
    let checked = 0;
    const inspect = ({ db }) => {
      expect(typeof db.threads.insert).toBe("function");
      expect(db.privateData).toBeUndefined();
      expect(typeof db.output.first).toBe("function");
      expect(db.output.insert).toBeUndefined();
      checked++;
    };
    const external = createApi("other", ["threads:add"], { "threads:add": "mutation" });
    const hook = createHook(app)(external.threads.add, {
      before(ctx, args) {
        inspect(ctx);
        return args;
      },
    });
    const host = {
      op: async (name) => {
        expect(name).toBe("auth.current");
        return null;
      },
    };
    await hook.invoke("before", { args: {} }, host);
    const trigger = createTrigger(app);
    await trigger("threads", inspect).invoke({}, host);
    expect(checked).toBe(2);
    expect(() => trigger("privateData", inspect)).toThrow(/server-owned/);
    expect(() => trigger("output", inspect)).toThrow(/server-owned/);
    const legacy = defineSchema({ items: defineTable({}) });
    await createTrigger(legacy)("items", ({ db }) => {
      expect(typeof db.items.insert).toBe("function");
    }).invoke({}, host);
  });

  test("typed IDs resolve in both local and projected index ranges", async () => {
    const projects = table({ title: t.string() }).server();
    const logs = table({ projectId: t.id(projects) })
      .index((f) => [f.projectId])
      .runner()
      .sync();
    const app = schema({ projects, logs });
    for (const owner of [createServer(app), createRunner(app)]) {
      const read = owner.query(({ db }) => {
        const byProject = (id) => db.logs.withIndex("by_projectId", (q) => q.eq("projectId", id));
        expect(() => byProject("other:1")).toThrow(/expected id of table projects/);
        return byProject("projects:1").collect();
      });
      expect(await read.invoke({}, { op: async () => [] })).toEqual([]);
    }
  });

  test("server reads projected handles but cannot write them, including via generic methods", async () => {
    const output = table({ text: t.string(), local: t.string().optional() })
      .index((f) => [f.local])
      .runner()
      .sync({ visibleFields: ["text"] });
    const app = schema({ output });
    const row = { _id: "output:one", _creationTime: 123, text: "ok" };
    const host = {
      async op(name) {
        if (name === "db.query") return [row];
        throw new Error("unexpected host operation");
      },
    };
    const read = createServer(app).internalMutation(async ({ db }) => {
      expect(db.output.insert).toBeUndefined();
      expect(() => db.output.withIndex("by_local")).toThrow();
      await expect(db.insert("output", {})).rejects.toThrow(/read-only/);
      await expect(db.patch(row._id, {})).rejects.toThrow(/read-only/);
      await expect(db.replace("output", row._id, {})).rejects.toThrow(/read-only/);
      await expect(db.delete(row._id)).rejects.toThrow(/read-only/);
      return db.output.where({ text: "ok" }).first();
    });
    expect(await read.invoke({}, host)).toEqual(row);
    const local = createRunner(app).mutation(({ db }) => typeof db.output.insert);
    expect(await local.invoke({}, host)).toBe("function");
  });

  test("exposes fluent ctx.db.<table> handles while preserving db.query and avoiding reserved collisions", async () => {
    const threads = table({ title: t.string(), archived: t.boolean() }).server();
    const queryTable = table({ label: t.string() }).server();
    const appSchema = schema({ threads, query: queryTable });
    const srv = createServer(appSchema);

    const calls = [];
    const host = {
      async op(name, payload) {
        calls.push({ op: name, payload });
        if (name === "db.query") {
          return [{ _id: "threads:1", _creationTime: 100, title: "Hello", archived: false }];
        }
        if (name === "db.insert") return "threads:2";
        return null;
      },
    };

    const q = srv.query(async (ctx) => {
      // Reserved name 'query' stays a function, not overwritten by table handle
      expect(typeof ctx.db.query).toBe("function");
      const first = await ctx.db.threads.where({ archived: false }).first();
      const viaOld = await ctx.db.query("threads").take(1);
      return { first, viaOld };
    });

    const res = await q.invoke({}, host);
    expect(res.first._id).toBe("threads:1");
    expect(res.viaOld.length).toBe(1);
    expect(calls[0].op).toBe("db.query");
    expect(calls[0].payload.where).toEqual([{ field: "archived", value: false }]);

    const m = srv.mutation(async (ctx) => {
      return ctx.db.threads.insert({ title: "New", archived: false });
    });
    const insertedId = await m.invoke({}, host);
    expect(insertedId).toBe("threads:2");
  });
});
