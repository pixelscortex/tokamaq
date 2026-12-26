import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { build, built, source, workspace } from "./plugin-fixtures.mjs";

async function fixture(run) {
  const root = await mkdtemp(join(workspace, "target/contract-build-"));
  try {
    const owner = await source(root, "line-owner", "export function Window() {}", {});
    const provider = await source(root, "line-provider", "export function Window() {}", {});
    await writeFile(join(owner, "plugin.ts"), descriptor("line-owner"));
    await writeFile(join(provider, "plugin.ts"), descriptor("line-provider", 'optional: ["line-owner"],'));
    await writeFile(
      join(owner, "src/contracts.ts"),
      `
      import { contract } from "@tokamaq/sdk";
      export const service = contract<{ read: (input: { text: string }) => string }>("service");
      export const line = contract<{ id: string; read: (input: string) => string }>("line", { on: "caller", dataMethods: true });
    `,
    );
    const implementation = join(provider, "src/line.ts");
    await writeFile(implementation, providerSource("basename(input)"));
    await run(owner, provider, implementation);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function descriptor(id, extra = "") {
  return `import { definePlugin } from "@tokamaq/sdk"; export default definePlugin({ id: "${id}", version: "1.0.0", ${extra} });`;
}

function providerSource(expression) {
  return `
    import { provide } from "@tokamaq/sdk";
    import { line } from "plugin:line-owner/contracts";
    import { basename } from "node:path";
    export default provide(line, { id: "path", read: (input) => ${expression} });
  `;
}

await mkdir(join(workspace, "target"), { recursive: true });

test("an optional contract provider builds without a built owner and stays in the local bundle", async () => {
  await fixture(async (owner, provider) => {
    // The contract's public type file is enough to build the optional
    // provider. Neither the dependency's source tree nor build is installed.
    await mkdir(join(provider, "contracts"));
    await rename(join(owner, "src/contracts.ts"), join(provider, "contracts/line-owner.ts"));
    built(provider);
    const dist = join(provider, "dist");
    const manifest = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8"));
    assert.equal(manifest.plugin.optional["line-owner"], "*");
    assert.equal(manifest.plugin.depends?.["line-owner"], undefined);
    assert.deepEqual(
      manifest.contractProviders.map(({ owner, name, on }) => ({ owner, name, on })),
      [{ owner: "line-owner", name: "line", on: "caller" }],
    );
    assert.match(await readFile(join(dist, manifest.entries.local.code), "utf8"), /basename/);
    for (const entry of [manifest.entries.ui, manifest.entries.server])
      assert.doesNotMatch(await readFile(join(dist, entry.code), "utf8"), /node:path|basename\(input\)/);
  });
}, 30_000);

test("a provider implementation must match the contract's call shape", async () => {
  await fixture(async (_owner, provider, implementation) => {
    await writeFile(implementation, providerSource("input.length"));
    const result = build(provider);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Type 'number' is not assignable to type 'string'/);
  });
}, 30_000);

test("a provider must declare its contract owner as a dependency", async () => {
  await fixture(async (_owner, provider) => {
    await writeFile(join(provider, "plugin.ts"), descriptor("line-provider"));
    const result = build(provider);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /line-owner.*(depends|optional)/);
  });
}, 30_000);

test("a caller contract must declare every method as plain data", async () => {
  await fixture(async (owner, provider) => {
    const path = join(owner, "src/contracts.ts");
    await writeFile(
      path,
      (await readFile(path, "utf8"))
        .replace("read: (input: string) => string", "read: (input: string) => string; live: () => void")
        .replace("dataMethods: true", 'dataMethods: ["read"]'),
    );
    const result = build(provider);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stdout + result.stderr,
      /requires dataMethods: true on QuickJS; non-data methods: live/,
    );
  });
}, 30_000);

function serverProviderSource(read) {
  return `
    import { internalQuery, action, provide, v } from "@tokamaq/sdk";
    import * as owner from "plugin:line-owner/contracts";
    const read = ${read};
    export default provide(owner.service, { read });
  `;
}

test("imported shorthand methods preserve their v2 action target in the transaction descriptor", async () => {
  await fixture(async (_owner, provider, implementation) => {
    await writeFile(
      join(provider, "src/actions.ts"),
      `
      import { server, v } from "@tokamaq/sdk";
      export const read = server.internalAction({ args: { text: v.string() }, handler: (_ctx, { text }) => text });
    `,
    );
    await writeFile(
      implementation,
      `
      import { provide } from "@tokamaq/sdk";
      import * as owner from "plugin:line-owner/contracts";
      import { read } from "./actions";
      export default provide(owner.service, { read });
    `,
    );
    built(provider);
    const descriptor = (await import(join(provider, "dist/transactions.js"))).describe();
    const method = descriptor.functions.find((f) => f.name.startsWith("$contract:"));
    assert.equal(method.placement, "server");
    assert.equal(method.on, "server");
  });
}, 30_000);

