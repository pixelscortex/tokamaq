# @tokamaq/sdk (POC)

The portable authoring/client layer between TypeScript features and the native
host. `src/` uses ES2022 only. `tools/` runs on the pinned Bun 1.4.4 build machine,
not in QuickJS. There is no SDK CLI and no runtime dependency.

## Author a feature (v2)

A feature folder contains `schema.ts` (default schema export, optional) and
TypeScript modules exporting server or Runner queries, mutations, and actions.
Every table declares its placement (`.server()`, `.runner()`, or
`.runner().sync()`), and `createServer(schema)` / `createRunner(schema)` bind
`ctx.db` to only the tables in that store:

```ts
// schema.ts
import { schema, table, t } from "@tokamaq/sdk";

export const threads = table({
  title: t.string(),
  ownerId: t.string(),
}).server();

export const checkouts = table({
  threadId: t.id(threads),
  root: t.string(),
})
  .index((f) => [f.threadId])
  .runner();

export const replies = table({
  threadId: t.id(threads),
  text: t.string(),
  version: t.number(),
})
  .index((f) => [f.threadId])
  .runner()
  .sync();

export default schema({ threads, checkouts, replies });
```

```ts
// threads.ts
import { createServer, fail, t } from "@tokamaq/sdk";
import appSchema from "./schema";

const server = createServer(appSchema);

export const list = server.query(async (ctx) => {
  const rows = await ctx.db.threads.order("desc").collect();
  return rows.filter((row) => row.ownerId === ctx.auth.user.id);
});

export const create = server.mutation({
  args: { title: t.string() },
  async handler(ctx, { title }) {
    const trimmed = title.trim();
    if (!trimmed) return fail("invalid_title", { message: "Title is required" });
    return ctx.db.threads.insert({ title: trimmed, ownerId: ctx.auth.user.id });
  },
});
```

Any plugin with a `.runner().sync()` table must explicitly register a private
`publication:receive` mutation (`src/server/publication.ts`,
`export const receive = server.internalMutation(...)`) to authorize incoming
publications against `ctx.auth.user`. In the window, pair the local Runner
query and shared server query with `published(local, shared)` and pass it to
`useQuery`—the runtime and transport own retry and version reconciliation.
See `PLACEMENT.md` and `ROUTING.md` for the full placement and client-routing
contracts.

Existing v1 definitions (`defineSchema`, `defineTable`, `v`, `query`,
`mutation`, `action`, `createFunctions`) remain supported without breaking
changes. Direct `server.*` / `runner.*` exports also work without schema-bound
table checking. Validators infer handler/client argument types; arguments
default to an empty, strict object. `t` (and `v`) supports string, datetime,
finite number, boolean, null, literal, id, ref (same-store), file, array,
object, optional object fields, union, and any JSON value. Validation runs
before the handler and names the failing argument path.

Queries have a read-only `ctx.db` at both the type and runtime levels. Mutations
also have `insert`, `patch`, `replace`, `delete`. Writes return IDs (insert) or
null (other writes). `get(id)` returns a document or null. Query builders are
immutable, use repeated `.where(field, '=', value)` for equality AND, order by
creation time with `.order('asc' | 'desc')` (default asc), and execute only with
`take(n)`, `first()` or `collect()`. There is no SQL expression, pagination,
or implicit thenable.

### Store files

Declare a top-level file field with `v.file({ accept?, maxSize? })`. It holds a
file ID string. `accept` is a list of MIME patterns (for example `image/*` or
`application/pdf`); omit it to accept any type. `maxSize` defaults to
100,000,000 bytes.

```ts
const schema = defineSchema({
  attachments: defineTable({ name: v.string(), file: v.file({ accept: ["image/*"] }) }),
});
const { mutation } = createFunctions(schema);
export const openAvatarUpload = mutation({
  handler: (ctx) => ctx.storage.upload("attachments.file", { path: "avatars/kira.png", name: "kira.png" }),
});
```

In window code, use `sendFile` from `@tokamaq/sdk/client` to send a `File` or
`Blob`. It resolves the relative upload URL against the connected server.

```ts
import { sendFile } from "@tokamaq/sdk/client";

const { url } = await api.attachments.openUpload({ name: file.name });
const { id } = await sendFile(url, file, { onProgress: (sent, total) => {}, signal });
await api.attachments.add({ name: file.name, file: id });
```

The helper sends files up to 8 MiB in one request and splits larger files into
parts. If the connection drops or the server returns a 5xx, it waits and asks
the server how much it received before retrying, with up to five attempts per
part. A 409 triggers one offset check per part. Progress counts bytes the server
has confirmed, and aborting the signal stops the upload and rejects the promise.
Other HTTP errors reject with an `UploadHttpError` carrying `status` and any
message the server returned, for example 413 for size, 415 for type, or 410 for
an expired upload. If the server finishes the file but its final response is
lost, the upload URL can no longer recover the ID; open a new upload to retry.

Pass `name: file.name` when opening the upload to preserve names with non-ASCII
characters. The server uses that name before the encoded fallback header.

Rows store IDs, never URLs. Insert, patch and replace refuse a missing file
or one uploaded for a different field. A file's bytes never change. Anyone
with the download link can read the file.

| Call                                                  | Where                   | Result                                                                  |
| ----------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `upload("table.field", { path?, name? })`             | Mutation, action        | `{ url }` with a short-lived upload path                                |
| `get(id)`, `byPath(path)`                             | Query, mutation, action | File record or `null`                                                   |
| `list({ prefix? })`                                   | Query, mutation, action | Files in path order, with unnamed files last when no prefix is supplied |
| `url(id)`                                             | Query, mutation, action | Download link or `null`                                                 |
| `delete(id)`                                          | Mutation                | Removes the file when the mutation commits                              |
| `bytes(id)`, `text(id)`                               | Action                  | `Uint8Array` or UTF-8 string                                            |
| `store(data, "table.field", { path?, name?, type? })` | Action                  | Stores a `Uint8Array` or string and returns its file ID                 |

Here, action means a server action or HTTP action. An action running on a
Runner cannot use these content methods. `store` applies the field's size and
type rules and refuses a path already taken by the plugin. It uses the
declared `type` when it cannot identify the type from the bytes. `text` and
`bytes` fail if the file does not exist in the calling plugin. All three
content methods have a 32 MiB limit. Use the upload URL and download link for
bigger files.

```ts
const id = await ctx.storage.store("month,total\n2026-11,42", "reports.file", {
  path: "reports/2026-11.csv",
  name: "2026-11.csv",
  type: "text/csv",
});
const text = await ctx.storage.text(id);
```

A file record has `id`, `size`, `type`, `name`, `path`, `sha256`, `field`, and
`createdAt`. Both `name` and `path` may be `null`. Reads see only the calling
plugin's files, and subscribed queries update when their files change.
The download link uses the public server origin when known, otherwise it starts
with `/storage/files/`. The upload URL always starts with `/storage/uploads/`.

### Indexes

Declare indexes on tables before loading the plugin:

```ts
const schema = defineSchema({
  notes: defineTable({ owner: v.string(), text: v.string(), created: v.number() })
    .index("by_owner_created", ["owner", "created"])
    .unique("by_owner_text", ["owner", "text"]),
});
const { query } = createFunctions(schema);
const recent = query({
  args: { owner: v.string(), since: v.number() },
  handler: (ctx, { owner, since }) =>
    ctx.db
      .query("notes")
      .withIndex("by_owner_created", (q) => q.eq("owner", owner).gt("created", since))
      .order("desc")
      .take(20),
});
```

Index names and indexed fields must match `[A-Za-z_][A-Za-z0-9_]*`. Fields must
be declared top-level fields, nonempty and distinct; names are unique per table.
Table builders are immutable, so keep the returned value when adding an index.
Schema-bound queries check index names, field order and value types in TypeScript
and validate the range builder at runtime. Equalities consume leading index
fields in order. A range constrains the next field and ends the equality chain;
it may have one lower (`gt`/`gte`) and one upper (`lt`/`lte`) bound on that same
field. The callback can be omitted to scan the entire index. Indexed queries
cannot combine with `where`. Ordering follows index fields then ID; the default
is ascending. Indexed scans have the native `u32::MAX` row ceiling. Live indexed
queries conservatively invalidate whenever their table changes.

The loader installs ordinary and unique indexes in the plugin's data space.
Unique violations reject the host operation with the index name and abort the
invocation even if caught in JS. Reloading identical definitions is a no-op.
The server fills new and changed indexes from existing rows and removes indexes
that are no longer declared. Rows are preserved. If existing rows violate a new
unique index, the server reports the index and conflicting value. A failed reload keeps
the old version installed. At startup the server skips the affected plugin and
plugins that require it.

