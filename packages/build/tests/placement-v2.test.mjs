import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { functionName, functionPlacement, published } from "@tokamaq/sdk";
import { build, built, workspace } from "./plugin-fixtures.mjs";

async function fixture(files, inspect) {
  const target = join(workspace, "target");
  await mkdir(target, { recursive: true });
  const root = await mkdtemp(join(target, "placement-"));
  try {
    const src = join(root, "src/server");
    await mkdir(src, { recursive: true });
    await symlink(join(workspace, "app/node_modules"), join(root, "node_modules"), "dir");
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "placed", type: "module" }));
    await writeFile(
      join(root, "plugin.ts"),
      `
      import {definePlugin} from "@tokamaq/sdk";
      export default definePlugin({id:"placed", version:"1.0.0"});
    `,
    );
    for (const [file, text] of Object.entries(files)) await writeFile(join(src, file), text);
    await inspect(root, src, join(root, "dist"));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("v2 separates local and shared transactions, keeps action routing, and publishes typed refs", async () => {
  await fixture(
    {
      "schema.ts": `
      import { defineSchema, defineTable, extendSchema, schema, table, t, v } from "@tokamaq/sdk";
      const old = defineSchema({ preferences: defineTable({ value: v.string() }) });
      const threads = table({ title: t.string() }).server();
      const checkouts = table({ threadId: t.id(threads), root: t.string() }).runner();
      const replies = table({ text: t.string() }).runner().sync();
      export default extendSchema(old, schema({ threads, checkouts, replies }));
    `,
      "publication.ts": `
      import { server } from "@tokamaq/sdk";
      export const receive = server.internalMutation(() => null);
    `,
      "mixed.ts": `
      import { server, runner } from "@tokamaq/sdk";
      export const shared = server.query(() => ({ key:"run", version:1, value:"server-only-sentinel" }));
      export const local = runner.query(() => ({ key:"run", writer:"placed/replies:1", version:2, value:"runner-only-sentinel" }));
      export const write = runner.internalMutation(() => null);
      export const readFile = runner.action(() => "action-only-sentinel");
      export const service = server.action(() => "private-server-action");
    `,
      "api.ts": 'export { shared, local } from "./mixed";',
      "check.ts": `
        import { published, type FunctionReference, type PublishedValue } from "@tokamaq/sdk";
        import { api } from "./_generated/api";
        export function check(
          incompatible: FunctionReference<"query", { missing: string }, PublishedValue<string>, "public", "placed", "server">,
        ) {
          // @ts-expect-error The same arguments must satisfy both reads.
          published(api.mixed.local, incompatible);
          // @ts-expect-error A shared query is not a local execution source.
          published(api.mixed.shared, api.mixed.local);
          return published(api.mixed.local, api.mixed.shared);
        }
      `,
    },
    async (root, src, dist) => {
      built(root);
      const manifest = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8"));
      assert.equal(manifest.formatVersion, 2);
      assert.deepEqual(manifest.runnerFunctions, ["mixed:local", "mixed:write"]);
      assert.deepEqual(manifest.publicRunnerFunctions, ["mixed:local"]);
      assert.equal(manifest.entries.runnerDb.code, "runner-db.js");
      const runner = (await import(join(dist, "runner-db.js"))).describe();
      const server = (await import(join(dist, "transactions.js"))).describe();
      assert.deepEqual(runner.schema, server.schema);
      assert.equal(server.schema.version, 2);
      assert.equal(server.schema.tables.preferences.legacy, true);
      assert.equal(server.schema.tables.checkouts.placement, "runner");
      assert.equal(server.schema.tables.replies.sync.writer, "single-runner");
      assert.equal(runner.placement, "runner");
      assert.equal(server.placement, "server");
      assert.deepEqual(runner.functions.map((f) => f.name).sort(), manifest.runnerFunctions);
      assert.deepEqual(server.functions.map((f) => f.name).sort(), [
        "mixed:readFile",
        "mixed:service",
        "mixed:shared",
        "publication:receive",
      ]);
      assert.equal(server.functions.find((f) => f.name === "mixed:readFile").on, "caller");
      const { api, formatVersion } = await import(join(src, "_generated/api.ts"));
      assert.equal(formatVersion, 2);
      assert.equal(api.mixed.local[functionPlacement], "runner");
      assert.equal(api.mixed.shared[functionPlacement], "server");
      assert.equal(api.mixed.readFile[functionPlacement], "runner");
      assert.equal(published(api.mixed.local, api.mixed.shared).localQuery, api.mixed.local[functionName]);
      assert.throws(() => published(api.mixed.shared, api.mixed.local), /Runner query/);
      for (const name of [
        "runner-db.js",
        "runner-db.js.map",
        "transactions.js",
        "transactions.js.map",
        "bundle.js",
        "local.js",
      ]) {
        const text = await readFile(join(dist, name), "utf8");
        assert.equal(createHash("sha256").update(text).digest("hex"), manifest.hashes[name]);
        if (name.startsWith("runner-db"))
          assert.doesNotMatch(text, /server-only-sentinel|action-only-sentinel/);
        else assert.doesNotMatch(text, /runner-only-sentinel/);
        if (name === "local.js") assert.doesNotMatch(text, /private-server-action/);
      }
    },
  );
}, 60_000);

test("schema-only plugins keep the manifest and transaction descriptor version aligned", async () => {
  await fixture(
    {
      "schema.ts":
        'import { schema, table, t } from "@tokamaq/sdk"; export default schema({ notes: table({ text:t.string() }).server() });',
    },
    async (root, src, dist) => {
      built(root);
      const manifest = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8"));
      assert.equal(manifest.formatVersion, 2);
      assert.equal(manifest.entries.runnerDb, undefined);
      assert.equal((await import(join(dist, "transactions.js"))).describe().schema.version, 2);
    },
  );
}, 45_000);

test("Runner transactions cannot import machine-only APIs", async () => {
  await fixture(
    {
      "bad.ts": `import { runner } from "@tokamaq/sdk";
      import { readFileSync } from "node:fs";
      export const bad = runner.query(() => readFileSync("test.txt", "utf8"));`,
    },
    async (root) => {
      const result = build(root);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /node:fs/);
    },
  );
}, 45_000);

test("a local action must not lend its network globals to a colocated query", async () => {
  await fixture(
    {
      "bad.ts": `import { runner } from "@tokamaq/sdk";
      export const action = runner.action(() => null);
      export const bad = runner.query(async () => (await fetch("https://example.com")).status);`,
    },
    async (root) => {
      const result = build(root);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /fetch is unavailable in queries and mutations/);
    },
  );
}, 45_000);

test("one-way publication requires an internal server acceptance mutation", async () => {
  await fixture(
    {
      "schema.ts":
        'import { schema, table, t } from "@tokamaq/sdk"; export default schema({ replies: table({ text:t.string() }).runner().sync() });',
      "publication.ts":
        'import { server } from "@tokamaq/sdk"; export const receive = server.mutation(() => null);',
    },
    async (root) => {
      const result = build(root);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /publication:receive/);
    },
  );
}, 45_000);