test("contract.register provides server data and names its function references", async () => {
  await fixture(async (owner, provider) => {
    await writeFile(
      join(owner, "src/contracts.ts"),
      `
      import { contract, type FunctionKind, type FunctionReference } from "@tokamaq/sdk";
      type Offer = { description: string; run: FunctionReference<FunctionKind, unknown, unknown, "public"> };
      export const offers = contract<Readonly<Record<string, Offer>>>("offers", { on: "server" });
    `,
    );
    await rm(join(provider, "src/line.ts"));
    await mkdir(join(provider, "src/server"), { recursive: true });
    const offered = (run) => `
      import { internalQuery, query } from "@tokamaq/sdk";
      import { offers } from "plugin:line-owner/contracts";
      import { api } from "./_generated/api";
      import { internal } from "./_generated/internal";
      export const read = query({ handler: () => "text" });
      export const secret = internalQuery({ handler: () => "hidden" });
      export const anything = offers.register({ read: { description: "Read a note", run: ${run} } });
    `;
    const file = join(provider, "src/server/notes.ts");
    await writeFile(file, offered("api.notes.read"));
    built(provider);
    const dist = join(provider, "dist");
    const manifest = JSON.parse(await readFile(join(dist, "manifest.json"), "utf8"));
    const [registration] = manifest.contractProviders;
    assert.equal(registration.owner, "line-owner");
    assert.equal(registration.name, "offers");
    const { describe } = await import(join(dist, manifest.entries.server.code));
    assert.deepEqual(describe().contractProviders[registration.registration], {
      read: { description: "Read a note", run: "line-provider/notes:read" },
    });
    await writeFile(file, offered("internal.notes.secret"));
    const result = build(provider);
    assert.notEqual(result.status, 0, "Only public functions fit the contract");
    assert.match(result.stdout + result.stderr, /not assignable/);
  });
}, 30_000);

test("a plugin builds against a dependency that carries its own copy of a contract", async () => {
  await fixture(async (owner, provider) => {
    await mkdir(join(provider, "contracts"));
    await rename(join(owner, "src/contracts.ts"), join(provider, "contracts/line-owner.ts"));
    await rm(join(provider, "src/line.ts"));
    await mkdir(join(provider, "src/server"), { recursive: true });
    await writeFile(
      join(provider, "src/server/service.ts"),
      `
      import { provide, query, v } from "@tokamaq/sdk";
      import { service } from "plugin:line-owner/contracts";
      export const read = query({ args: { text: v.string() }, handler: (_ctx, { text }) => text });
      export const registered = provide(service, { read });
    `,
    );
    await writeFile(join(provider, "src/server/api.ts"), 'export { read } from "./service";');
    const consumer = await source(join(provider, ".."), "line-consumer", "export function Window() {}", {});
    await writeFile(join(consumer, "plugin.ts"), descriptor("line-consumer", 'depends: ["line-provider"],'));
    await mkdir(join(consumer, "src/server"), { recursive: true });
    await writeFile(
      join(consumer, "src/server/use.ts"),
      `
      import { query } from "@tokamaq/sdk";
      import { read } from "plugin:line-provider/server";
      export const relay = query({ handler: (ctx) => ctx.runQuery(read, { text: "hello" }) });
    `,
    );
    built(consumer);
  });
}, 30_000);

test("a server provider must match the contract result type", async () => {
  await fixture(async (_owner, provider, implementation) => {
    await writeFile(
      implementation,
      serverProviderSource(
        "internalQuery({ args: { text: v.string() }, handler: (_ctx, { text }) => text.length })",
      ),
    );
    const result = build(provider);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Type 'number' is not assignable to type 'string'/);
  });
}, 30_000);

test("a server provider must declare its contract owner as a dependency", async () => {
  await fixture(async (_owner, provider, implementation) => {
    await writeFile(join(provider, "plugin.ts"), descriptor("line-provider"));
    await writeFile(
      implementation,
      serverProviderSource(
        "internalQuery({ args: { text: v.string() }, handler: (_ctx, { text }) => text })",
      ),
    );
    const result = build(provider);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /line-owner.*(depends|optional)/);
  });
}, 30_000);

test("the plugin build recognizes an unbuilt sign-in plugin", async () => {
  await fixture(async (owner, consumer, implementation) => {
    await writeSignInProvider(owner, "line-owner");
    await writeFile(implementation, "export {};");
    const result = build(consumer);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /line-owner.*depend on auth instead/i);
  });
}, 30_000);

async function writeSignInProvider(folder, id) {
  await writeFile(join(folder, "plugin.ts"), descriptor(id, 'depends: ["auth"],'));
  await writeFile(
    join(folder, "src/provider.ts"),
    `
    import { internalAction, provide } from "@tokamaq/sdk";
    import * as auth from "plugin:auth/contracts";
    const signIn = internalAction({ handler: () => ({ accountId: "test" }) });
    export default provide(auth.method, { id: "custom", name: "Custom", form: {}, signIn });
  `,
  );
}

test("the build rejects an auth provider found by ID in an external artifact catalog", async () => {
  await fixture(async (_owner, consumer, implementation) => {
    const siblings = join(consumer, "..");
    const catalog = join(siblings, "installed");
    const authProvider = await source(catalog, "arbitrary-folder", "export function Window() {}", {});
    await writeSignInProvider(authProvider, "custom-login");
    built(authProvider);
    await writeFile(join(consumer, "plugin.ts"), descriptor("line-provider", 'optional: ["custom-login"],'));
    await writeFile(implementation, "export {};");
    const result = build(consumer, { ...process.env, TOKAMAQ_PLUGIN_DIR: catalog });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /custom-login.*depend on auth instead/i);
  });
}, 30_000);
