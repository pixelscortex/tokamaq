---
name: develop-tokamaq-plugin
description: Create, build and load a Tokamaq plugin, and write its server part, caller actions, window part and contracts. Use when creating or changing a Tokamaq plugin.
---

The shared starter plugins live in the separate `tokamaq-plugins` repository,
one folder per plugin at `plugins/<id>/`, named by its id. They build against a Tokamaq checkout on disk; nothing is
published yet. The app ships with no plugins: it loads the builds in its
**plugins folder**. To **install** a plugin is to place its build there.

## Load into a running app

Run these commands using a current Tokamaq build and the CLI from
`@tokamaq/build`:

```sh
tokamaq-server plugin create /absolute/path/to/abc
tokamaq-plugin load /absolute/path/to/abc
```

`plugin create` makes the folder named last in its path, so run it where the
new `abc/` folder should appear. Run the load in the foreground and wait for
it to exit: it succeeded only when the exit code is `0` and the final line is
`loaded abc <revision>`.

A public function is addressed as
`<plugin id>/<path under src/server without extension>:<named export>`. A
public query exported as `list` from `abc/src/server/threads.ts` is
`abc/threads:list`. The starter window reads `abc/threads:list`,
`abc/checkouts:forThread`, and `published(api.replies.local, api.replies.shared)`.

To offer functions to agents, list `mcp` under `optional` in `plugin.ts` and
register them with the MCP plugin. Everything about a tool lives here; the
function stays an ordinary public query, mutation or action. Anything not
registered stays hidden from agents.

```ts
import { mcp } from "plugin:mcp/contracts";
import { api } from "./_generated/api";

export const tools = mcp.register({
  read: { description: "Read a note by its ID.", run: api.notes.read },
});
```

Export it once, from any server module. Agents see `<plugin id>__read`. To
build without the MCP plugin's source beside yours, keep a copy of its
`src/contracts.ts` at `contracts/mcp.ts`.

The source can live anywhere. A freshly scaffolded plugin builds using the
builder's own dependencies; it does not need its own `node_modules`. From a
Tokamaq checkout run `proto run bun -- install --frozen-lockfile`, then
`proto run bun -- packages/build/src/plugin.ts load /absolute/path/to/abc`
if the CLI is not on PATH.

Set `TOKAMAQ_SERVER_DIR` to the running Runner's private data folder when
testing against a throwaway instance or selecting a particular app. The CLI
prints the selected Runner and diagnostics on stderr. On stdout, the final
line is exactly `loaded <id> <revision>`, `failed build`, or `failed load`.
A failure exits nonzero. Read stderr, fix the reported error, and rerun the
same load command. Do not copy the failed build or restart the app to force
it in: the Runner keeps the last good revision and records the problem in
`GET /plugins` under `problems[<id>]`. A good load clears it. Bump the plugin
version to change its permission grants; a schema change that cannot
preserve existing rows must be revised before loading.

Add `--watch` to repeat the load as source changes. The watcher stays up
after a failed build or load; stop it with Ctrl+C. Loading `ai`, `claude`,
`codex`, `chat`, or `code` can interrupt the current turn. Wait for that turn
to finish before loading one of those plugins.

## Check it beside other plugins

Before saying a change works, start the plugin with the ones it uses and nothing
else. This needs the installed app but never touches it:

```sh
tokamaq-plugin check /absolute/path/to/abc --with chat
```

It fails when a plugin no longer builds, loads or finds a function it calls. To
test behavior, use `startTokamaq` from `@tokamaq/build/testing` in a `bun test`
file. Both are described in `packages/build/README.md`.

## Set up

- Clone Tokamaq next to `tokamaq-plugins` as `../tokamaq`, or anywhere and set
  `TOKAMAQ_DIR`. Install its dependencies there with
  `proto run bun -- install --frozen-lockfile`.
- In `tokamaq-plugins`, run `./setup.sh`. It links `@tokamaq/sdk`,
  `@tokamaq/build`, `@tokamaq/ui`, `@tokamaq/runtime` and the toolchain they
  build with into `node_modules`. Run it again after moving the checkout.
