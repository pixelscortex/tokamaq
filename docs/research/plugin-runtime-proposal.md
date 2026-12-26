# Tokamaq: what changes for plugins and the engine

**Proposal · 12 December 2026 · 6 min read.** This describes planned changes. The example syntax is illustrative.

**A plugin should be able to add one button, extend another plugin, or run a whole application.** All three use the same plugin format. The Rust engine enforces what code can do. The TypeScript SDK makes those rules easy to use. Plugins decide what the feature means.

For example, a Build plugin should be able to rent a Linux machine, stream compiler output and save an artifact **without installing Chat, AI or MCP**. Today Sandbox requires all three. That dependency is the clearest example of what needs to change.

## What changes, and who owns it?

| Area        | Today                                                                                                 | Proposed change                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Engine      | Rust and QuickJS run plugin code, route calls and track reads.                                        | Let a machine owner authorize a specific action from another plugin. Standardize progress streams and cancellation.      |
| SDK         | Plugins declare queries, mutations, actions, contracts and window extensions.                         | Generate typed links between models. Check plugin imports, contract implementations and window targets at build time.    |
| Window      | Plugins can extend elements exposed by other plugins. A package can bundle many additions together.   | Let people keep a change on one device and load or disable each addition independently. Rendering stays in the client.   |
| Hosted data | The server uses SurrealDB’s internal storage and index code directly. Files live beside the database. | Use the official Rust SDK with dedicated SurrealDB Cloud. Put file contents in R2. Keep the same plugin-facing file IDs. |
| Sandbox     | One plugin combines disposable compute with hosted agent turns.                                       | Separate renting a machine from deciding what to run on it.                                                              |

**Where a new feature goes:** start in a plugin. Put reusable conveniences in the SDK. Change the engine when only the host can enforce a guarantee, such as stopping an unauthorized call before it runs.

## How plugins fit together

- **Call a known plugin.** A calendar uses `ctx.use(tasks).inbox()` to read the member’s tasks in one call. Tasks owns the query, permissions and private tables.
- **Offer an implementation.** AI defines the `agent` contract. Claude and Codex each use `provide` to implement it. A new provider can appear without editing AI or Rust.
- **Extend a window.** Chat exposes a named element in its composer. Another plugin adds a progress bar there. Chat knows nothing about builds.

A bridge is an ordinary plugin that connects two others. Code can work on a local folder; installing Code Sync adds sharing. Removing Code Sync should also remove its Git remote requirement. The same rule applies to AI and Sandbox.

A personal tweak should end at **Keep on this device**. Save the editable source and last working version locally. A visual tweak needs no repository, workspace install or server code of its own. If Chat later removes the element, disable that one addition and explain why. For this to work, the builder must check and package additions separately. Hiding a broken addition after loading the entire bundle is too late.

## What a live feature looks like

Keep the current names. A **query** reads data once or stays live. A **mutation** commits a change atomically. An **action** can do outside work, such as starting a program. A **stream** carries temporary progress; use a mutation to save results that must survive a disconnect.

```ts
// Tasks plugin, server. Proposed shorthand; the host supplies the member.
export const inbox = query(async ({ db, me }) => {
  const open = db.tasks.where({ assignee: me.id, done: false });
  return {
    items: await open.orderBy("updatedAt", "desc").take(50),
    total: await open.count(),
  };
});

// In the window, using the generated reference:
const result = useLive(api.inbox());
```

The window renders the latest 50 tasks and the total from one database snapshot. Independent queries can refresh at different times. Live results keep viewers up to date; concurrent text editing still needs its own conflict rules.

**What happens when the inbox is empty and someone assigns the first task?**

1. The server remembers the filter, even though no task matched. It also tracks reads made through other plugins, including permission checks.
2. The assignment mutation saves the change and advances a workspace revision in the same transaction. A rollback publishes nothing.
3. Tokamaq reruns affected queries as the viewing member. A changed result replaces the old one. Losing access clears the old data.
4. If a change arrives during the first read, the server catches up before treating the result as current. On reconnect or a missing revision, it reads a fresh authorized snapshot.

**SurrealDB finds records. Tokamaq decides which open views need another read.** A typed reference handles ordinary links. For richer relationships, the SDK can expose a graph path such as `person.assignedTasks()`. Neither needs an explicit join or a public `relation()` declaration at the call site.

For complex searches and aggregations, expose reviewed, parameterized SurrealQL through a server function. Enforce access there and validate results at runtime. If Tokamaq cannot prove which records matter, refresh on changes to the relevant tables or, as a fallback, the workspace. This costs more reads but avoids silently stale results. A graph query must also track the edges: assigning a task can change the answer without changing either endpoint.

## Where the data lives

Use one logical database per workspace on **dedicated SurrealDB Cloud**. Plugin tables stay private. Shared storage lets authorized nested calls participate in the same transaction. The window never receives database credentials. Start with one server coordinating writes per workspace; multiple writers would need a reliable way to recover missed changes. Native `LIVE SELECT` is optional.

Keep file IDs, ownership and metadata in SurrealDB. Store the bytes in **Cloudflare R2**. Finish the upload before publishing its file record, and clean up abandoned uploads. R2 and SurrealDB cannot commit together. Local installs can keep files on disk behind the same interface.

The [current store](../../packages/server/src/data/README.md) bypasses the SurrealQL planner. Existing rows, links and files need an explicit export and import. The [live-query research](live-functions-on-surrealdb.md) includes the graph experiment and the reasons for deferring Earth and Turso.

## How a remote run would work

**Isolating plugin code is a host responsibility. Renting a disposable computer is a plugin feature.** A Runner executes actions on a machine. A provider creates and deletes the computer. These are separate jobs.

Today the [Sandbox plugin](https://github.com/pixelscortex/tokamaq-plugins/blob/1be251857b7c3ac87ca0cf8c90997f34f741e5de/plugins/sandbox/plugin.ts) submits an agent request to a coordinator. A connected worker can provision Daytona. That path does not move a local checkout or a running process. The [machine interface](https://github.com/pixelscortex/tokamaq/blob/37c31715481a41936ae713897f1f2eb0586b2465/packages/sdk/README.md#run-actions-on-a-sandbox-machine) is separate: only the plugin that owns a machine can run its actions there. Knowing the machine ID grants no access.

The proposed build flow uses the same action interface on the caller’s computer or an authorized remote Runner:

1. **Build** requests a Linux environment. **Sandbox** defines the provider contract. A Daytona adapter implements it by starting a machine with a Runner and the required plugin build.
2. **Sandbox** grants Build temporary access. The host checks the member, machine, plugin, action and expiry before dispatch. Other plugins still cannot use the machine.
3. **Build** supplies its inputs, streams progress to the window and saves the artifact through the file interface. It stores the final status so reopening the window works.
4. **Sandbox** revokes access and releases the machine on completion, cancellation or expiry. It retries failed cleanup. A lost connection alone must never silently replay the build.

For an agent turn, an **AI–Sandbox bridge** supplies the thread context, selected profile and permitted tools instead. AI owns the turn. The engine sees an authorized action. A scheduled run can invoke the same action without keeping a machine awake between runs.

## Suggested order of work

1. **Separate Sandbox from AI.** Prove a non-AI plugin can run on a disposable machine, cancellation releases it, and an unrelated plugin cannot use it.
2. **Move one disposable workspace to Cloud and R2.** Verify record IDs, file hashes, permissions, rollback and live updates with two members. Rehearse restoring the original workspace before switching over.
3. **Ship the shorter SDK syntax and independent window additions.** Keep existing plugins working. Break one extension deliberately and verify its siblings still load.
