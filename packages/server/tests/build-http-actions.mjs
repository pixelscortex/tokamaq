import { appendFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const root = process.argv[2];
for (const id of ["http-proxy", "http-peer", "http-untrusted"]) {
  const path = join(root, id);
  await mkdir(join(path, "src/server"), { recursive: true });
  await writeFile(join(path, "package.json"), JSON.stringify({ name: id, version: "1.0.0", type: "module" }));
  await symlink(join(workspace, "app/node_modules"), join(path, "node_modules"), "dir");
  await writeFile(
    join(path, "plugin.ts"),
    `
import { definePlugin } from "@tokamaq/sdk";
export default definePlugin(${JSON.stringify({
      id,
      version: "1.0.0",
      ...(id !== "http-proxy" ? { maintenance: "ops:maintenance" } : {}),
      permissions:
        id === "http-proxy"
          ? [
              "net:127.0.0.1",
              "env:TOKAMAQ_HTTP_FIXTURE_KEY",
              "env:TOKAMAQ_HTTP_FIXTURE_UNSET",
              "functions:list",
              "functions:call",
              "caller-grants:manage",
            ]
          : id === "http-peer"
            ? ["functions:call"]
            : [],
    })});
`,
  );

  await writeFile(
    join(path, "vite.config.ts"),
    `import { tokamaq } from ${JSON.stringify(join(workspace, "packages/build/src/vite.ts"))};
export default { plugins: [tokamaq({ ui: false })] };`,
  );
  await writeFile(
    join(path, "src/server/ops.ts"),
    id === "http-proxy"
      ? `
import type {} from "@tokamaq/sdk/web";
import { action, httpAction, internalAction, query, mutation, v, type JsonObject, type CallerGrant, type CallerGrants } from "@tokamaq/sdk";
import { api } from "./_generated/api";
import { internal } from "./_generated/internal";
import { plugin } from "./_generated/plugin";

async function errorMessage(work: () => Promise<unknown>) {
  try { await work(); } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "unexpected success";
}

export const mint = action({
  on: "caller",
  args: { thread: v.id("threads"), ttl: v.number() },
  handler: (ctx, { ttl }) => ctx.callerGrant.mint(ttl),
});
export const mintHere = action({
  args: { ttl: v.number() },
  handler: (ctx, { ttl }) => ctx.callerGrant.mint(ttl),
});
export const revoke = action({
  args: { grant: v.string() },
  handler: (ctx, { grant }) => ctx.callerGrant.revoke(grant as CallerGrant),
});
export const transactionMint = query({
  handler: (ctx) => (ctx as unknown as { callerGrant: CallerGrants }).callerGrant.mint(1000),
});
export const transactionRevoke = mutation({
  args: { grant: v.string() },
  handler: (ctx, { grant }) => (ctx as unknown as { callerGrant: CallerGrants }).callerGrant.revoke(grant as CallerGrant),
});
export const failAcrossPlugins = mutation({
  handler: (ctx) => ctx.functions.call("http-peer/ops:recordAndFail", {}),
});
export const cycle = action({ handler: (ctx) => ctx.functions.call("http-peer/ops:cycle", {}) });
export const catalog = query({ handler: (ctx) => ctx.functions.list() });
export const blockedWrite = query({
  handler: (ctx) => ctx.functions.call("http-peer/ops:record", { label: "forbidden" }),
});
export const callByName = action({
  args: { name: v.string(), args: v.any() },
  handler: (ctx, { name, args }) => ctx.functions.call(name, args),
});
export const delegated = httpAction({
  path: "/delegated",
  handler: async (ctx, request) => {
    if (request.headers.has("tokamaq-caller-grant")) throw new Error("Grant reached the request");
    const result = await errorMessage(() => ctx.functions.call("http-peer/ops:unknown", {}));
    const own = await ctx.runQuery(internal.records.caller, {});
    if (!own.user) return Response.json({ own, result });
    const functions = await ctx.functions.list();
    const recorded = await ctx.functions.call("http-peer/ops:record", { label: "from HTTP" });
    const thread = new URL(request.url).searchParams.get("thread");
    const args: JsonObject = thread ? { thread: thread as import("@tokamaq/sdk").Id<"threads"> } : {};
    const placed = await ctx.runAction(api.ops.caller, thread ? { thread: thread as import("@tokamaq/sdk").Id<"threads"> } : {});
    const foreign = await ctx.functions.call("http-peer/ops:caller", args);
    return Response.json({ own, functions, recorded, placed, foreign, result });
  },
});
export const caller = action({
  on: "caller",
  args: { thread: v.optional(v.id("threads")) },
  handler: (ctx) => ctx.call,
});

const tryGrants = async (ctx: { callerGrant: CallerGrants }, { token }: { token: string }) => ({
  mint: await errorMessage(() => ctx.callerGrant.mint(1000)),
  revoke: await errorMessage(() => ctx.callerGrant.revoke(token as CallerGrant)),
});
export const serverGrants = internalAction({ args: { token: v.string() }, handler: tryGrants });
export const callerGrants = action({ on: "caller", args: { token: v.string() }, handler: tryGrants });
export const laundering = httpAction({
  path: "/laundering",
  handler: async (ctx, request) => {
    const args = { token: await request.text() };
    return Response.json([
      await ctx.runAction(internal.ops.serverGrants, args),
      await ctx.runAction(api.ops.callerGrants, args),
    ]);
  },
});
export const waitAndWrite = internalAction({
  args: { gate: v.string() },
  handler: async (ctx, { gate }) => {
    await fetch(gate);
    return errorMessage(() => ctx.functions.call("http-peer/ops:record", { label: "too late" }));
  },
});
export const hold = httpAction({
  path: "/hold",
  handler: async (ctx, request) => Response.json(
    await ctx.runAction(internal.ops.waitAndWrite, { gate: new URL(request.url).searchParams.get("gate")! }),
  ),
});

export const data = httpAction({
  path: "/data",
  handler: async (ctx, request) => {
    if (request.headers.get("x-key") !== await ctx.env("TOKAMAQ_HTTP_FIXTURE_KEY"))
      return new Response(null, { status: 401 });
    const id = await ctx.runMutation(internal.records.write, { text: "saved by HTTP" });
    // Exercise operations both before and after sending the response headers.
    return new Response(new ReadableStream({
      async start(stream) {
        stream.enqueue(new TextEncoder().encode("{"));
      },
      async pull(stream) {
        const [row, renewed, member, denied, unset] = await Promise.all([
          ctx.runQuery(plugin.records.read, { id }),
          ctx.runAction(internal.records.renew, {}),
          errorMessage(() => ctx.runQuery(api.records.member, {})),
          errorMessage(() => ctx.env("TOKAMAQ_HTTP_FIXTURE_SECRET")),
          ctx.env("TOKAMAQ_HTTP_FIXTURE_UNSET"),
        ]);
        const json = JSON.stringify({ row, renewed, member, denied, unset });
        stream.enqueue(new TextEncoder().encode(json.slice(1)));
        stream.close();
      },
    }));
  },
});

export const proxy = httpAction({
  path: "/:profile/*",
  handler: async (ctx, request) => {
    if (request.headers.get("x-key") !== "test-key") return new Response(null, { status: 401 });
    const target = new URL(request.url).searchParams.get("target");
    if (target) {
      const url = new URL(request.url);
      try {
        return await fetch(target, {
          headers: request.headers,
          signal: url.searchParams.has("ignore") ? undefined : request.signal,
        });
      } finally {
        const marker = url.searchParams.get("marker");
        if (marker && request.signal.aborted) await fetch(marker);
      }
    }
    if (ctx.params.profile === "size") return Response.json((await request.arrayBuffer()).byteLength);
    let serverUrl;
    try { serverUrl = ctx.serverUrl; } catch (error) { serverUrl = error instanceof Error ? error.message : String(error); }
    return Response.json({
      method: request.method,
      url: request.url,
      path: ctx.path, params: ctx.params, originalHost: ctx.originalHost, serverUrl,
      body: await request.text(),
    }, { status: 202, headers: { "x-fixture": "proxy" } });
  },
});
export const hang = httpAction({ path: "/hang", handler: () => new Promise(() => {}) });
export const broken = httpAction({
  path: "/broken",
  handler: async (_, request) => {
    const gate = new URL(request.url).searchParams.get("gate");
    if (!gate) throw new Error("missing gate");
    let first = true;
    return new Response(new ReadableStream({
      async pull(stream) {
        if (first) {
          first = false;
          stream.enqueue(new TextEncoder().encode("first"));
        } else {
          await fetch(gate);
          throw new Error("fixture crashed mid-body");
        }
      },
    }));
  },
});
export const informational = httpAction({
  path: "/informational",
  handler: () => Object.assign(new Response(), { status: 103 }),
});
export const fail = httpAction({
  path: "/fail/now",
  handler: () => { throw new Error("fixture failure"); },
});
`
      : `
import type {} from "@tokamaq/sdk/web";
import { action, httpAction, internalMutation, internalQuery, pluginOnly, v } from "@tokamaq/sdk";
import { createFunctions } from "@tokamaq/sdk";
import schema from "./schema";
const { query, mutation } = createFunctions(schema);

export const caller = action({
  description: "Say who is calling.",
  on: "caller",
  args: { thread: v.optional(v.id("threads")) },
  handler: (ctx) => ctx.call,
});
export const cycle = action({ handler: (ctx) => ctx.functions.call("http-proxy/ops:cycle", {}) });
export const deniedMint = action({ handler: (ctx) => ctx.callerGrant.mint(1000) });
export const record = mutation({
  description: "Save the calling member.",
  args: { label: v.string() },
  handler: async (ctx, { label }) => {
    await ctx.db.insert("records", { label, member: ctx.auth.user.id });
    return ctx.call;
  },
});
export const recordAndFail = mutation({
  handler: async (ctx) => {
    await ctx.db.insert("records", { label: "must roll back", member: ctx.auth.user.id });
    throw new Error("cross-plugin mutation failed");
  },
});
export const recorded = query({ handler: (ctx) => ctx.db.query("records").collect() });
export const secret = internalQuery({ handler: () => "private" });
export const restricted = pluginOnly(query({ handler: () => "plugin only" }));
export const maintenance = internalMutation({ handler: () => null });
export const deniedList = query({ handler: (ctx) => ctx.functions.list() });
export const deniedCall = action({ handler: (ctx) => ctx.functions.call("http-proxy/records:member", {}) });


export const fast = httpAction({ path: "/ready", handler: () => new Response("ready") });
export const normal = action({ handler: () => "normal" });
export const overBudget = query({ handler: () => { for (;;) {} } });
`,
  );
  if (id !== "http-proxy") {
    await writeFile(
      join(path, "src/server/api.ts"),
      'export { normal, overBudget, record, recorded, restricted } from "./ops";\n',
    );
    await writeFile(
      join(path, "src/server/schema.ts"),
      'import { defineSchema, defineTable, v } from "@tokamaq/sdk";\n' +
        "export default defineSchema({ records: defineTable({ label: v.string(), member: v.string() }) });\n",
    );
  } else {
    await writeFile(
      join(path, "src/server/api.ts"),
      'export { read, member } from "./records";\nexport { caller, callerGrants } from "./ops";\n',
    );
    await writeFile(
      join(path, "src/server/schema.ts"),
      `
import { defineSchema, defineTable, v } from "@tokamaq/sdk";
export default defineSchema({ records: defineTable({ text: v.string() }) });
`,
    );
    await writeFile(
      join(path, "src/server/records.ts"),
      `
import { createFunctions, pluginOnly, v } from "@tokamaq/sdk";
import { plugin } from "./_generated/plugin";
import schema from "./schema";
const { internalMutation, internalAction, internalQuery, query } = createFunctions(schema);

export const write = internalMutation({
  args: { text: v.string() },
  handler: (ctx, { text }) => ctx.db.insert("records", { text }),
});
export const read = pluginOnly(query({
  args: { id: v.id("records") },
  handler: async (ctx, { id }) => ({ text: (await ctx.db.get(id))?.text, depth: ctx.call.depth }),
}));
export const renew = internalAction({
  handler: async (ctx): Promise<{ text?: string; depth: number; childDepth: number; user: null }> => {
    const id = await ctx.runMutation(internal.records.write, { text: "renewed" });
    const child = await ctx.runQuery(plugin.records.read, { id });
    if (ctx.call.user !== null || ctx.call.device !== null) throw new Error("unexpected identity");
    return { text: child.text, depth: ctx.call.depth, childDepth: child.depth, user: ctx.call.user };
  },
});
export const member = query({ handler: (ctx) => ctx.auth.user.id });
export const caller = internalQuery({ handler: (ctx) => ctx.call });
import { internal } from "./_generated/internal";
`,
    );
  }
  if (id === "http-peer") {
    // Registration works from any server module: beside the functions, or in a nested file.
    await appendFile(
      join(path, "src/server/ops.ts"),
      `
import { mcp } from "@tokamaq/sdk";
import { api } from "./_generated/api";
export const agentTools = mcp.register({ save: api.ops.record });
`,
    );
    await mkdir(join(path, "src/server/people"));
    await writeFile(
      join(path, "src/server/people/identity.ts"),
      `
import { mcp } from "@tokamaq/sdk";
import { api } from "../_generated/api";
export const offered = mcp.register({ whoami: api.ops.caller });
`,
    );
  }
  const child = Bun.spawn([process.execPath, join(workspace, "packages/build/src/build.ts"), path], {
    cwd: workspace,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0) throw new Error(`HTTP action fixture failed to build: ${id}`);
  const api = await Bun.file(join(path, "src/server/_generated/api.ts")).text();
  if (/ops:(proxy|fail|fast|data)\b/.test(api))
    throw new Error("HTTP action leaked into callable references");
}