- Change Tokamaq in its own repository, never through the links.

## Create

Copy `plugins/hello`, the smallest working plugin, or run
`tokamaq-server plugin create plugins/<id>` from `tokamaq-plugins` with a
`tokamaq-server` built from the Tokamaq checkout. Either way the plugin has:

- `plugin.ts`: `definePlugin({ id, version, ... })`. List the plugins it uses
  in `depends` or `optional`.
- `package.json` with no `@tokamaq/*` dependencies; `setup.sh` provides them.
- `src/server/` with `tsconfig.json` extending `@tokamaq/sdk/tsconfig.server.json`.
- `src/client/` with `tsconfig.json` extending `@tokamaq/sdk/tsconfig.window.json`
  and `styles.css` importing `@tokamaq/ui/theme.css` by reference.
- `DESIGN.md`: the plugin's design note (see the `tokamaq-design` skill).

Configs extend Tokamaq's packages by name, never by a path into the checkout.
A plugin that uses another plugin builds when both sit side by side in
`plugins/`.

## Build, install and reload

- `./install.sh <id>` builds the plugin, places the build at
  `<plugins folder>/<id>` in one step and asks a running app to reload it.
  With no id it installs every plugin, owners before the plugins that depend
  on them. A failed build copies nothing; the installed builds keep working.
- `./install.sh --dev <id>` installs into the dev (debug) build's plugins
  folder instead.
- If the app is not running, the plugin loads at the next start. The script
  prints the plugins folder, each reload result and the Tokamaq commit it
  built against. An app older than that commit may fail to load the build.
- To build without installing, run
  `proto run bun -- node_modules/@tokamaq/build/src/build.ts plugins/<id>`.
- `proto run bun -- run check` type-checks every plugin, as the editor does.
- Commit the generated references in `src/server/_generated/` and component
  declarations in `src/client/_generated/`.
- Test against a throwaway folder (`TOKAMAQ_PLUGIN_DIR`, `TOKAMAQ_SERVER_DIR`)
  unless told to install into the owner's app.
