// Positive and negative type fixtures for Plugin Authoring API v2.
import {
  createHook,
  createTrigger,
  createRunner,
  createServer,
  createTypedFunctions,
  runner,
  schema,
  server,
  t,
  table,
  type ApiFromModule,
  type CallOptionsFor,
  type MachineId,
  type HookReferenceFromDefinition,
  type ModelForPlacement,
  type ModelFromSchema,
  type MutationContext,
  type PlacementOf,
} from "../src/index";

// --- Positive: schema, table, t, placement, sync, index callback ---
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

export const appSchema = schema({ threads, messages, checkouts, replies });

// --- Negative: explicit placement required ---
const unplaced = table({ title: t.string() });
// @ts-expect-error unplaced table cannot be registered in schema()
schema({ unplaced });

// --- Negative: cross-store t.ref rejected at compile time ---
// @ts-expect-error runner table cannot t.ref() a server table
table({ threadId: t.ref(threads) }).runner();

// @ts-expect-error server table cannot t.ref() a runner table
table({ checkoutId: t.ref(checkouts) }).server();

// --- Negative: raw string rejected in t.id() and t.ref() ---
// @ts-expect-error t.id() requires a table handle, not a raw string
t.id("threads");
// @ts-expect-error t.ref() requires a table handle, not a raw string
t.ref("threads");

// --- Negative: unknown field in index callback ---
table({ title: t.string() })
  // @ts-expect-error unknown field on index selector
  .index((f) => [f.missing]);

// --- Negative: .sync() only available on .runner() ---
// @ts-expect-error server tables do not have .sync()
threads.sync();

// --- Negative: no field defaults or .now() ---
// @ts-expect-error t.boolean() has no .default()
t.boolean().default(false);
// @ts-expect-error t.datetime() has no .now()
t.datetime().now();

// --- Positive: typed server & runner functions scoped to their placement ---
const typed = createTypedFunctions(appSchema);
const srv = createServer(appSchema);
const run = createRunner(appSchema);

export const listThreads = srv.query(async (ctx) => {
  return ctx.db.query("threads").collect();
});

export const createThread = typed.server.mutation({
  args: { title: t.string() },
  async handler(ctx, { title }) {
    return ctx.db.insert("threads", { title, archived: false });
  },
});

export const findCheckout = run.query({
  args: { threadId: t.id(threads) },
  async handler(ctx, { threadId }) {
    return ctx.db.query("checkouts").where("threadId", "=", threadId).first();
  },
});

export const readFile = runner.action({
  args: { path: t.string() },
  async handler(ctx, { path }) {
    // CallerActionContext exposes proc
    void ctx.proc;
    return path;
  },
});

export const serverPing = server.action({
  args: {},
  async handler(ctx) {
    return ctx.server.url();
  },
});

// --- Negative: server db cannot query runner tables and vice versa ---
srv.query(async (ctx) => {
  // @ts-expect-error checkouts is a runner table, not in server db
  return ctx.db.query("checkouts").collect();
});

run.query(async (ctx) => {
  // @ts-expect-error threads is a server table, not in runner db
  return ctx.db.query("threads").collect();
});

// --- Negative: database functions cannot request capabilities ---
server.query({
  // @ts-expect-error database functions cannot request capabilities
  capabilities: ["network"],
  handler: () => null,
});

runner.mutation({
  // @ts-expect-error database functions cannot request capabilities
  capabilities: ["process"],
  handler: () => null,
});

// --- Positive & Negative: generated reference placement types ---
const moduleExports = {
  listThreads,
  createThread,
  findCheckout,
  readFile,
  serverPing,
};
type GeneratedApi = ApiFromModule<typeof moduleExports, "demo">;

type ListPlacement = PlacementOf<GeneratedApi["listThreads"]>;
type ReadPlacement = PlacementOf<GeneratedApi["readFile"]>;
type FindPlacement = PlacementOf<GeneratedApi["findCheckout"]>;

const _listPlacement: ListPlacement = "server";
const _readPlacement: ReadPlacement = "runner";
const _findPlacement: FindPlacement = "runner";
void _listPlacement;
void _readPlacement;
void _findPlacement;

declare const macId: MachineId;
const _runnerOpts: CallOptionsFor<GeneratedApi["readFile"]> = { on: macId };
const _runnerQueryOpts: CallOptionsFor<GeneratedApi["findCheckout"]> = { on: "caller" };
void _runnerOpts;
void _runnerQueryOpts;

// @ts-expect-error server reference cannot take a machine target
const _badServerOpts: CallOptionsFor<GeneratedApi["listThreads"]> = { on: macId };
void _badServerOpts;

// --- Positive & Negative: narrowed Id<'profiles'>, required vs optional IDs, nested IDs, fluent db handles, sync ---
import type { Id } from "../src/index";

const profiles = table({ name: t.string() }).server();
const posts = table({
  authorId: t.id(profiles),
  coAuthorId: t.id(profiles).optional(),
  reviewerIds: t.array(t.id(profiles)),
  meta: t.object({
    primary: t.id(profiles),
    fallback: t.union(t.id(profiles), t.null()),
  }),
}).server();
const blogSchema = schema({ profiles, posts });
const blogServer = createServer(blogSchema);

