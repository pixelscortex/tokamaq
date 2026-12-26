# Native plugin installation (M1.2)

The server can load a directory of built plugin projects, or directories
containing their artifacts. This is a trusted personal-plugin system, not a
malicious-code sandbox.

## The plugins folder

The app ships with no plugins. At startup it loads every build in its
**plugins folder**, `plugins` inside its data folder, and creates the folder
when it is missing. On macOS that is
`~/Library/Application Support/com.pixelscortex.Tokamaq/plugins`; a debug build
uses `com.pixelscortex.Tokamaq.dev`, so its data and plugins stay separate.
`TOKAMAQ_PLUGIN_DIR` overrides the folder.

The folder holds one child folder per plugin, named by its id, with the build
directly in it or under `dist`. Folders whose names start with a dot are
ignored. To **install** a plugin is to place its build at
`<plugins folder>/<id>`; a reload of that id, or the next start, loads it.

A bad plugin never stops the others. A folder with source but no build, an
invalid manifest, a duplicate id, a missing required plugin or a start-up
failure skips that plugin and records a reason, such as `not built` or
`needs chat, which is not installed`. Settings → Plugins shows loaded and failed plugins. `GET /plugins` and
`tokamaq-server plugin list` show the same catalog, with failure reasons under
`skipped`. Fix the
plugin and reload its id to try again. The rules are under
[Loading and reload contract](#loading-and-reload-contract).

### Installing or removing release builds

An owner can install builds from a public GitHub repository. Use the latest
release, or pick a tag. A release publishes a `plugins.json` index and a
`.tar.gz` asset for each plugin. Each archive has `manifest.json` at its root.
Install all entries by omitting plugin IDs or passing an empty list. When IDs
are named, the Server also selects their transitive dependencies listed in the
index, except for the built-in `auth` and `tokamaq.host`.

The Server checks asset sizes, SHA-256 hashes and manifests before replacing
folders. It caps the index at 1 MiB, each archive at 64 MiB and the files unpacked
per plugin at 256 MiB. Archives can contain up to 5,000 regular files and
directories. A batch can unpack up to 512 MiB and 20,000 entries in total.
GitHub downloads use HTTPS with at most five redirects, each to `github.com`
or a subdomain of `githubusercontent.com` over HTTPS. The connect timeout is
five seconds and the timeout per download is 25 seconds. No credentials go
to GitHub.
Use releases you trust; the hashes check integrity and do not sign the code.

Installation is one batch. Already matching builds are unchanged. If a
download, validation or reload fails, none of the new builds take effect.
A successful install places changed builds at `<plugins folder>/<id>` and
reloads once. The plugins folder must hold child builds rather than a single
build at its root. An existing plugin folder can be replaced only when its root
contains a recognized build with the matching ID. If an install finds a
project, a build under `dist/`, or other content in its place, move the folder
out of the plugins folder by hand first.

Before swapping folders, the server writes a recovery journal in its private
data directory. Startup and the next install or remove restore a previous build
from its backup if the live folder is missing, then clear temporary folders and
the journal. Restoring before the catalog scan keeps an interrupted upgrade
from being treated as a plugin removal.

Remove accepts one or more IDs in one batch. It refuses a built-in ID or a
plugin required by another installed plugin unless that dependent is also
being removed. Optional dependencies do not block removal. Removing a plugin
clears its window state, stored files and plugin machines. **Table rows are
kept.**

The private server directory stores `plugin-sources.json` next to
`plugin-install-order.json`. Each recorded ID maps to
`{ repo, release, sha256, manifestSha256 }`. The release is the index's tag;
the hashes identify the archive and the exact unpacked manifest bytes.
Removal drops the record. A startup or reload drops it if the manifest at
`<plugins folder>/<id>/manifest.json` is missing or has changed. Hand-installed
plugins have no source. The HTTP catalog and paged WebSocket catalog expose
only `source: { repo, release }` on the plugin entries that have a source.

#### HTTP contract

Send `Authorization: Bearer <key>` to each route. These three routes and
`POST /plugins/{id}/reload` require an owner key from the window. They accept
the same origins as the WebSocket and answer CORS preflight requests. The
Runner's local CLI may also use `runner.control` without an Origin header.

- `GET /plugins/available?repo=owner/repo[&tag=...]` returns
  `{ formatVersion: 1, release, tokamaq: { commit }, plugins: [...] }`.
  Each entry is `{ id, version, name?, description?, depends?, file, sha256, size, installed }`.
  `size` is in bytes, and `depends` is a list of IDs. `installed` is
  `{ version, source?: { repo, release } }` for a loaded plugin, or `null`.
- `POST /plugins/install` accepts `{ repo, tag?, plugins?: [id, ...] }`
  and returns `{ release, results: [{ id, version, status, reason? }, ...] }`.
  Results appear in index order and include selected dependencies. Status is
  `installed`, `unchanged`, or `failed`. A build is unchanged when its
  installed folder and manifest match the recorded archive hash, repository
  and release. When a batch fails, matching builds still report `unchanged`.
- `POST /plugins/remove` accepts `{ plugins: [id, ...] }` with at least one
  ID and returns `{ results: [{ id, status, reason? }, ...], note }`.
  Results appear in ID order. Status is `removed` or `failed`. The note is
  `Plugin table rows are kept.`.

Success returns 200. Errors before plugin results are available return
`{ error: string }`. Batch failures return the result shape above, with a
`reason` on each failed result. Status codes are 400 for bad input, 401 for
missing or bad credentials, 403 for a non-owner or a refused origin, 409
while an install or remove is running, 422 for an unusable release or a
refused removal, 502 for a failed GitHub connection or service error, and
500 for a local failure.

The local CLI uses the same API:

```sh
tokamaq-server plugin install <owner/repo> [--tag <tag>] [id...]
tokamaq-server plugin remove <id> [id...]
```

Set `TOKAMAQ_SERVER_DIR` to the running local server's private directory.
Both commands print one line per result and exit nonzero if any result failed.

### Loading a local build into the Runner

```sh
tokamaq-plugin load /path/to/plugin-source [--watch]
```

The command builds the source, then sends its artifact folder to the running
desktop Runner. The Runner validates the candidate against the live
installation and database before copying, including dependency resolution,
index backfill, and historical permission grants. A schema change that needs
a reset, a changed permission list under an already granted version, or a
candidate that would disable another active plugin is refused. The Runner
replaces only the requested plugin, at `<plugins folder>/<id>`. Move a
hand-installed project or a build in another folder out of the way first.
The new build has no release source.

A failed load keeps the last good revision on disk and in memory. An
interrupted local swap is undone at the next start, even if the candidate
already occupies its destination. An interrupted first install leaves the
plugin absent. Recovery restores the previous source, install order, indexes
and permission history before startup reads the installation.

These routes are only mounted on the desktop Runner. Requests must come
from a loopback TCP peer and omit `Origin`. Send `Authorization: Bearer <key>`
with the current `runner.control` credential or a local owner key.

- `POST /plugins/local` takes `{ "folder": "/absolute/path/to/dist" }`. The
  manifest is directly inside that folder. Success returns HTTP 200 and
  `{ "id": "<manifest plugin id>", "revision": "<catalog revision>" }`.
  A failed validation or load records a problem if a valid plugin ID can be
  read from the manifest. A successful load clears only that ID's problem,
  including when the build is unchanged. An unchanged build keeps running
  actions alive. Assets must resolve inside the build directory to regular
  files, with at most 64 MiB per file and 256 MiB across the build. The
  manifest itself is limited to 4 MiB.
- `POST /plugins/problems` takes
  `{ "id": "<plugin id>", "phase": "build", "message": "<compiler output>" }`.
  Success returns HTTP 200 and `{}`. The Runner sets the timestamp. Clients
  cannot report a `load` problem through this route.
- Both routes return `{ "error": "<reason>" }` on error: 400 for bad input,
  401 for a missing or invalid key, 403 for a non-owner, a non-loopback peer
  or a request with an Origin, 409 if another plugin edit holds the folder
  swap, 413 for a body larger than 128 KiB, 422 for a refused build, and
  500 for a Runner failure. The routes
  are unavailable on a standalone Server.

`GET /plugins` and the paged session catalog include a top-level
`"problems": { "<plugin id>": { "phase": "build" | "load", "message": string, "at": number, "truncated"?: true } }`.
`at` is the Runner's Unix timestamp in milliseconds. Messages longer than
64 KiB are cut at a UTF-8 character boundary and marked `"truncated": true`.
The Runner retains the latest problem for up to 64 valid plugin IDs and
evicts the oldest report when another ID is added. Successful manual reloads,
release installs, and removals also clear problems for the affected plugins.
An ID may appear in both `plugins` and `problems`: its last good build is
still active. `skipped` retains its separate meaning of failed discovery or startup.

Setting or clearing a problem sends
`{ "type": "pluginchanged", "plugins": [], "catalog": { "revision": "<current revision>", "paged": true } }`
when code does not change. On a successful load with changed code, the same
event carries the usual changed IDs in `plugins` and the new revision. After
either event fetch the catalog again and read the complete `problems` map;
an empty changed-ID list is still a catalog notification. A window using the
runtime plugin loader can read the map from `loader.metadata().problems`.
The event does not embed the problem text. For session paging, pass the first page's
`snapshot` string as the `revision` of subsequent `pluginspage` requests
(older servers supply only `revision`). Use the assembled catalog's
`revision` for asset URLs. A problem-only update leaves that asset revision
unchanged.

### Building the starter plugins by hand

The starter plugins live in the separate `tokamaq-plugins` repository and build against a
Tokamaq checkout. In that repository, `./setup.sh` links Tokamaq's packages
from `../tokamaq` or `TOKAMAQ_DIR`, and `./install.sh [--dev] [id…]` builds the
named plugins (all of them with no id, owners first), places each build in the
plugins folder in one step and asks a running app to reload it. `--dev`
installs into the debug build's plugins folder. A failed build copies nothing.
See that repository's README. The app itself knows nothing about the script:
the plugins folder is the only thing they share.

To install or update the app itself, run `./install.sh` at the Tokamaq root.
It replaces the app and never touches the data folder, so installed plugins
stay.

## Build and run

Declare static metadata through `definePlugin` (or pass its descriptor to
`tokamaq({ plugin: ..., ui: false })` in `vite.config.ts`). The maintained
Vite/Solid compiler and SDK builder generate `dist/manifest.json`, code, maps
and typed API references. Do not author the artifact manifest by hand.

```sh
proto run bun -- packages/build/src/build.ts path/to/plugins/notes
cargo build --locked --no-default-features -p server -p tokamaq-plugin-host --target-dir target/cloud
target/cloud/debug/tokamaq-server --plugins path/to/plugins --local-dir path/to/private-server
```

The Server runs queries, mutations and actions. Use the [Runner](../runner/README.md)
for caller actions. The Server's `/local-worker` endpoint returns 401 without
credentials. An authenticated plain HTTP request returns 501 with “This server
has no local runtime”; an authenticated WebSocket caller receives that reason in
the startup refusal. Keep the matching
actions-only host alongside `tokamaq-server`, or set `TOKAMAQ_PLUGIN_HOST` to it.
To package a plugin for the Server, run
`proto run bun -- packages/build/src/stage-server-plugin.ts <built-dist> <destination>`
with a new destination. The Server doesn't open local bundles.
Staging omits those files but keeps the manifest and hashes so the Runner can
match its own installed copy.

Legacy `--local-dir` mode requires a private `server.token`. Never pass a token
in arguments. The app ships with no plugins; see the [app README](../../app/README.md)
for its plugin folder.
`--plugins` and legacy `--bundle` are mutually exclusive.

```sh
target/cloud/debug/tokamaq-server plugin create plugins/acme.notes
TOKAMAQ_SERVER_DIR=path/to/private-server target/cloud/debug/tokamaq-server plugin list
TOKAMAQ_SERVER_DIR=path/to/private-server target/cloud/debug/tokamaq-server plugin reload acme.notes
```

Create writes a new plugin that builds in `tokamaq-plugins` without edits: a
descriptor, a sample query and page, configs that extend Tokamaq's packages by
name, a `DESIGN.md` and the developer skill as `SKILL.md`.
Run it from `tokamaq-plugins` as `plugin create plugins/<id>`, then
`./install.sh <id>`.

To target a running desktop Runner, point `TOKAMAQ_SERVER_DIR` at its private
data directory. The CLI finds the address in `runner.json` and reads
`runner.control`. The Runner rotates the credential on every start and removes
both files on clean exit. This credential can manage plugins and unfinished
uploads. It cannot read workspace data or UI assets, open a socket, or stop
the Runner.
The CLI falls back to legacy server discovery when there is no `runner.json`.

The CLI validates loopback discovery, uses bearer authentication, disables
proxies and redirects, and does not replay requests. The server exposes:

- `GET /plugins`: live manifest/function metadata and generation revision.
- `GET /plugins/{id}/{revision}/assets/{name}`: declared UI files from the verified snapshot.
  Never arbitrary files, backend source, capability tokens or generated backend API.
- `POST /plugins/{id}/reload`: validate and reload the configured installation.
- `GET /plugins/available`, `POST /plugins/install`, `POST /plugins/remove`:
  [manage release builds](#http-contract).

## Loading and reload contract

Static validation checks the host API, dependencies, conflicts and cycles before
evaluating modules. Rust's maintained `semver` implements range semantics.
One bad child folder does not stop the scan or prevent other plugins from loading:

- A project with `package.json` and no built manifest is reported by folder name
  as not built. Invalid manifests and artifacts report the validation or read
  error, using the plugin ID if it can be read, or the folder name otherwise.
- The first valid build in sorted folder order wins a duplicate ID. Later copies
  are reported by folder name, with ` (duplicate)` appended if the name is already
  in use.
- A missing required dependency reports `needs <dep>, which is not installed`.
  If the dependency was skipped, the dependent reports
  `needs <dep>, which was skipped`, including through chains of dependencies.
  The built-in `auth` contract satisfies `auth: "*"`. Optional dependencies do
  not cause a skip.
- Incompatible required versions, dependencies on sign-in plugins instead of
  `auth`, declared conflicts and dependency cycles report the resolver's error.
  A plugin that fails to start reports its startup error.

`GET /plugins` lists those reasons in `skipped` and their absolute paths in
`skippedFolders`, using the same keys. `pluginsFolder` identifies the scanned
directory, and each entry in `plugins` includes its absolute `folder` (the child
folder, even when the build is in `dist`, or the root for a single build).
An unreadable installation directory still fails the scan.

The private server directory stores `plugin-install-order.json` as a list of
plugin IDs in installation order. Plugins with no history are ordered after
their dependencies, choosing the lowest plugin ID when more than one can come
next. Later scans preserve recorded order, remove absent plugins, and append
new IDs. The catalog exposes each plugin's zero-based position as `installOrder`.
The window uses it to stack layers on an element, with the first installed plugin outermost.

The catalog reserves `tokamaq.host` for core metadata and `auth` for caller
identity. A plugin manifest cannot use either ID.

Tokamaq has **no product limits**: installed plugins, dependencies, contributions,
capabilities, labels and artifact totals have no count or size quotas. Large
catalogs are paged and large UI assets are streamed, rather than refused.

Artifact SHA-256 hashes detect incomplete builds. Paths and asset symlinks cannot
escape the artifact directory. Declared files are hashed/copied with a 64 KiB
buffer into private temporary files, owned by the immutable generation and deleted
when its last reference retires. Snapshots consume disk rather than retaining all
artifact bytes or open file descriptors in RAM. HTTP UI downloads stream 64 KiB
chunks; native/WebSocket UI downloads use UTF-8-safe pages of at most 8 KiB.
Neither transfer has a total-size ceiling. These are corruption/mixed-build
checks, not signatures. Manifests are parsed through a buffered reader, with no
128 KiB manifest limit. Catalog JSON is serialized once per catalog snapshot and served
in 8 KiB pages, with no aggregate catalog ceiling. Metadata and evaluated modules
still require memory proportional to their contents; there is no fixed RSS promise.

**Backend engineering exception:** QuickJS must compile the whole backend module;
its API cannot stream compilation across independent chunks. Source maps likewise
build a complete in-memory index. Backend code and its source map each have a
512 MiB input safety bound, with a diagnostic explaining how to split the backend
into plugins. Other declared files (including backend API declarations and all UI
assets) have no per-file bound. The engine's configurable per-invocation heap and
time budgets still apply (`--heap-bytes`, `--load-ms`, `--call-ms`); large backends
may require raising them. Streaming UI transport does not make JavaScript
compilation itself incremental in the client engine. Client windows have no
fixed heap quota; the former 64 MiB window ceiling does not limit UI bundles.

Reload is serialized with admitted calls: old calls finish their commit/rollback
first. The full candidate installation resolves and is inspected before one
generation swap. Fix a skipped plugin's folder and reload its ID to retry it without restarting.
A failed reload of a loaded plugin reports the error and keeps old code,
subscriptions and data usable. During another plugin's reload, an unreadable
build for an already loaded plugin keeps its last good snapshot.
Successful reload dirties all subscriptions; removed or changed-kind queries
produce explicit subscription errors. The named ID must be present in the old or
new installation; dependent callers reload together. This is not stateful HMR.
On Unix, unchanged files reuse verified snapshots only when canonical path,
device/inode, size, mtime and ctime still match. Changed files are rehashed, so an
unchanged manifest cannot conceal an in-place write or atomic replacement.
Platforms without reliable change/identity metadata conservatively rehash all
files. This fast path trusts local filesystem metadata, not hostile build tools
with kernel-level ability to forge ctime. Unchanged parsed backend bundles, inspection results
and already validated permission grants are reused. Dependency ordering uses an
iterative graph walk, avoiding native stack depth proportional to plugin count.
Discovery's `bundleHash` identifies startup; `/plugins` reports the live revision.
Legacy `Server::descriptor()` is a startup snapshot; use `Server::plugins()` for
ordered live plugin metadata.

## Calls, data ownership and capabilities

Generated API references for explicitly declared plugins carry names such as
`acme.notes/notes:list`; references never import server handlers into the client.
Inside a handler, `ctx.use(otherApi).notes.list({})` invokes the host. A caller
must declare the target in `depends` or `optional`. Re-export callable
definitions from `src/server/api.ts` to publish those references to dependent
plugins. For an extension point where the owner discovers implementations,
declare a typed `contract` and use `provide` in the implementing plugin.

Use `internalQuery`, `internalMutation`, or `internalAction` for a function
that only the owning plugin's server code can call. Import its reference from
`src/server/_generated/internal`. Internal functions cannot be re-exported or
called by other plugins. The server also refuses direct calls and subscriptions
from clients, including the owning plugin's own window.

| Calling context | Nested calls                                       |
| --------------- | -------------------------------------------------- |
| Query           | `ctx.runQuery`                                     |
| Mutation        | `ctx.runQuery`, `ctx.runMutation`                  |
| Action          | `ctx.runQuery`, `ctx.runMutation`, `ctx.runAction` |

`ctx.runAction` can invoke another action. Like the other nested calls, it
enforces dependency, interface, and export rules. Actions have no `ctx.db`;
each query or mutation an action starts uses its own transaction. In single-bundle
mode, actions retain their existing nested query and mutation support. Nested
calls from queries or mutations and `ctx.runAction` require packaged plugins.

Every callee gets its own namespace and the host supplies the caller's identity.
Queries and mutations called by an outer mutation share its transaction. A
mutation returning `fail(kind, data)` rolls back its writes and returns the
typed failure. A nested mutation rolls back only its own writes, including
those of its callees. If the caller handles the failure, its writes can still
commit. If it returns the failure, its writes roll back too. An action returning
`fail` does not undo mutations it already called; actions are not transactional.
Native failures poison the whole transaction even if plugin code catches them.
Queries cannot call mutations, including queries invoked within a mutation.
Read dependencies accumulate transitively for subscription invalidation.

Backend queries and mutations fix one host timestamp and random seed per logical
invocation, before any conflict retries. `Date.now()`, `new Date()` and `Date()`
use that time; explicit date arguments still work. `Math.random()` uses a seeded
PRNG. Retries reuse both inputs, and nested calls share the timestamp with random
streams derived deterministically from their call order. The UI runtime keeps its
live clock and randomness. Clock-dependent queries do not automatically refresh
as time passes; subscriptions rerun when their data dependencies change.

Delegation evaluates self-contained modules in the same invocation world, heap
and time budget; it never awaits a second slot in the transaction engine.
Delegation with a single slot is tested. Results cross as JSON-compatible values, not
JavaScript capabilities. Call-path cycles fail; engine limits also cap delegation
at 16 levels / 256 calls per root invocation. This shares a JS realm between
trusted plugins and is not a realm-isolation security guarantee.

Own-space data access is implicit. Foreign-space data access is denied; public
plugin APIs are the mediation boundary. Interface/dependency declarations mediate
calls. Declared capabilities are auto-granted and logged once per plugin version,
with records in the reserved `tokamaq.host` namespace. Changing permissions
requires a version bump; the system does not silently extend an existing grant.
Grant records use deterministic native record keys, so version lookup does not
scan the ledger or execute SurrealQL predicates. The internal keyed CREATE is
not an upsert and is not exposed through the JavaScript database API.

**Network access belongs to actions only.** A `net:<host>` declaration is an
exact-host grant for `fetch` inside `action` functions; there is no `net:*`
wildcard (see `packages/engine/WEB_APIS.md`). Actions run in the action process
lane and reach data only through `ctx.runQuery` / `ctx.runMutation`. Queries and
mutations cannot call actions or `fetch`, so they gain no external effects that
could repeat during transaction retries. Reload cancels old-generation actions.
An action result is one wire response under the same inclusive 1 MiB limit: an
oversized result fails only that call. No Node/Bun runtime, plugin grant prompt,
marketplace, signing, Wasm or untrusted sandbox ships here.

### Agent tools

Offer agent tools by exporting `mcp.register` from any server module, next to the
functions or in a file of its own. No file name or folder is special. Give each public query,
mutation or action a nonblank `description` on its definition.

```ts
import { mcp } from "@tokamaq/sdk";
import { api } from "./_generated/api";

export const tools = mcp.register({
  read: api.tools.read,
  propose: api.tools.propose,
});
```

Each key becomes the function's `tool` in `ctx.functions.list()`. The default
MCP plugin prefixes it with the plugin id and `__`. Omit a function to keep
it off the agent tool list. Registration leaves ordinary calls and permissions
unchanged.

Use a unique key per function, starting with a letter and containing up to
40 ASCII letters, digits, underscores or hyphens. Keep keys stable across
releases. For example, `notes` can use `items__read` to retain the tool name
`notes__items__read`. Only register your own public functions available in
the server catalog. Runner database queries and mutations are local to the
device. Caller actions can be registered.

The SDK and host carry this metadata independently of any MCP plugin. A
replacement reader should accept only entries with a `tool` and a description
and apply its own member and thread controls before listing or invoking them.

### Public function permissions and HTTP caller grants

The window catalog carries optional function descriptions of up to 1,024 UTF-8
bytes. A plugin with the `functions:list` manifest permission can read the
public function catalog using `ctx.functions.list()`. An independent
`functions:call` permission allows `ctx.functions.call(name, args)` to call
the same plugin functions a member's window can reach. The host checks both
the permission and the target's current visibility. It preserves member,
device, and thread, uses the declared placement, and keeps normal transaction
and depth rules. Neither permission opens internal, plugin-only, or
maintenance functions.

Permission approval for `functions:call` and `caller-grants:manage` depends
on how the build is loaded:

- **First release install:** Only the owner can install. The release picker
  does not show declared permissions before installation. Installing a release
  authorizes the permissions in its manifest; there is no separate prompt.
- **Release upgrade:** The installer refuses a replacement that adds either
  permission and names the additions in the existing install results. There
  is no approval control for those additions. If neither permission is
  added, declared permissions are recorded automatically for the new version.
- **Local load from disk:** The owner's own Runner treats locally loaded
  builds as trusted and automatically grants their declared permissions,
  including on a version upgrade. Changing declarations on the same
  installed version is refused.

By default, HTTP actions make anonymous nested calls. An action, including a
caller action, with a signed-in caller and the `caller-grants:manage`
manifest permission can use `ctx.callerGrant.mint(ttlMs)` and
`ctx.callerGrant.revoke(grant)`. Queries and mutations cannot use either
operation because the grant registry lives outside their transactions.
Functions reached through an HTTP action cannot mint grants. They can revoke
only the grant used for that request, subject to the same plugin and identity checks.

A request to the minting plugin can present its secret in the
`Tokamaq-Caller-Grant` header. The host strips the header and uses the
original member, device, and thread for nested calls. A grant minted without
a thread stays threadless. If an older caller build could infer a thread
from a typed argument in this case, the host refuses the call and asks for a
rebuild. The registry stores a SHA-256 digest of the random
secret in memory and compares digests in constant time. Invalid grants get
HTTP 401 without revealing why. Grants last at most six hours. Both promotion
and demotion invalidate every grant for that member, as does removal.
Revoking a session or device, reloading or removing the minting plugin, and
restarting the server also invalidate affected grants. Each new nested call
checks grant validity again. There are at most 64 active grants per plugin
and member, and 4,096 per server.

The embedded desktop Runner supports caller grants. A connected Runner cannot
mint them directly. A hosted Server with an HTTPS public URL can mint them in
a signed-in server action. See the [SDK examples](../sdk/README.md#caller-grants-for-http-actions).

### File storage

Use a top-level `v.file({ accept?, maxSize? })` field for a file ID, for example
`attachments: defineTable({ file: v.file({ accept: ["image/*"], maxSize: 20_000_000 }) })`.
Omit `accept` to allow any type. The default `maxSize` is 100,000,000 bytes.
The server resolves the calling plugin's rules when it opens an upload. POST
the bytes to the returned URL; the response contains the file ID. A rejected
type returns HTTP 415, and a file over the size limit returns HTTP 413.

| Call                                                              | Where                   | Result                                                                  |
| ----------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `ctx.storage.upload("table.field", { path?, name? })`             | Mutation, action        | `{ url }` with a short-lived upload path                                |
| `ctx.storage.get(id)`, `ctx.storage.byPath(path)`                 | Query, mutation, action | File record or `null`                                                   |
| `ctx.storage.list({ prefix? })`                                   | Query, mutation, action | Files in path order, with unnamed files last when no prefix is supplied |
| `ctx.storage.url(id)`                                             | Query, mutation, action | Download link or `null`                                                 |
| `ctx.storage.delete(id)`                                          | Mutation                | Removes the file when the mutation commits                              |
| `ctx.storage.bytes(id)`, `ctx.storage.text(id)`                   | Action                  | `Uint8Array` or UTF-8 string                                            |
| `ctx.storage.store(data, "table.field", { path?, name?, type? })` | Action                  | Stores a `Uint8Array` or string and returns its file ID                 |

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

Metadata is scoped to the calling plugin. Subscribed queries refresh when
their file reads change. Rows store IDs, never URLs; the SDK checks that each
ID exists and belongs to that field. Bytes never change. Anyone with the
download link can read the file. The link uses the public server origin when
known.

## Caller identity

The core query `auth:caller` takes `{}` and returns the current connection's
`{ user, device }`. Clients can call it once or subscribe to changes. The SDK
exports it as `authCaller` and uses it for the window's live `auth.me()`. It
works even when no plugins are installed.

On a shared server, `POST /members/{id}/role` requires the owner's token. Send
`{"role":"admin"}` or `{"role":"member"}` to change an active member's role.
The route cannot assign the owner role or change the existing owner's role.

On a shared server, the window's **Settings → Devices** page uses
`GET /devices/live` (Server-Sent Events over a fetch with an Authorization
header). Each update lists the devices the
caller can manage, including their names, members, online status and last seen
times. A device is online while it has an open socket. Last seen updates are
saved about once a minute and at shutdown.
`POST /devices/{id}/revoke` signs out that device. Send the caller's key in
`Authorization: Bearer <key>`. Owners can sign out anyone's issued devices,
admins can sign out their own and ordinary members' devices, and members can
sign out their own devices. A forbidden sign-out returns HTTP 403.
The server closes the device's sockets with code 4001 and rejects the key on
reconnect. The bootstrap owner key stays available for recovery.

Owners and admins can also read `GET /devices/machines/live` using the same
authenticated SSE transport. Each event is an array of plugin machine entries
with `id`, `name`, `owner: { kind: "plugin", plugin, name }`, `online`, and
`lastSeen`, and optional `member: { id, name }` when bound to a member.
`owner.name` comes from the installed plugin and `member.name` from the member record. Keep this stream separate from member devices: the owning plugin
removes its machines through the SDK, and the member device revoke route
does not accept their ids.

Shared startup keeps device sign-in available if a plugin fails to initialize.
The server logs every skipped plugin and its error, and `GET /plugins` includes
a `skipped` map from plugin IDs to error messages.

The core issues a device key only after successful sign-in resolves to an
active member. The server stores its SHA-256 digest and logs only the member
and device IDs. The window sends keys in request headers, including the
browser WebSocket handshake.

On macOS and Linux, the desktop passes the active joined server's device key
to its own Runner over a private pipe. The Runner opens an outbound machine
socket for the same device. The server authenticates the key as usual and
routes caller actions and hooks only for the matching member and device.
Switching away from the server closes that socket; revoking the device key
closes both the window and Runner sockets and prevents reconnection.

On a shared server, **Settings → Members** follows `GET /members/live` for
the active list and each member's role. Owners and admins can add accounts
with `POST /members` and `{method, fields}`, reset a password with
`POST /members/{id}/reset-password` and `{password}`, and remove a member
with `POST /members/{id}/revoke`. Use bearer authentication on each route.
The owner can manage admins and members; admins can manage ordinary members.
Nobody can remove the owner or reset their password through Members. Reset
revokes all the member's issued keys and closes their sockets with code 4001
before it changes the password. If revocation fails, the password is unchanged.
If the provider refuses the password after revocation, the devices stay signed out.
They sign in with the temporary password and must choose their own before getting
a new device key. Removing a member disconnects every device, refuses all their
keys and clears their `keep: "me"` state.
Legacy owner-issued invite keys still work.

## Evidence

`cargo test --locked -p server --test plugin_releases --jobs 4` builds real
plugins and serves their archives from a loopback HTTP fixture. Debug builds
accept `TOKAMAQ_PLUGIN_RELEASES_URL` for that fixture; release builds only
download from GitHub and the allowed HTTPS redirect hosts.

`cargo test --locked -p server --test plugins --jobs 2` builds real SDK plugins
through the public artifact command. It tests nested calls with one engine slot, atomic
rollback after caught callee failure, scoped IDs, query-to-mutation denial, call
cycles, two interface providers, transitive subscriptions, edited-code reload,
failed-reload preservation, permission-change rejection and subscription refresh.
It also runs the real standalone binary/control CLI against isolated disk storage,
checking authentication, Origin rejection and backend-source non-exposure.

`plugins::tests` covers static resolver failures, traversal/symlink/hash checks
and immutable UI snapshots. Engine module tests cover delegation in one invocation
and caught/abandoned child error observation. These are self-authored tests,
not an independent review or proof of hybrid sync/long-running AI.

The connected UI session also exposes `plugins` and revision-checked,
UTF-8-chunked `pluginasset` requests. Successful generation swaps emit
`pluginchanged` with the new catalog before refreshing existing subscriptions.
See [the client host contract](../runtime/PLUGINS.md) for the wire shape and lazy
module lifecycle. The authenticated HTTP asset/control endpoints remain usable.

### Action environment grants

An installed plugin action can call `await ctx.env("NAME")` only with the exact
`env:NAME` permission in its manifest. An undeclared read is refused; a declared
but unset value returns `null`. Queries and mutations have no environment API.
The host resolves its process environment first, then `.env.local` beside the
installation directory (for a local app, this is its data folder by default). Local values are read without changing the process environment or adding
secrets to catalog metadata. Malformed dotenv errors never include file contents.
Changing permissions on an installed plugin requires a version bump as usual.

### Contract routing and plugin-only functions

A server contract's private methods are registered as server functions with
the provider's database, grants and the authenticated caller. Only the plugin
which defined the contract may list or invoke those registrations. A reload
rebuilds the active registrations; an optional provider stays installed when
its contract owner is absent. The client catalog only carries registrations
needed by the local part. The catalog verifies the provider's declaration hash
against the owner's. A local contract must declare `dataMethods: true`. The
build records this on both the declaration and provider registrations. QuickJS
rejects legacy local registrations without that marker before starting a host;
rebuild the provider to update its manifest.
The window authorizes the route using the catalog, and the QuickJS Runner
routes JSON arguments and results between plugin processes. The provider
handles the call with the caller's signed-in member and device. Turn hooks and
thread deletion hooks use this route.

On QuickJS, each agent starts its CLI in its own process. Its SDK adapts the
author's live `Run` to plain-data messages over the link established by the
routed start. The Runner cancels that call if ai's process dies. The agent
host can fail independently; its in-flight turns report the failure in their
threads. “Always allow this session” grants live in ai's module state and
survive agent reloads.

On QuickJS, turn hook inputs cross as data and the SDK supplies the
provider invocation's abort signal as `turn.signal`. Stop cancels a pending
before hook. After hooks share one deadline and can also be cancelled if
the turn is lost. Code pairs its snapshots using the before ref, which
survives a provider restart. Reloading Code, like reloading an agent, does
not replace ai's process or clear its session grants.

The build rejects local contracts that declare live methods. QuickJS also
refuses an already built plugin with a live local contract; rebuild or update
it to run on QuickJS.

A function wrapped in `pluginOnly(...)` has an explicit cross-plugin export
in `pluginFunctions` if re-exported by the public server module. It is
accessible to the owning plugin and authorized server dependents. It never
appears in client function metadata and cannot be called or subscribed to by
a window. A contract method gets its own private address even if the
implementation also has another address. The existing interface provider
registry remains separate.

The core owns `auth.method`. A sign-in plugin declares `depends: ["auth"]`
and provides the key from `plugin:auth/contracts`, with `signIn` defined as
an internal action. It supplies a `form` of text, email, or password fields
and can name the login field with `loginField` (otherwise the first text or
email field is used). A provider can also offer an internal `setupOwner`
action with its own `setupOwnerForm`. Its result is an account ID and an
optional display name. Only the core binds accounts to members and issues
device keys. Plugins depend on `auth`, never on one of its providers. For a
separate installation, set `TOKAMAQ_PLUGIN_DIR` or Vite's `pluginCatalog`
option so the build can check provider manifests there.

A provider can opt into Members through `createAccountForm` and the
`createAccount({memberId, fields})` internal action. Return
`{accountId, displayName}` and mark the credential temporary in the provider.
Register `onMember(auth.memberRemoved, handler)` to delete the account by
`memberId`. If the core cannot save a new member, it runs the provisioning
plugin's cleanup before returning the error.
An optional `resetPassword({accountId, password})` internal action marks the
bound account's replacement credential temporary. Both require
`changePassword({accountId, fields, newPassword})`, which verifies a temporary
credential again and atomically replaces it. Both password actions return the
same `{accountId}` on success. Return `{accountId, passwordChangeRequired: true}`
from `signIn` after verifying a temporary credential. The core sends
`403 PasswordChangeRequired` without a device key; resubmit the original
sign-in request with `newPassword` to complete sign-in. Changes are made by
the installed provider through the contract, with roles and bindings
controlled by the core.

On a shared server, public `GET /auth/methods` lists the available forms,
without private action addresses. Public `POST /auth/sign-in` takes
`{method, fields, deviceName}` and returns `{device, key}`. Failures after
provider execution trigger bounded backoff by login and remote address; a
throttled attempt returns `429` and `Retry-After`. The server uses the socket
peer address by default. If your proxies append their direct peers to
`X-Forwarded-For`, set `TOKAMAQ_TRUSTED_PROXY` to their exact IP addresses,
separated by commas. The server checks forwarded hops from right to left and
uses the first untrusted address. Sign-in allows one attempt at a time per
IPv4 address or IPv6 /64, which also determines the address backoff bucket.

Bearer-only `POST /auth/owner` takes the bootstrap key and `{deviceName, setup?}`
and returns a revocable device key. With `setup: true`, it also returns any
available `setupMethods`.
The same device can submit `{method, fields}` to `POST /auth/owner/setup`
during its setup window. When no provider offers setup, the owner keeps using
the bootstrap key to obtain device keys. The old
`POST /members/{id}/devices` route is retired and returns 404.

The core resolves each request against the active catalog. Before sign-in,
`ctx.auth` throws, including inside nested calls. Only private
queries and mutations of that provider are available to its anonymous action.
Actions have native Argon2id `ctx.crypto.hashPassword`, `verifyPassword`, and
`verifyAndRehashPassword`. The latter returns `{ valid, replacementHash? }`;
after successful verification, save a replacement only if the old hash
is still current.