- A plugin that fails to load is skipped with a reason; the others still
  load. Settings → Plugins shows loaded and failed plugins. The catalog
  (`GET /plugins`, or `tokamaq-server plugin list` with
  `TOKAMAQ_SERVER_DIR` set to the app's data folder) lists each reason under
  `skipped`, such as "not built" or "needs chat, which is not installed".

## State boundary (v2)

Every table and function declares where its state lives:

- **Server (`.server()`)**: shared workspace state owned by the workspace server
  database. Read/write with `createServer(schema)` (`server.query`,
  `server.mutation`) and `server.action` for server-side effects.
- **Runner (`.runner()`)**: machine-local state owned by a Runner's local
  database (for example, local checkouts or working-tree metadata). Read/write
  with `createRunner(schema)` (`runner.query`, `runner.mutation`) and
  `runner.action` for files and local processes (`ctx.proc`).
- **Window (`state`, `derived`)**: ephemeral UI state such as selection, filter
  text, or open panels. Use `keep: "device"` or `keep: "me"` only when a window
  preference should survive restart.
- **Cross-store references**: use `t.ref(handle)` only within the same store
  (`server -> server` or `runner -> runner`). Use `t.id(handle)` across stores
  (for example, a `.runner()` table referencing a `.server()` thread).
- **Opt-in one-way publication (`.runner().sync()`)**:
  - Plain `.runner()` tables stay local and never sync automatically.
  - Opt in with `.runner().sync()` for single-runner, one-way publication to the
    workspace server (`allowDelete: false`).
  - Any plugin with a `.runner().sync()` table **must** explicitly register a
    private `publication:receive` mutation (`src/server/publication.ts`,
    `export const receive = server.internalMutation(...)`) that authorizes the
    incoming `{ table, record, previous, version }` against `ctx.auth.user` and
    returns `fail(...)` to reject unauthorized writes.
  - In the window, bind the local Runner query and shared server query with
    `published(api.replies.local, api.replies.shared)` and pass that reference to
    `useQuery`. The runtime and transport own publication retry and version
    reconciliation—never write manual retry or merge logic, and never read local
    files or run processes inside queries or mutations.

## Write the plugin

- **Schema & functions** (`src/server`): define tables with `schema`, `table`,
  and `t`, placing each table with `.server()`, `.runner()`, or
  `.runner().sync()`. Bind typed builders with `createServer(schema)` and
  `createRunner(schema)` (or `createTypedFunctions(schema)`). Read the caller
  from `ctx.auth.user` and `ctx.auth.device`, and check authorization before a
  write or inside `publication:receive`. Use `internalQuery`,
  `internalMutation`, or `internalAction` for operations private to this plugin.
  Use the generated `internal` references with `ctx.runQuery`,
  `ctx.runMutation`, or `ctx.runAction`. Queries and mutations cannot request
  `network`, `process`, or `file` capabilities. Return `fail(kind, data)` for
  expected failures and check them with `isFailure`. A mutation that returns
  `fail` rolls back its writes. A caller can handle a nested mutation's failure
  and keep its own writes, or return the failure to roll them back too. An
  action returning `fail` keeps mutations it already ran.
- **HTTP routes**: export `httpAction({ path, handler })` from the server part.
  A route such as `/:profile/*` answers under `/plugins/<id>/`. Check the caller
  in the handler; these routes do not require member sign-in. Use the web
  `Request` and return a `Response`, including a direct `fetch` response to
  stream it. The context provides `ctx.serverUrl`, `ctx.path` and `ctx.params`.
  Use `ctx.runQuery`, `ctx.runMutation`, and `ctx.runAction` with your own
  plugin's generated references. Those calls have no signed-in member.
  Read declared `env:NAME` permissions with `await ctx.env("NAME")`.
  Set `TOKAMAQ_PUBLIC_URL` on the Server to read `ctx.serverUrl`. Core routes
  `/plugins/<id>/<revision>/assets/<name...>` and `/plugins/<id>/reload` take
  precedence. Handle `OPTIONS` yourself if you need CORS. Duplicate headers
  are joined and response `Set-Cookie` is dropped. Pass `request.signal` to
  outbound fetches so they can end on disconnect. Declare the usual network
  permission; each fetch from a fresh host performs its own DNS lookup and,
  for HTTPS, TLS handshake.
- **Runner actions**: use `runner.action({ args, handler })` (lowers to
  `on: "caller"`) for files and programs on the person's computer. Use
  `ctx.proc([program, ...args], { cwd })` for programs and `ctx.signal` for
  cancellation. Call public server functions with their generated references;
  those calls use the same session as the window.
- **Window** (`src/client/api.tsx`): read server data with `useQuery(ref, args)`
  (omit `args` for no-arg queries), Runner data with
  `useQuery(ref, args, { on: "caller" })` (or `{ on: machineId }`), and
  published data with `useQuery(published(localRef, sharedRef), args)`. Write
  with `useMutation(ref)` or `useMutation(ref, { on: "caller" })`, and run
  actions with `useAction(ref)` (handling `noMachine` when no Runner is
  available). Use `auth.me()` to read the signed-in member.
  Export a page with `view({ route: "/", title: "Editor" }, () => <Editor />)`.
  Write plain JSX. A build generates a typed `find` function on the client entry.
  A dependent plugin imports `plugin:<id>/client` and exports an action such as
  `after(owner.find("button", { in: "Editor" }), Tools)`.
  A static `data-part` or `id` supplies the element name when present. Narrow
  a name with literal `type`, `href`, `role`, or `aria` filters, such as
  `find("button", { aria: { label: "Stop" } })`. They match only static string
  attributes; `nth` counts the remaining matches. Both builds warn and ask
  for `data-part` when a search reaches a plain tag with no static name.
  The actions are `before`, `after`, `prepend`, `append`, `layer`, `attrs`, and `hide`.
  Use `layer(target, (props, Original) => <Original>New text</Original>)` to change
  contents while keeping the owner's markup. `<Original />` draws the next layer
  (or the owner); draw it at most once. Use `<Original.Children />` once inside
  `<Original>` to keep the children supplied by an outer layer or the owner's
  children with inside additions. If no layer draws the original element, it
  unloads. Layers stack by install order; `before` and `after` stay outside the stack.
  Use `attrs(target, (props, current) => ({ title: props.label }))` to set typed
  HTML attributes or component props. Classes merge; other defined values
  override in install order, then `order`, plugin ID, and export name. Read
  `current` to combine with earlier values. `<Original class="dim" />` applies
  after `attrs` if the owner is drawn. Identifiers, refs, contents, event handlers,
  and function props cannot be changed as attributes.
  Use `{ when: (props) => … }` on an action to apply it only to matching
  component instances.
  Use `attach(owner.find("Editor"), TrackEditor)` to run a component for each
  mounted instance of a named render function. Unlike placements, the search
  matches render functions. The attachment gets live props and can use effects,
  cleanup, context and regions; its JSX is not drawn in place. Hiding or
  layering an element inside the render function leaves it running.
  The view's **Plugin alerts** list reports skipped searches, layers that omit
  `Original` and cover another plugin's actions, hides that remove another
  plugin's actions, and failures in additions, layers, attribute callbacks,
  attachments, or `when`. Attribute alerts also report covered attributes,
  overwrites without reading `current`, forbidden attributes, and owners
  that need a rebuild. Cover and hide alerts clear when the action stops
  causing the loss. Failure alerts clear when the plugin is removed or reloaded.
  Use `state` for window values, `derived` for computed values, and
  `keep: "device"` or `keep: "me"` when a value needs to survive a restart.
- **Files**: declare a file field with `v.file({ accept, maxSize })`; its value
  is a file id. Open an upload in a mutation, send the bytes from the window,
  then save the id in a row:

  ```ts
  // src/server: mutation
  const { url } = await ctx.storage.upload("attachments.file", { name });
  // src/client: window
  const { id } = await sendFile(url, file); // from "@tokamaq/sdk/client"; resumes by itself
  await client.mutation(api.attachments.add, { name: file.name, file: id });
  // src/server: query
  const link = await ctx.storage.url(row.file);
  ```

  Queries and mutations read file records with `ctx.storage.get`, `byPath`,
  `list` and `url`; these are live like rows. `ctx.storage.delete` is a
  mutation call. Server actions and HTTP routes also have `text`, `bytes` and
  `store`. Caller actions also have `uploadFile` and `downloadTo`.
  - Do pack many small files into one file (zip, tar, a Git pack) before
    upload. Storage does not do it for you.
  - Do save file ids in rows, never URLs.
  - Do set `accept` and `maxSize` on every `v.file()` field. The default limit
    is 100 MB.
  - Do use `ctx.storage.uploadFile(path, "table.field")` and
    `ctx.storage.downloadTo(id, path)` in a caller action for files on a
    person's disk. Paths are absolute. `downloadTo` checks the SHA-256 and
    leaves no partial file.
  - Do delete files you no longer need. Deleting a row does not delete its
    file.
  - Don't treat a link as private: anyone who has it can read the file.
  - Don't read big files with `text` or `bytes` in an action (32 MiB limit);
    use the link.
  - Don't change a file: upload a new one and switch the id.

- **Contracts**: export a typed `contract<T>("name")` from `src/contracts.ts`.
  A provider declares the owner in `depends` or `optional`, imports
  `plugin:<id>/contracts`, and exports `provide(key, implementation)`. The
  owner calls `key.list(ctx)` or `key.get(id, ctx)` from an action, and leaves `ctx` out in a query or mutation. For a Runner
  contract add `{ on: "caller" }` and use caller actions for members that need a
  Runner context.
  An optional provider may copy the owner's declaration to `contracts/<id>.ts`;
  keep it byte-identical. For membership changes, use `onMember` with the
  event from `plugin:auth/contracts`.