function needsProfileId(id: Id<"profiles">): Id<"profiles"> {
  return id;
}
function needsThreadId(id: Id<"threads">): Id<"threads"> {
  return id;
}

export const getAuthorPosts = blogServer.query({
  args: {
    profileId: t.id(profiles),
    optionalProfileId: t.id(profiles).optional(),
    reviewerIds: t.array(t.id(profiles)),
  },
  async handler(ctx, args) {
    // Required typed ID is not optional and narrows to Id<'profiles'>
    const exactId: Id<"profiles"> = args.profileId;
    needsProfileId(exactId);
    needsProfileId(args.reviewerIds[0]);
    // @ts-expect-error Id<'profiles'> is not assignable to Id<'threads'>
    needsThreadId(args.profileId);

    // Fluent table handle: ctx.db.<table>.where({...}).first/take
    const profile = await ctx.db.profiles.get(exactId);
    const firstPost = await ctx.db.posts.where({ authorId: exactId }).first();
    const recentPosts = await ctx.db.posts.where({ authorId: exactId }).take(5);
    if (firstPost) {
      needsProfileId(firstPost.authorId);
      needsProfileId(firstPost.meta.primary);
    }
    return { profile, firstPost, recentPosts };
  },
});

export const createPost = blogServer.mutation({
  args: { authorId: t.id(profiles) },
  async handler(ctx, { authorId }) {
    // @ts-expect-error authorId is required (not optional)
    await ctx.db.posts.insert({ reviewerIds: [], meta: { primary: authorId, fallback: null } });

    return ctx.db.posts.insert({
      authorId,
      reviewerIds: [authorId],
      meta: { primary: authorId, fallback: null },
    });
  },
});

// Negative: .sync({ allowDelete: true }) is rejected at compile time
table({ text: t.string() })
  .runner()
  // @ts-expect-error allowDelete: true is not supported in v2
  .sync({ allowDelete: true });

// Published Runner rows are readable, but only the Runner writes them.
const partial = table({ title: t.string(), privatePath: t.string().optional() })
  .index((f) => [f.title])
  .index((f) => [f.title, f.privatePath])
  .runner()
  .sync({ visibleFields: ["title"] });
const projections = schema({ partial });
createServer(projections).query(async ({ db }) => {
  const row = await db.partial.withIndex("by_title").first();
  // @ts-expect-error Runner-only fields are omitted on the server
  void row?.privatePath;
  // @ts-expect-error private indexes cannot be used on a server projection
  db.partial.withIndex("by_title_privatePath");
  return row?.title;
});
createRunner(projections).mutation(async ({ db }) => {
  await db.partial.withIndex("by_title_privatePath").first();
  return db.partial.insert({ title: "title", privatePath: "local" });
});
typed.server.internalMutation(async ({ db }) => {
  const row = await db.query("replies").first();
  if (!row) return null;
  await db.replies.get(row._id);
  await db.threads.patch(row.threadId, { archived: false });
  // @ts-expect-error published handles are read-only even inside server mutations
  await db.replies.patch(row._id, { text: "overwrite" });
  // @ts-expect-error generic writes must not bypass projection ownership
  await db.insert("replies", row);
  // @ts-expect-error generic patch by id is read-only
  await db.patch(row._id, { text: "overwrite" });
  // @ts-expect-error generic replace by table name is read-only
  await db.replace("replies", row._id, row);
  // @ts-expect-error generic delete by id is read-only
  await db.delete(row._id);
  return row.text;
});

// A hook or trigger can call the same typed helpers as a server mutation.
const serverOnly = schema({ threads });
declare const otherCreate: HookReferenceFromDefinition<typeof createThread, "other">;
declare const serverHelper: (ctx: MutationContext<ModelForPlacement<typeof serverOnly, "server">>) => void;
declare const schemaContext: MutationContext<ModelFromSchema<typeof serverOnly>>;
serverHelper(schemaContext);
createHook(serverOnly)(otherCreate, {
  before(ctx, args) {
    serverHelper(ctx);
    return args;
  },
});
createTrigger(serverOnly)("threads", (ctx) => serverHelper(ctx));
declare const mixedHelper: (ctx: MutationContext<ModelForPlacement<typeof appSchema, "server">>) => void;
createHook(appSchema)(otherCreate, {
  before(ctx, args) {
    mixedHelper(ctx);
    // @ts-expect-error a server hook cannot inspect a private Runner table
    void ctx.db.checkouts;
    // @ts-expect-error server hooks cannot write projected tables
    void ctx.db.replies.insert;
    return args;
  },
});
createTrigger(appSchema)("messages", async (ctx, change) => {
  mixedHelper(ctx);
  if (change.newDoc) await ctx.db.threads.get(change.newDoc.threadId);
  await ctx.db.replies.first();
  // @ts-expect-error triggers cannot write published rows
  void ctx.db.replies.patch;
});
// @ts-expect-error a private Runner table cannot trigger server code
createTrigger(appSchema)("checkouts", () => {});
// @ts-expect-error published writes go through the private publication receiver
createTrigger(appSchema)("replies", () => {});