Limits, checked at declaration and again by the server at load: 256 tables per
plugin, 32 indexes per table, 16 fields per index, 64 characters per table or
index name.
General field descriptions provide types and metadata. Typed refs are checked
on persisted writes; general field validation and schema migrations remain deferred.

## Actions

`action({...})` (also returned by `createFunctions`) runs separately from
queries and mutations. See [Plugin process and action process](#plugin-process-and-action-process)
for action process budgets. Actions keep the real clock and randomness. They
have no `ctx.db`: each `ctx.runQuery` or `ctx.runMutation`
call rejoins the serialized coordinator and owns its own transaction. The action
itself is never retried; external effects and earlier mutations remain after a
later failure. Queries and mutations cannot call actions or fetch.

```ts
import type {} from "@tokamaq/sdk/web";
import { action } from "@tokamaq/sdk";
import { api } from "./_generated/api";

export const sync = action({
  handler: async (ctx) => {
    const response = await fetch("https://example.com/data");
    if (!response.ok) throw new Error(`Upstream returned ${response.status}`);
    return ctx.runMutation(api.records.save, { value: await response.json() });
  },
});
// From a client: await client.action(api.jobs.sync, {});
```

Declare `permissions: ['net:example.com']` in the plugin definition. Grants use
the canonical URL hostname, omit the port, and are checked on every request and
redirect. Legacy bundles receive no network grants. Nested cross-plugin calls
check declared dependencies and exports. Reload cancels old-generation actions, and explicit
server shutdown cancels busy JS, pending timers and HTTP I/O. Disconnect alone
does not retract an accepted action; its outcome can be unknown.

The optional **type-only** `@tokamaq/sdk/web` entry supplies standard web
authoring declarations for action code and browser-targeted dependencies. It
installs no globals and does not alter the SDK's ES2022-only source checker.
Only the runtime subset in [WEB_APIS.md](../engine/WEB_APIS.md) is implemented.
The AI SDK's published declarations additionally reference Node HTTP/Buffer and
JSON Schema types: consumers can install `@types/node` and `@types/json-schema`
as build-only dependencies, with a type-reference to Node declarations. These
types do not add a Node runtime; bundle with the browser target.

Generated `api.*` references infer the action kind and argument/result types.
Both bundled transports implement the `action` wire request. The optional
`ClientTransport.action` preserves existing custom transports; `client.action`
throws clearly when a custom transport has not implemented it.

### Choose where an action runs

An action without an `on` setting runs beside the server in its action process.
Set `on: "caller"` to run it in the caller's desktop Runner. It can use
`ctx.proc`, Runner Node modules such as `node:fs/promises` and `node:path`,
and the program scopes and cancellation controls below.
The Runner needs the matching plugin build installed. Use a literal
`on: "caller"` or `on: "server"` in a definition so the builder can place its
imports. Queries and mutations still run on the workspace server.

```ts
import { action, isFailure, v } from "@tokamaq/sdk";
import { api } from "./_generated/api";

export const collect = action({
  on: "caller",
  args: { cwd: v.string() },
  handler: async (ctx, { cwd }) => {
    const git = ctx.proc(["git", "status", "--short"], { cwd });
    for await (const text of git.stdout) await ctx.runMutation(api.records.save, { text });
    return await git.exited;
  },
});

// From a window connected to a Runner:
const result = await client.action(api.jobs.collect, { cwd });
if (isFailure(result) && result.kind === "noMachine") {
  // Show "Connect a machine to run this".
}
```

Pass `{ on: "server" }` or `{ on: "caller" }` to `client.action` or
`ctx.runAction` to choose the destination for that call. Pass `{ signal }` to
`client.action` to cancel an action running on the desktop Runner. The
action receives the original identity and call note.

The workspace server chooses the destination. A direct client authenticated
as a person on an embedded Runner's machine uses that Runner, including for
nested actions. A [Runner connected to a shared server](../runner/README.md#connect-a-headless-runner-to-a-shared-server)
receives `"caller"` actions for the exact device in the original call note,
including nested actions from that device. The desktop app automatically
connects its Runner using the window's device key on the active
joined server. Caller actions wait briefly for the Runner to register before
asking the user to retry, while server actions can proceed. A desktop without
automatic attachment can still forward work to its local Runner through the
public-only window route. A browser without a Runner for its device gets
`noMachine`.

Install the full Runner build of each served plugin in the remote Runner's
`--plugins` directory after every update. Missing or mismatched builds return
`runnerArtifactMismatch`; automatic delivery is separate work. In a caller
action on a connected Runner, `ctx.env` comes from the Runner's environment.

#### Run actions on a sandbox machine

The machine management API is available under `@tokamaq/sdk/unstable` and may
change.

Connect a sandbox Runner using
[`--server` and `--key-file`](../runner/README.md#connect-a-headless-runner-to-a-shared-server).
Target a known machine id when calling an action:

```ts
// Inside a server action:
await ctx.runAction(api.jobs.collect, { cwd }, { on: machineId });
// From the owning plugin's window:
await client.action(api.jobs.collect, { cwd }, { on: machineId });
```

Set `TOKAMAQ_PUBLIC_URL` on the server to its reachable HTTP(S) origin, for
example `https://workspace.example.com`. `ctx.server.url()` returns `null` if
it is unset. Use HTTPS for a Runner outside loopback.

`MachineId` is a branded string. Supply a machine id in per-call options for
dynamic placement. For a fixed default in an action declaration, use a
literal such as `on: "device:example" as MachineId`
with an actual issued id. The action has the Runner capabilities described
above. The original caller and call note reach the action, including the
thread, and queries and mutations still execute on the server.

Only actions owned by a machine's plugin may run on it. A machine bound to
a member accepts only calls whose original call note identifies that member.
For thread turns, read the saved machine id and pass it as `{ on: id }`.
A person's device is available only to calls started by that person.

Only the owning plugin's server code can dispatch its own actions to an
unbound machine using `ctx.runAction`. If a server action accepts a machine id
from a window, check `ctx.auth` and the plugin's records before passing it through.

Unknown, removed and unauthorized ids all return `machineForbidden`.
An authorized machine without a Runner returns `machineOffline` immediately.
If its Runner disconnects or its key is removed during an action, that action
returns `machineLost`. Calls are never queued or replayed.

Machine management can also return `machineLimit` when the plugin already has
100 active machines, `machineForbidden` for an unauthorized machine or for a
machine bound to a member who cannot be found, and `machineOffline` if waiting
for a connection times out. Uninstalling a plugin revokes its machine keys.

A per-call override can move a server action to a Runner, where machine
management and `ctx.server.url()` fail with the typed `serverOnly` error.

`ctx.proc` starts an executable directly. Its `stdout` and `stderr` yield
one line at a time. Use `write` and `closeInput` for stdin and `stop` to send
a signal. The invocation stays alive until the handler settles. To cancel
from the window, pass `{ signal }` to `client.action`; the plugin process stops programs
still running for that invocation. Use `node:fs/promises` for local files.

**Await the programs you need finished before returning.** Any
call (including a routed contract method) can return while its unawaited
programs are still being reaped. These programs still count toward the host's
256-program limit. On macOS and Linux, normal cleanup sends TERM and gives a
live process group up to two seconds before sending KILL. On Windows, cleanup
closes the program's job and stops its process tree immediately.

Use `ctx.withPrograms(async (forceStop, scoped) => { … })` to group programs
started through `scoped.proc` and providers selected with `scoped`. Calling
`forceStop()` ends those process trees without cancelling the invocation
or its other programs. `withPrograms` can return while the scope
is still being reaped. On macOS and Linux, force stop sends KILL immediately,
including to groups already in their TERM grace. Use `contract.list(ctx)` or `contract.get(id, ctx)` in
actions so the lookup follows the caller across awaits.
Queries and mutations still use `contract.list()` and `contract.get(id)`.

Caller actions have no database context. Use `ctx.runQuery`,
`ctx.runMutation`, or `ctx.runAction` to call the connected server. Use public
`api` references when the window forwards calls to the Runner.

Declare a Runner contract with `contract<T>("name", { on: "caller" })`.
Providers can implement its methods with `action({ on: "caller", handler })`. Methods run inside the Runner with live input, including
callbacks, signals, and channels.

All Runner routes support local contracts and their channels. When the
window forwards work, it uses the public client API, so private function
calls and server contract discovery return `runnerCapabilityUnavailable`
with `data` set to `"privateFunctions"` or `"serverContracts"`. Those operations
are available to embedded and connected Runners. The window route cannot
invoke private functions or server contracts from a caller action.
On a joined desktop server, the connected Runner is what gives caller actions
and their hook stages access to these operations.

Runner actions use the Runner's program scope and lifetime rules, including
no fixed deadline while the build is current. When the build is retired, the
action has five seconds to settle. If it is still running, the Runner cancels
it and `client.action` rejects. Use `isLocalReloadTimeout(error)` from
`@tokamaq/sdk` to detect this on either Runner route.

A Runner action resolves `ctx.env` grants from its installation on that machine.
A call returns the typed failure `{ failed: true, kind: "noMachine", data: null }` when it needs a Runner
and has none, or when it requests a file or program from the server action
process. This includes calls to stubbed modules such as `node:path`,
`node:os`, `node:crypto`, `node:url`, and `node:fs/promises`. Use their
bindings inside the handler so the server bundle can load independently.

## HTTP actions

Export an `httpAction` from the plugin's server part to answer requests from
programs outside Tokamaq. Its path is relative to `/plugins/<plugin-id>`.

```ts
import type {} from "@tokamaq/sdk/web";
import { httpAction } from "@tokamaq/sdk";

export const proxy = httpAction({
  path: "/:profile/*",
  handler: async (ctx, request) => {
    if (!checkKey(request.headers.get("x-api-key"))) {
      return new Response(null, { status: 401 });
    }
    const target = upstreamUrl(ctx.params.profile, ctx.params["*"]);
    return fetch(target, { signal: request.signal });
  },
});
```

For example, `POST /plugins/my-proxy/ACME/v1/messages?format=sse` sets
`ctx.path` to `/ACME/v1/messages`, with `ctx.params.profile` equal to `ACME`
and `ctx.params["*"]` equal to `v1/messages`. Use a literal path; `:name`
captures one segment and a final `*` captures the remainder. Literal segments
take precedence over parameters, and parameters over the wildcard.
The core routes `/plugins/<id>/<revision>/assets/<name...>` and
`/plugins/<id>/reload` take precedence over HTTP actions. Dot segments,
including percent-encoded dots, and encoded slash or backslash are rejected.
With no [caller grant](#caller-grants-for-http-actions), the request is anonymous.
Functions called through the handler receive no member or device. Check the
request in the handler before doing work on anonymous routes.
`OPTIONS` reaches the handler; the plugin is responsible for CORS answers.

`ctx.serverUrl` is the bound loopback origin in the Runner. Set
`TOKAMAQ_PUBLIC_URL` to the CLI-reachable origin in the Server. If it is unset,
the Server logs a startup warning and reading `ctx.serverUrl` throws.
The request's Host header is never used to derive the origin.

Use `ctx.runQuery(ref, args)`, `ctx.runMutation(ref, args)`, and
`ctx.runAction(ref, args)` with the same typed references as a server action.
The handler can call its own plugin's `_generated/api`, `_generated/internal`,
and `_generated/plugin` functions. Each call starts at depth zero; calls made
from those functions increase depth as usual. The handler has no `ctx.db`;
each query or mutation runs in its own transaction. `ctx.runAction` accepts the
usual optional placement argument. An anonymous request returns `noMachine`
when the placement needs the member's Runner.

Use `await ctx.env("NAME")` to read a value from the server environment or the
installation's `.env.local`. Declare `env:NAME` in the plugin's permissions.
An unset value returns `null`; an undeclared name rejects.

The `Request` provides the method, URL (including query), headers and body
using the same [web API subset](../engine/WEB_APIS.md) as `fetch`. Uploads are
buffered up to 32 MiB and must finish within 30 seconds. The server gives
request headers 10 seconds. It removes Host, Content-Length and hop-by-hop
headers before handing the request to the plugin. The original Host is
available as `ctx.originalHost` and is untrusted. Duplicate headers are joined
by the web Headers implementation; the server drops response `Set-Cookie`.

Outbound requests require the usual `net:<hostname>` permission. Each
outbound `fetch` from a fresh host performs its own DNS lookup and, for HTTPS,
TLS handshake. Return the upstream `Response` directly to stream its body
with backpressure.

HTTP actions run in a separate plugin host process per request on macOS and
Linux. `TOKAMAQ_HTTP_PLUGIN_SLOTS` (default 32) and
`TOKAMAQ_HTTP_TOTAL_SLOTS` (default 96) cap concurrent hosts. After reading the
upload, the server waits up to 250 ms for a slot and replies with
`503 Retry-After: 1` if none becomes available. The time to response headers
is bounded by `TOKAMAQ_HTTP_FIRST_HEADERS_MS` (default 300000); the normal action
wall deadline does not apply to the response stream. On disconnect or server
shutdown, the host aborts `request.signal` and has up to 500 ms for cleanup
before it is killed. A disconnect does not roll back a mutation that already
started. The HTTP route itself has no generated function reference and cannot
be hooked, exported to windows, or provided as a contract method.

### Discover and call public functions

Add `description` to a query, mutation, or action definition to publish a
short description in its metadata. The limit is 1,024 UTF-8 bytes.

Declare `functions:list` or `functions:call` in the plugin manifest's
`permissions`, depending on what the plugin needs. The two permissions are
granted independently at installation. They work in queries, mutations,
server actions, caller actions, and HTTP actions.

```ts
const functions = await ctx.functions.list();
const result = await ctx.functions.call("notes/items:read", { id });
```

`list()` returns the public functions that installed plugins make callable
from windows. Each entry has a qualified `name`, `kind`, an `args` validator
description, `visibility: "public"`, optional `description`, and `on` for
actions. Internal, plugin-only, and maintenance functions are excluded.
`call()` accepts the qualified name and JSON arguments and returns a JSON
result. It requires a signed-in member and preserves the member, device,
thread, and normal nested call limits. It uses the declared action placement.
A query can call only queries. A mutation can call queries and mutations in
its transaction. Calling from an action starts a separate transaction for
each query or mutation. These permissions do not extend typed plugin
references or change their dependency rules.

### Caller grants for HTTP actions

Declare `caller-grants:manage` in the plugin manifest. A signed-in action
(including a caller action) can use `await ctx.callerGrant.mint(ttlMs)` to get
an opaque `CallerGrant`. Queries and mutations cannot manage grants. An HTTP action cannot mint grants;
it can revoke only the grant presented on its own request. Choose a lifetime of 1 millisecond to 6 hours. Pass it
as the `Tokamaq-Caller-Grant` HTTP header to one of the minting plugin's
HTTP actions. The host consumes the header before the handler receives the
request and supplies the original member, device, and thread to its nested
calls, including `ctx.functions.call()` and caller actions. A grant minted
without a thread stays threadless. Rebuild an older caller action before
passing it a typed thread argument under a threadless grant.

```ts
const grant = await ctx.callerGrant.mint(60_000);
// Pass this header to the program making the request. Treat it as a secret.
const headers = { "Tokamaq-Caller-Grant": grant };
// When the program no longer needs it:
await ctx.callerGrant.revoke(grant);
```

Only the same plugin acting for the minting member and device can revoke the
grant. An expired, revoked, malformed, or foreign grant returns HTTP 401.
A change to the member's role, member removal, device or session revocation,
plugin reload or removal, and a server restart invalidate affected grants.
Running actions must still present valid grant authority for each new nested
call. The embedded desktop Runner can mint grants; a Runner connected to a
hosted Server cannot mint directly. On a hosted Server with an HTTPS public
URL, mint from a signed-in server action instead. Treat grants as secrets: do not log them
or expose them to the window.

## Internal functions and expected failures

Use `internalQuery`, `internalMutation` or `internalAction` for a function only
your plugin's server code can call. The same builders are available from
`createFunctions(schema)`. Import its reference from `_generated/internal`.
Queries can run nested queries; mutations can run nested queries and mutations
within the same transaction. Actions can also call `ctx.runAction`.

```ts
import { action, fail, internalQuery, v } from "@tokamaq/sdk";
import { internal } from "./_generated/internal";

export const checkTitle = internalQuery({
  args: { title: v.string() },
  handler: (_, { title }) => (title.length > 200 ? fail("TooLong", { max: 200 }) : { title }),
});

export const previewTitle = action({
  args: { title: v.string() },
  handler: (ctx, args) => ctx.runQuery(internal.titles.checkTitle, args),
});
```

The action's caller receives the inferred result. For an object success like
`{ title }`, `if (result.failed && result.kind === "TooLong")` narrows to the
failure and makes `result.data.max` a number. Use `isFailure(result)` from
`@tokamaq/sdk` to distinguish failures from any success, including a string or
`null`. A mutation that returns `fail` rolls back its writes and still returns
the typed failure. If a nested `ctx.runMutation` returns `fail`, only that
callee's writes roll back. The caller can handle it and commit its own writes,
or return the failure to roll back the caller's writes too. Actions are not
transactional: returning `fail` from an action does not undo mutations it
already called. Throw for unexpected errors.

## Build and consume typed references

From the workspace, with a feature folder path relative to the workspace root:

```sh
moon run sdk:check
moon run sdk:build
moon run sdk:bundle -- packages/server/demo/feature
```

The bundle task writes:

- `FEATURE/dist/bundle.js`: one self-contained ESM module.
- `FEATURE/dist/bundle.js.map`: linked source map with source contents.
- `FEATURE/dist/transactions.js` and its map: the companion for the QuickJS action process.
  It contains queries, mutations and inspection metadata.
- `FEATURE/_generated/api.ts`: typed public references.
- `FEATURE/_generated/internal.ts`: references for the plugin's server code.

Discovery includes `.ts` modules recursively, excluding `schema.ts`, declarations,
`.test.ts`/`.spec.ts`, `tests/`, `dist/`, `node_modules/` and paths beginning with
`_` or `.`. Imported helpers in excluded folders still bundle normally; they are
not independent function modules. Use a backend-only feature folder. Module
path collisions (`a.ts` with `a/b.ts`) fail rather than produce ambiguous APIs.
Generated references need feature source types available to the type checker;
they do not import server code at runtime. Commit both files and regenerate
them when functions change.

The bundle checker inherits the feature's resolution options unchanged, including
`paths` aliases inherited from another config (relative to the declaring config).
With the default workspace config, use extensionless TypeScript imports such as
`./schema`, not `./schema.ts`; the bundle task does not add a build-only
`allowImportingTsExtensions` opt-in. If a feature explicitly opts in or uses
aliases, consumers of its generated API must share those compiler settings,
because checking the references also checks the backend source types.

```ts
import { TokamaqClient } from "@tokamaq/sdk";
import { api } from "./_generated/api";
const client = new TokamaqClient(transport); // see concrete transports below
const rows = await client.query(api.notes.list, { done: false });
const id = await client.mutation(api.notes.add, { text: "Read this" });
const stop = client.subscribe(api.notes.list, { done: false }, (event) => {
  // event is { value: typeof rows } | { error: Error }
});
stop();
```

`ClientTransport` owns connections, initial subscription delivery, ordering and
errors. The SDK snapshots arguments, checks JSON values, preserves inferred
argument/result types, and suppresses events after an idempotent unsubscribe.
An observer throwing during synchronous initial delivery deactivates the listener;
the SDK captures and calls the transport disposer before rethrowing that error.
If the transport's registration itself throws, the transport owns cleanup because
it has not returned a disposer. There is no reconnect/retry.

### Concrete transports (TKM-7)

```ts
import { TokamaqClient, InProcessTransport, WebSocketTransport } from "@tokamaq/sdk";
// Native host owns a server Session and implements MessageConnection: send a
// generated Request through Tower, feed its ordered Event stream to listen,
// and drop Session when close/dispose runs. No port is opened.
const embedded = new TokamaqClient(new InProcessTransport(nativeConnection));
// Browser/Bun caller creates and awaits OPEN on a WebSocket itself. The SDK
// receives this structural capability rather than importing environment globals.
const remoteTransport = new WebSocketTransport(openSocket);
const remote = new TokamaqClient(remoteTransport);
// All query/mutation/subscribe application code is identical for embedded/remote.
remoteTransport.close();
```

`Request` and `Event` are generated from `packages/server/src/protocol.rs` with `ts-rs`;
never edit `src/protocol.ts` manually. Regenerate/check from workspace root:

```sh
cargo run --locked -p server --features protocol-codegen --bin export-protocol
cargo run --locked -p server --features protocol-codegen --bin export-protocol -- --check
```

The WebSocket route is `/ws` on the headless runner's **loopback** listen address.
It preserves one stream for updates and call replies. Outstanding calls and
subscriptions are bounded at 128 each; safe-integer IDs are never reused.
Protocol/frame/admission/queue failures close the connection, reject all calls,
and report errors to subscriptions. A closed stream can hide a committed
mutation: never automatically retry it. Unsubscribe is idempotent; late events
are ignored. A throwing async observer is isolated so it cannot strand the
mutation reply behind its update; observers should handle their own failures.
There is no socket-open buffering, auth, TLS, reconnect or multiuser support.
Do not expose the POC publicly. See `packages/server/demo` for the two-client live demo.

## Native host integration contract

`packages/sdk/src/host.ts` is the single source for operation names and argument/result
shapes (`HostOperations`). Runtime serialization happens at the native boundary,
not through a second JSON-string envelope. The bundle exports:

- `schema`: the schema definition, or null when there is no `schema.ts`.
- `functions`: a registry keyed by `module/path:export`. Definitions expose
  `kind`, serializable `args`, and a validated `invoke`; handlers remain closed
  over, with no unchecked public handler entry point.
- `metadata`: `{ name, kind, args }[]`, inspectable without a host. `args` is a
  `ValidatorDescription`; reading metadata does not execute handlers.
- `invoke({ name, args }, host) -> Promise<JsonValue>`: dispatches through the
  same argument validator for every function. Unknown names reject. A void
  handler result becomes null, including async void; all other results must be
  JSON values. Errors reject rather than pretending to be successful data.

`host.op(name, payload)` accepts and returns plain JSON values, synchronously or
asynchronously. Bind this capability to one invocation: the native host owns
call lifetime, query read-only enforcement, transactions and commit/change
notifications. The SDK does not implement those host responsibilities.

### Record/value policy

- IDs are branded strings serialized as `table:key`. Table names match
  `[A-Za-z][A-Za-z0-9_]*`; opaque keys match `[A-Za-z0-9_-]+`. This is deliberately
  narrower than SurrealDB's full record-ID grammar; no SQL parser is in the SDK.
- Stored documents have host-owned `_id` and `_creationTime`, where the latter is
  a finite number of milliseconds since the Unix epoch. Patch/replace preserve
  both fields; authors cannot supply them in writes.
- Values are null, booleans, strings, finite numbers, dense arrays and plain
  string-keyed objects. No Date, bigint, undefined, functions, symbols, accessors,
  non-enumerable data or cycles. IDs used as fields are JSON strings, not an
  implicit SurrealDB record-link codec. Optional means an absent object key.
- Patch shallow-merges supplied keys; replace replaces user fields. There is no
  delete-field sentinel. Missing patch/replace is an error; missing get returns
  null and missing delete succeeds with null.
- All equality conditions are ANDed. Equality is structural JSON equality with
  object key order ignored. Fields are top-level literal names, not dotted paths
  or expressions. Missing fields do not equal null. Ordering is by
  `(_creationTime, _id)`, both in the requested direction; ID ties use lexical
  ASCII ordering. `limit: null` means collect all; zero means no rows.

## Why these build tools

Verified with Firecrawl docs, opensrc source retrieval, npm metadata and local
Bun 1.4.4 probes (2026-11-06):

- [Bun.Transpiler.scan](https://bun.com/docs/runtime/transpiler#scan) parses
  imports/exports without executing modules. Namespace registration plus mapped
  TS types recognizes definitions, including aliases and reexports; no
  hand-written parser or fragile initializer-pattern matching is needed.
- [Bun.build](https://bun.com/docs/bundler) provides ESM, one-file bundling,
  linked source maps and plugins. `allowUnresolved: []` rejects even opaque
  dynamic imports (verified against the pinned version's `bun-types/bun.d.ts`
  and a failing local probe); the final output must also have no imports.
- [Bun's native checker](https://bun.com/docs/runtime/check) already ships in
  1.4.4. No TypeScript/tsgo package is needed. `sdk:check` checks `src/` separately
  against `lib: ES2022`, `types: []` before checking the package/tests. This stops
  a future bun:test import from granting runtime code Bun/Node/browser globals.
  The native checker's `--listFilesOnly` graph also guards type-only imports and
  triple-slash references: dependencies must be inside `src/` or in the exact
  ES2022 library set obtained from an isolated compiler invocation. Extra ambient
  libraries (including DOM) and external declaration files are rejected.
- [Rolldown 1.3.0](https://rolldown.rs/guide/getting-started#using-the-api), released
  2026-11-05: `rolldown({ input, platform: 'neutral' }).generate({ format: 'esm',
  sourcemap: true, codeSplitting: false })` is a maintained alternative. npm
  reports 981,872 unpacked bytes plus 18,524,990 bytes for the macOS arm64 binding.
- [oxc-parser 0.157.0](https://oxc.rs/docs/guide/usage/parser), released 2026-11-02:
  `parseSync(filename, source)` exposes ESTree and ESM information; npm reports
  2,964,029 unpacked bytes plus a 1,877,726-byte macOS arm64 binding. Both oxc and
  Rolldown were retrieved through opensrc and inspected, but neither is needed
  for this build pipeline. These are package sizes, not native application size.
- [Standard Schema 1.x](https://standardschema.dev/) was evaluated, not accepted:
  its input/output transforms and async validation add a second argument-value
  model outside the requested `v` POC. No adapter dependency is installed.
- Surlvex and Convex 1.49.0 informed the function/validator/reference patterns;
  no implementation was copied. Their deployment, transport and extra function
  APIs are intentionally absent here.

The SDK changes do not link JavaScript bundles into the native binary. Native
size measurements therefore measure the inherited host only; real QuickJS and
SurrealDB integration remains for the host issues and their tests.

## Plugin process and action process

On macOS, Linux and Windows, a plugin process runs caller actions.
The action process runs server actions in `tokamaq-plugin-host`. Queries and mutations run
in the server's engine.

A caller action can import `node:path`, `node:os`, `node:crypto`,
`node:url`, and `node:fs/promises`; an action sent to the server returns `noMachine` if it
uses that module. The build checks imports,
including bare names such as `path`. Unsupported imports such as `node:timers`,
`events`, or `node:path/posix` fail the build. Built-ins reached indirectly,
such as `process.getBuiltinModule`, `import.meta.require`, `process.binding`,
or `globalThis.Bun`, fail at runtime in QuickJS. Use `ctx.proc` in a caller
action to run a separate program when needed.

Caller actions get `process.platform` (`darwin`, `linux` or `win32`), an
empty `process.versions`, and a snapshot in `process.env`. Writing to that
object does not change the environment of later programs. Pass `env` to
`ctx.proc` instead. The local host supplies global timers and fetch. It caps
the heap at 256 MiB by default, allows up to 128 calls and 256 live programs,
and interrupts JavaScript that runs for five seconds without yielding. See the
[host reference](../host/README.md) for filesystem, timers, I/O, and memory limits.

Root local calls also get `ctx.retiring`. It aborts when the window
replaces the plugin's own build. The call can still use its context to settle
work until the old connection closes. Routed provider calls do not
receive this signal.

### Moving files from the local part

A caller action can move files between the Runner's disk and its plugin's
server storage. Both local paths must be absolute.

```ts
const id = await ctx.storage.uploadFile("/repo/.sync/pack-1.pack", "packs.file", {
  path: "threads/t1/pack-1.pack",
});
await ctx.storage.downloadTo(id, "/repo/.sync/pack-1.pack");
```

`uploadFile` enforces the file field's rules and uses the local base name unless
you pass `name`. Both calls resume interrupted transfers with bounded retries.
`downloadTo` writes to a temporary file in the destination's existing folder.
It checks the byte count and SHA-256 against the server record, syncs the file
to disk, and atomically renames it. If it fails, it removes the temporary file
and leaves the destination unchanged.

The local part also has `ctx.storage.get`, `byPath`, `list`, `url`, and `upload`,
scoped to the calling plugin. `uploadFile` and `downloadTo` are available only
in caller actions.

### Server actions

All plugins’ server actions run in one action process. Every action call has its own
QuickJS runtime and starts with fresh module state. Use `ctx.runQuery`,
`ctx.runMutation`, and `ctx.use` for host-mediated data and plugin calls;
`ctx.signal` observes cancellation. There is no `process` or `process.env`;
use `await ctx.env(name)` and declare `env:<name>`. Declare `net:<hostname>`
for every host you fetch from. Actions have the engine's web APIs, including
global timers and [fetch](../engine/WEB_APIS.md). See the host reference for
wall and CPU deadlines. The action process supplies no local file or program
capabilities.

The server runs up to 64 signed-in calls per plugin and 128 total, with no
queue. Anonymous sign-in counts toward the total and has four slots across all
plugins outside the per-plugin limit; a fifth request is refused as busy.

The default QuickJS heap limit is 64 MiB per call. The process-wide worst case
is 128 times that limit (8 GiB by default), if every call fills its heap. The
Linux allocator may keep some freed memory per thread. Every call compiles its
action bundle again, as the server's engine did for default actions. In a
release build on an Apple M4 Pro, 100 sequential calls took 0.569 s with a
trivial bundle and 12.343 s with a 1.30 MB bundle of 9,976 distinct functions
(5.69 and 123.43 ms per call, respectively). Compilation counts toward the
one-second default sign-in budget.

At each startup, the plugin host evaluates each plugin's action bundle once in
a separate process with no permissions, no network and no host operations. A
bundle that needs network access to load fails this check.

Queries, mutations, and the top-level code of modules they import, including
modules shared with actions, still run in the server. Action definitions,
helpers, and imports used only by actions are not loaded by the server. The
server trusts the action process to identify which call owns each host
operation. A memory-safety bug in QuickJS could expose other plugins' network
permissions and in-flight calls in the action process. The server itself does
not run those actions. See [Plugin host](../host/README.md#action-process)
for deadlines, limits, and recovery.

## Web client entries

The main desktop window can offer the system folder picker from a button click.
`@tokamaq/sdk/client` declares the optional `window.tokamaqChooseProjectFolder`
operation. Check that it exists before calling it: it resolves to the selected
absolute local directory path, or `null` on cancel. Browsers and older installers
leave it `undefined`. Choosing a folder does not clone a repository or grant
the plugin new permissions.

`@tokamaq/sdk` keeps the portable transport, function references, and plugin API.
`@tokamaq/sdk/solid` supplies `useQuery`, `ClientContext`, and `useClient` for
Solid 2. Provide the connected client with `<ClientContext value={client}>`.
Reactive query argument changes unsubscribe the old query; owner disposal
unsubscribes the current query.

`@tokamaq/sdk/client` supplies components and their extension actions, window
state, and shortcut and region helpers.
These entries use Solid 2.0.0 and `@solidjs/web` 2.0.0. They do not mount the app,
open sockets, or implement plugin module loading.

`state(initial, { keep: "me" })` loads the signed-in user's saved value once.
Edits show immediately and save after that load succeeds. Use a pure updater
such as `pins.set(previous => [...previous, pin])` to extend a saved value:
the updater may run again against the stored value. Passing a value to `set`
replaces it.

## Component actions

The builder generates a typed `find` function for each plugin's public
client entry. In the add-on, import the owner and export a placement:

```tsx
import { after } from "@tokamaq/sdk/client";
import * as chat from "plugin:chat/client";

export const Cost = after(chat.find("box"), (props) => <small>{props.draft.length} characters</small>);
```

Use `before` and `after` for siblings, `prepend` and `append` for children, and
`hide` to remove an element.

```tsx
import { layer } from "@tokamaq/sdk/client";
import * as chat from "plugin:chat/client";

export const Heading = layer(chat.find("heading"), (_, Original) => (
  <Original>What should we work on?</Original>
));
```

Use `layer(target, (props, Original) => …)` to take over the element.
Render `<Original />` to draw the next layer down, or the owner's element
at the bottom. Pass children to change the contents without changing the
element or its attributes. Put `<Original.Children />` inside `<Original>` to
draw the contents that would appear without this layer: the children supplied
by an outer layer, or the owner's contents with other plugins' `prepend` and
`append`. Draw `Original` and `Original.Children` once at a time. A layer may have two
uses of `Original` in two branches and switch between them: the element is
handed over and stays mounted. If both are drawn at once, only the last one
shows, with a warning.
If no layer draws `Original`, the owner's element is unloaded. While a layer
supplies the contents, the owner's plain tags inside keep their DOM nodes,
but components inside mount again each time the contents change hands, so
their own state starts over. A layer with a
false `when` passes through.
Layers run outermost first by plugin install order, then `order` (default
0), plugin ID, and export name. `before` and `after` stay outside all layers;
`hide` also removes those sibling additions.

Use `attrs(target, (props, current) => values, options?)` to change HTML
attributes on a plain element or props on a component. The callback and
`when` are live and receive the owning render function's props. `current`
contains the owner's values plus earlier actions, sorted by install order,
then `order`, plugin ID, and export name. Class strings are added to existing
classes, including the owner's Solid class objects and arrays. For other
keys, a defined value overrides `current`; omit the key or return `undefined`
to leave it alone. If another add-on already set a key, read `current` for
that key to combine the values and avoid an overwrite warning.

```tsx
import { attrs } from "@tokamaq/sdk/client";
import * as chat from "plugin:chat/client";

export const Busy = attrs(chat.find("article", { in: "Message" }), (props) => ({
  "aria-busy": props.message.status === "streaming",
}));
```

Give `Original` attributes with the same rules: `<Original class="dim" />`
adds a class after `attrs` has run. These attributes only apply if the layers
below draw the owner's element. You can't change identifiers (`id`,
`data-part`, `data-part-ignore`), refs, content as an attribute, event
handlers, or function props. Pass JSX children to `Original` to replace
its contents. Rebuild the owner to publish the attribute types for its
elements.

A placement and its optional live `when` function
receive the owning render function's props, plus `$row.item` and
`$row.index` in a Solid list row. Nested rows expose the enclosing row
as `$row.parent`. Use a literal name. Narrow it with `{ in: "Header" }` or
with literal `type`, `href`, `role`, and `aria` filters, such as
`chat.find("button", { aria: { label: "Stop" } })`. Attribute filters
match only static strings and the typed API offers values for that name.
Use a 1-based `nth` among the remaining matches. Both builds warn when
an add-on finds a plain tag with no static `data-part` or `id` and ask the
owner to add `data-part`. The window keeps the original match on owner updates when possible and follows a unique named
match that has moved. It skips missing or ambiguous targets, and an `nth`
target whose position another element took. See the [builder guide](../build/README.md#extending-a-screen)
for the naming rules.

Use `attach(owner.find("Composer"), TrackComposer, { when })` to run a
component for each mounted instance of the owner's named render function.
It receives live props and can use effects, cleanup, context, and shell
regions such as `Region.Panel`. Returned JSX is evaluated without drawing in
place. Hiding or layering an element inside the function leaves the attachment
running. An attachment stops and cleans up when its instance leaves, `when`
becomes false, or it throws. Failures are warned once per plugin and export.

For `attach`, `find` searches only render functions; placements search only
elements. Use `in` for an enclosing render function and `nth` to pick a
position; attribute filters apply to elements. Attachments start in plugin
install order, then `order`, plugin ID, and export name. Owner updates
recheck the match and warn when an attachment can no longer resolve.

### Plugin alerts

The active view's **Plugin alerts** list reports:

- A search that no longer matches its intended element or render function.
- A layer that omits `Original` and covers another plugin's lower layer,
  inside placement, attributes, or action on a descendant.
- A `hide` that removes another plugin's action on the element or a descendant.
- An addition, layer, attribute callback, attachment, or `when` that throws.
  The alert names the plugin and export; the owner can still render.
- Attribute problems: overwriting another plugin's value without reading
  `current`, setting a forbidden attribute, or targeting an old owner that
  must be rebuilt.

Cover and hide alerts name both plugins and clear when the action no longer
causes the loss. Multiple mounted instances share a single alert. Failures
stay in the list until the failing plugin is removed or reloaded.

## Caller identity

Queries, mutations and actions receive `ctx.auth.user` (`id`, `name`, and
`role`: `owner`, `admin`, or `member`) and `ctx.auth.device` (`id` and
`name`). Nested calls keep the same caller on signed-in requests. Before
sign-in, an `auth.method` action and its nested calls are anonymous:
`ctx.auth` throws, and nested calls can only access private queries and mutations
of that provider. On the QuickJS action process, the short sign-in
time budget includes starting the call's QuickJS runtime and evaluating the bundle.

In a window component, call `auth.me()` during setup. It returns a live object
with `id`, `name`, `role`, and `device`. Read the fields in reactive code so they
update in place. The fields suspend until identity loads.

```tsx
import { auth } from "@tokamaq/sdk/client";
import { Loading } from "@solidjs/web";

function AccountName() {
  const me = auth.me();
  return (
    <Loading fallback="Loading…">
      <span>{me.name}</span>
    </Loading>
  );
}
```

The core provides identity even without any installed plugins. A local
server supplies the owner automatically and uses the computer's name for
the device.

### Call notes

Queries, mutations, and actions receive a read-only
`ctx.call` with `user`, `device`, `depth`, and an optional `threadId`.
Anonymous calls have `null` for `user` and `device`; `ctx.auth` behaves
as before.

A root call starts at depth zero. Each nested call adds one.
A function can call itself or loop through others up to depth 15; going past it
fails with the target plugin and function in the error.
The first call in the chain with a validated
`v.id("threads")` argument whose value is a qualified `chat/threads:…` ID
sets the thread for its descendants. The argument can be inside an object
or array and can have any name. An ordinary string that looks like a thread
ID does not set it. If multiple typed IDs occur in one call, object fields
are visited in key order and arrays in element order.

`threadId` says which thread the caller claims the call is about. It is not an
access check; verify the caller's access before reading or changing that thread.

The Runner preserves the note across routed local contracts and when a
caller action calls a server query, mutation, or action through the window.
The server uses the window's authenticated identity and advances the depth.
A typed thread ID in the caller action's own arguments carries into its
server calls when no earlier call set the thread.

### Membership hooks

Plugins with `depends: ["auth"]` can export a server hook to react when a
shared server adds or removes a member:

```ts
import { onMember } from "@tokamaq/sdk";
import * as auth from "plugin:auth/contracts";

export const cleanup = onMember(auth.memberRemoved, async (ctx, member) => {
  // Use member.id to find data that belongs to the removed member.
});
```

`auth.memberAdded` has the same signature. Hooks run as private mutations
after the membership change takes effect. Use the event's `{ id, name, role }`
to identify the member; there is no caller or device. For a schema-typed
handler, use `provide(auth.memberRemoved, { run: internalMutation(...) })`
with `memberFields` as its arguments and return `null`. Hooks run on currently
loaded plugins; a failed hook is logged and does not undo a membership change.

A sign-in plugin that implements `auth.method.createAccount` must also clean
up the account by `member.id` in `auth.memberRemoved`. If the core cannot save
the member binding, it runs only that provider's cleanup with the unused ID.

## Views in the shell

Export `view({ route, title, icon }, render)` to declare a page. The route is
a literal; the optional title and icon can be literals or `const` strings.
Use one single-colour SVG path in a 24 × 24 box for the icon shown in the rail,
tabs and search. To expose elements, use a `component` inside the page.
Inside a view, `Region.Sidebar`, `Region.Header` and `Region.Panel`
place content in the shell, and `usePageTitle(() => title)` names the page for
its tab and the window title while the view is mounted.

### Quitting with work in progress

When the person quits the desktop app, it asks every check registered with
`onQuit` from `@tokamaq/sdk/client`. A check that answers a blocker makes the
app ask first ("Claude is still working in 1 thread · Stop and quit ·
Cancel"); Stop and quit runs each blocker's `stop` before the app closes. A
check that throws or takes over 2 seconds blocks nothing. The app reads the
answers with `quitBlockers()`.

```ts
import { onQuit } from "@tokamaq/sdk/client";
const remove = onQuit(async () => {
  const turns = await running();
  return turns.length ? { message: "Claude is still working in 1 thread", stop: stopAll } : undefined;
});
```

`within(promise, ms)` from `@tokamaq/sdk` waits at most `ms` and resolves
`TIMED_OUT` when the time is up (window and local code; server functions have no timers).

### Typed references to another plugin's rows

Declare the owner in `depends` in `plugin.ts`. Import its table handles from
`plugin:<id>/tables` and use `v.ref` on a top-level field in your own schema:

```ts
import { defineSchema, defineTable, v } from "@tokamaq/sdk";
import * as chat from "plugin:chat/tables";

export default defineSchema({
  threadProfiles: defineTable({
    thread: v.ref(chat.tables.threads),
    profile: v.string(),
  }).unique("by_thread", ["thread"]),
});
```

The field has type `Id<"chat.threads">`. The builder copies the owner's table
types into `.tokamaq/types/` and refreshes the copy each time you build.
Use `TableDocument<typeof chat.tables.threads>` for the owner's document type.
You can use the same validator for function arguments. The ref works with an
index like any other field and may be optional with `v.optional`.

A ref does not give `ctx.db` access to the owner's table. To read a referenced
row, call the owner's public query. Saving a ref requires an existing row in
the declared table. Deleting that row automatically deletes all rows that
reference it as part of the same save. If the save rolls back, all rows remain.

Adding a ref or changing its target does not check existing values. Rows of a
removed plugin keep their refs, but those refs do not cascade until the plugin
is installed again. Importing `plugin:owner/tables` anywhere in your plugin
switches that owner's generated API types to qualified IDs for your whole
plugin, so you can pass those IDs directly between refs and public functions.

### Typed contracts between plugins

Define a contract in `src/contracts.ts`. The defining plugin can discover and
choose providers without depending on them:

```ts
import { contract } from "@tokamaq/sdk";

export const agent = contract<{
  id: string;
  name: string;
  start: (run: { report(text: string): void }) => Promise<void>;
}>("agent", { on: "caller" });
```

A provider declares the defining plugin in `depends` or `optional` in
`plugin.ts`. Export the registration from any function source file:

```ts
import { provide } from "@tokamaq/sdk";
import { agent } from "plugin:ai/contracts";

export default provide(agent, {
  id: "example",
  name: "Example",
  start: async (run) => {
    run.report("Started");
  },
});
```

In a caller action or server action belonging to the defining plugin, pass
the handler's `ctx`: call `await agent.list(ctx)`, `await agent.get(id, ctx)`
(returns `undefined` when absent), or `await agent.get(id, ctx).start(run)`
for a required method. Queries and mutations leave `ctx` out. Use the awaited
provider to read data or check optional methods. Lookups use the current
catalog. An explicit
implementation `id` is the selection key; otherwise the plugin id is used.

Declare a Runner contract with `{ on: "caller" }` and call it from a caller
action. The Runner routes every call
to the provider's process, reusing the caller's host when the provider is the
same plugin. Lookups read provider data
and available method names from that process. Keep the fields static for a
build; the caller can reuse them after a process restarts. Arguments and
results must be plain JSON. A value JSON would change or lose fails with the
contract and method name. Size and nesting limits apply, and a void result
becomes `null` across processes.

Pass `{ signal }` to a local contract lookup to cancel its pending routed
calls without ending the caller's invocation. A method that accepts one object
can also take that same signal as `input.signal`. QuickJS sends only the other
fields and assigns the provider invocation's signal to `input.signal` before
calling the regular `action({ on: "caller", handler })` definition. If the live input uses a different signal than the
routed call, use `inputSignal` to identify the value to keep off the wire.
A provider can use `{ unavailable: "…" }` in
`provide()` to supply a notice for the lookup's `onUnavailable` callback even
when its process cannot start; errors thrown by the handler still reject.

The builder marks caller contracts as plain data in the manifest, and QuickJS
checks that marker before routing a provider call.

Turn hook authors declare a regular `action({ on: "caller", handler })` and read
`turn.signal`. The SDK attaches the hook invocation's signal
as described above. Stop cancels the before hook; after hooks run together
under one deadline and are also cancelled if the turn is lost. Code stores
the before snapshot under a Git ref scoped to the thread and turn ID, so a
replacement Code process can pair it with the after snapshot.

Use `action({ on: "caller", handler: (ctx, run: Run) => ... })` when a method needs local context
such as `ctx.proc`. Declare it as a private constant and pass it to `provide`.
All local methods receive the calling member and device in their context. A
matching provider build must be installed on the client.

The `ai` agent contract uses the author's `start(ctx, run)` API. The provider SDK builds the `Run` in the agent's plugin process.
`run.text` and other reports are batched, `run.ask` waits for the sender's
answer, and `run.onSteer` and `run.onStop` register handlers in that host.
CLI programs opened by the agent's `ctx.proc` belong to the turn and are
reaped on force stop or when its manager's call is cancelled. While the
manager settles a turn, Force stop can also kill groups left by a completed
`start`. Await the CLI's exit before returning from `start` if the next turn
needs a session file the CLI is still writing. Agent authors
do not implement the message transport.

`Run.launchSettings`, when present, holds the environment, arguments, and
optional OpenAI-compatible Responses provider (`{ baseUrl, keyEnv, key }`) for
that start. Only one hook may supply the provider. Its values stay in the
caller; don't log or report them. The
caller-only `withAgentLaunch` helper from `@tokamaq/sdk/agent-launch` gives
Claude or Codex a private CLI home under the Runner's data folder. It is
shared only by turns of the same thread, agent, and set of contributing
plugins, even when the hook values change. The Runner that deletes the thread
cleans up its homes. The helper removes inherited CLI-specific environment
variables before adding the hook's variables. Providers still load project
settings, check the CLI version in the isolated environment, and wait for it
to finish writing its session. Claude requires an explicit Anthropic key or
token; Codex uses file storage for credentials. Hook arguments come before
Tokamaq's flags and cannot override them. AI redacts launch values from errors.

The adapter in `packages/sdk/worker/contracts.ts` special-cases
`owner === "ai" && name === "agent" && method === "start"` to build that
`Run`. The Runner's linked call transport is general and does not inspect
agent messages. The start carries a protocol version so an old ai bundle
and a host with a different wire format fail with a version error. Reports
are validated as a batch and acknowledged in order before the agent returns
its final result. The 1008 KiB start payload keeps the full prompt and drops
the oldest history as needed. A message that cannot fit even without history
fails once, including when it is at the head of the queue.

QuickJS allows up to 64 concurrent turns per Runner and up to 32 on an
individual agent host, within the 128 invocation slots per host. The Runner
enforces both limits. Reports and questions wait for space in bounded queues.
The adapter merges consecutive text or thinking deltas and replaces unsent
tasks, plan, and usage snapshots. It sends batches below 640 KiB and allows
768 KiB per turn (JSON bytes plus 64 bytes per buffered event, including the
batch awaiting acknowledgement). At 32 turns that accounts for 24 MiB of
reports per host. The reporting API stays synchronous; if coalescing cannot
keep the buffer below its limit, only that turn fails with “The agent produced
output faster than it could be saved.”

If Force stop cannot drain
reports within 750 ms, the host can still kill the invocation's programs
without running JavaScript. A stuck realm may subsequently be reset by the
watchdog, which also ends its other invocations.

A server contract runs on the server by default. For each
method provide a server function definition such as `internalAction` or
`internalQuery`; calls obey the usual kind rules and cross the server function
boundary as JSON. Data fields are JSON, and the implementation uses an object
literal so the build can register its methods.

An optional provider still builds and runs without the defining plugin
installed. The compiler only needs its public contract types. If the defining
plugin's source is unavailable, check in an exact copy of its public contract
declaration at `contracts/<id>.ts` in the provider. That copy supplies types
and a contract key. The implementation stays inactive until the owner is in
the installed catalog. For a local contract, the client skips an incompatible
provider individually; the ai agent list shows the provider as unavailable.
For a server contract, the server refuses a mismatched declaration hash.

For a direct server-to-server export, wrap a query, mutation or action in
`pluginOnly(...)` and re-export it from `src/server/api.ts` as usual.
Dependents can import the reference from `plugin:<id>/server`. Within the
defining plugin, use the generated `_generated/plugin.ts` references. These
functions are excluded from the window API, local-to-server transport and
subscriptions. `internal*` remains private to its own plugin.

## Hook another plugin's function

A hook on an `on: "caller"` action runs on the caller's own machine and is
advisory there: a modified client can skip it. Enforce rules with a query or
mutation hook, which runs on the server.

Export a hook from a server module and target a query, mutation, or action
in another plugin. Installing your plugin registers the hook automatically.
Public and plugin-only references come from `plugin:<id>/server`; the same
module's `internal` namespace provides typed references such as
`team.internal.users.saveHidden`. An internal hook runs when the owner calls
the function. The reference does not let other plugins call it or make it
visible to the window. You cannot hook an `httpAction`.

```ts
import { createHook, fail } from "@tokamaq/sdk";
import * as team from "plugin:team/server";
import schema from "./schema";

const hook = createHook(schema); // use the SDK's `hook` directly if no schema is needed

export const moderateUsers = hook(team.api.list, {
  before(ctx, args) {
    if (ctx.auth.user.role === "member") return fail("forbidden");
    return { ...args, text: args.text.trim() };
  },
  async after(ctx, users, args) {
    const bans = await ctx.db.query("bans").collect();
    return users.filter((user) => !bans.some((ban) => ban.name === user.name));
  },
});
```

Either stage can be omitted. `before` returns valid arguments for the target
or stops the call with `fail(kind, data?)`. `after` receives the function's
result and the final arguments and returns a result of the same type. The
server checks both stages' output against the target validators and rejects
extra fields on validated objects. The result validator comes from the function's
`returns` option or its TypeScript result type. Open values such as `unknown`
remain unchecked inside otherwise validated results. For older bundles without
a result validator, the server accepts after-hook results and warns on load.
If the owner's value falls outside a derived validator, the server warns and
accepts after-hook values for that call. An explicit `returns` validator remains strict.

A hook's `fail("forbidden", data)` rejects the window call or nested
`ctx.runQuery` with an error whose `kind` is `"forbidden"` and whose `data`
is the supplied value (or `null`). The error also exposes `plugin`, `hook`,
and `stage`. Built-in kinds are `hookException` for a thrown error,
`invalidHookResult` for an invalid return, `hookDepthLimit` for a depth or
delegation budget limit, and `hookTimeout` for a timed-out stage. Hook order across plugins is unspecified;
each stage receives the previous stage's value.

A query hook can only read its own plugin's database. It has the original
caller in `ctx.auth` and shares the call note in `ctx.call` at one greater
depth. Calling the hooked query again is subject to the same depth limit as
any nested call. The hooks also run on server calls and live window queries;
a change to data read by either the query or a hook can refresh a live result.
A mutation hook can write its own tables as part of the target's save. A failure
in the hook or handler rolls back all those writes, even if a caller catches a
nested hook error. A write conflict retries the whole mutation and its hooks.

Each write to a watched table outside a trigger starts a fresh budget of 256
stages and delegated calls per trigger it dispatches. This applies to writes
from the root handler, its delegated mutations, and mutation hooks. Nested
hooks, triggers, and delegated calls in the same trigger chain share its budget,
so endless fan-out fails with the hook or trigger named. In the worst case a
top-level call can spend a fresh budget on every dispatch, so the total is
bounded by the call deadline and depth, not by a global count.

A plugin’s query hooks, mutation hooks, and triggers share a module instance
within one call. A stage that is still running can share its `ctx` with another
stage through module state; that `ctx` stops working when its own stage ends.

An action hook runs with its own plugin's network grants and environment. It can
use `ctx.runQuery`, `ctx.runMutation`, and `ctx.runAction`. The selected placement,
including a per-call `on` override, applies to both stages. On an attached or
personal connected Runner, the server runs both stages on that Runner with the
same budget as nested calls and point hooks. On the shared-server window route,
stages can only call public functions; attempts to call private functions fail
with `runnerCapabilityUnavailable`. If the Runner cannot execute a stage, the
call fails with `hookRunnerUnavailable` and names the hook plugin. A plugin-owned
machine only receives code owned by its plugin. The server rejects any action
with a foreign hook or point on that machine before running it.

Removing the hooking plugin removes its hooks. When a target is renamed or
removed, the owner's build warns and names the hooking plugin. The hooking
plugin still loads; the server skips that hook and logs a warning.

### Hook a named point inside a function

A query, mutation, or action can expose a named spot in its handler with
`point(ctx, name, value)` from `@tokamaq/sdk`. Use a unique, nonempty string literal
without `#`. A helper in the same module can take `ctx` and call a point if the
compiler can trace it to exactly one exported handler. Pass that handler’s
context, or the inner context from its `withPrograms` callback: a point runs
for the call whose context it is given, and fails once that call has ended.
Points are not allowed in triggers or hook stages.

```ts
import { point } from "@tokamaq/sdk";

const launch = await point(ctx, "launch", { env: {} as Record<string, string>, args: [] as string[] });

const rows = await point(ctx, "load", { search }, (input) => load(input.search));
```

The first form lets `before` hooks change the value. A value point cannot have
an `after` hook. In the second form, `before` hooks change the input, the owner
runs its callback in its own process, and `after(ctx, result, input)` hooks can
change the result. `input` in an after hook is the input the callback received.

Use `point(ctx, "launch", initial, { collect: true })` for a value point whose
owner needs to combine contributions. Each `before` hook receives the same
initial value. The point returns a list of `{ plugin, value }` entries, one
per hook, with the plugin ID supplied by the host. Without hooks it returns
an empty list. Order across plugins is unspecified. Update both server and
Runner for a hooked point using this option.

The generated API puts each point under the function it belongs to. For example,
a plugin that depends on `ai` could hook a point named `launch` on its exported
`turn` action:

```ts
import { hook } from "@tokamaq/sdk";
import { api } from "plugin:ai/server";

export const setProxy = hook(api.turn.points.launch, {
  before: (_ctx, launch) => ({
    ...launch,
    env: { ...launch.env, HTTPS_PROXY: "http://localhost:8080" },
  }),
});
```

Point references are for hooks. Their input and result types are inferred from
the value or callback. These types define what hooks may return, so annotate
empty literals with the types you want to allow. Use plain JSON data: a function, class instance, symbol,
or promise inside point data is a build error. An async callback is fine; its
resolved result is what crosses the boundary. A callback that returns
`undefined` produces `null`, and object fields set to `undefined` are omitted
when crossing the boundary. The build treats `unknown` and
`any` as open data; a value that crosses a host boundary must still be JSON.

Point hooks follow the enclosing function's rules. Action hooks receive an
action context: use `ctx.runQuery` or `ctx.runMutation` for your plugin's data
(there is no `ctx.db`), and `ctx.call.threadId` for the thread. In a mutation they run
inside the same transaction, and a failed hook rolls it back. A failed stage
rejects the point with the hook's plugin, `point` name, and `pointBefore` or
`pointAfter` stage. Each hook uses one level of call depth and counts against
the shared 256-stage budget, including repeated calls to a point in a loop.
A hooked value point returns a copy of the value. An unhooked point checks the
declared and hooked names locally, then returns the original value or runs the
callback directly. It spends no hook budget and makes
no host call. Renaming or removing a hooked point warns the owner at build time.
An installed plugin with a stale point reference still loads; the server warns
and skips that hook. With a point hook on an `on: "caller"` action, every call
fails with `hookRunnerUnavailable` on a desktop whose window or Runner cannot
run point hooks. The error names the hooking plugin and point; update both the
window and Runner.

## Run code when a table changes

Export a trigger from your plugin's server part. The owner doesn't need to
register the trigger or call it from its mutations.

```ts
import { createTrigger } from "@tokamaq/sdk";
import * as chat from "plugin:chat/tables";
import schema from "./schema";

const trigger = createTrigger(schema);

export const logThread = trigger(chat.tables.threads, async (ctx, change) => {
  if (change.operation === "insert") {
    await ctx.db.insert("threadLog", { thread: change.id, title: change.newDoc.title });
  }
});
```

Declare `chat` in `depends` to watch its tables. To watch one of your
own tables, pass its name to the builder returned by `createTrigger(schema)`,
for example `trigger("threadLog", handler)`. You can import `trigger` directly
to watch another plugin's table when you don't need a schema for your own
database. The table determines the types of `id`, `oldDoc`, and `newDoc`.
Insert has a null `oldDoc`, delete has a null `newDoc`, and update has both.

A trigger runs after the write is applied and before the database call returns,
inside the same transaction. It runs for writes from any mutation, including
writes made by mutation hooks and other triggers. It gets the original caller in `ctx.auth`
and the same call note at one greater depth in `ctx.call`. Its writable
`ctx.db` contains only its own plugin's tables. Call the owner's functions
to read or change the owner's data.

Deletes run one trigger chain per deleted row, including rows removed by
`v.ref` cascades. The database applies the cascade before dispatching those
triggers and dispatches in breadth-first order, starting with the deleted row.
Patch or replace that leaves the stored document unchanged, deleting an absent row,
schema resets, and startup index backfills do not run triggers.

If a trigger throws, the whole transaction rolls back, even if the writing
mutation catches the exception. The caller's error identifies `plugin`,
`hook` (the trigger export name), `stage: "trigger"`, and `table`. Its message
also lists the registered triggers for that table.

Each write to a watched table outside a trigger starts a fresh budget of 256
stages and delegated calls per trigger it dispatches. This applies to writes
from the root handler, its delegated mutations, and mutation hooks. Nested
hooks, triggers, and delegated calls in the same trigger chain share its budget,
so endless fan-out fails with the hook or trigger named. In the worst case a
top-level call can spend a fresh budget on every dispatch, so the total is
bounded by the call deadline and depth, not by a global count.

A trigger that writes one row and calls one query added about 2 ms per row
on an Apple M4 Pro; with the default 1 s deadline such a save times out near
500 rows, and sooner on a slower host. Split larger writes across mutations.

A plugin’s query hooks, mutation hooks, and triggers share a module instance
within one call. A stage that is still running can share its `ctx` with another
stage through module state; that `ctx` stops working when its own stage ends.

The server's plugin catalog lists active triggers under `triggers`, keyed by
qualified table name. A trigger whose table is missing is skipped with a
warning. Removing the trigger plugin removes its registrations.
