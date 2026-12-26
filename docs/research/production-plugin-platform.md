# What if a Tokamak plugin were a small app that works while you sleep?

2026-12-12 · Design exploration, not an accepted SDK or migration. Examples are hypothetical TypeScript. [Execution evidence](hosted-agent-execution-evidence.md) · [Earlier plugin design](plugin-api-v2.md) · [TKM-407](https://linear.app/pixelscortex/issue/TKM-407)

**What I would sell:** install a feature in a workspace, connect your own tools, let it do work on your behalf, and see what happened from any device. A plugin can add a page, a button inside another plugin, a tool for an agent, or an automation. It can be useful with no page, no agent, or no cloud. Installing it should never provision a permanent computer.

Imagine installing **Issue Watch**. On the first day it is a live list of Linear issues in Tokamak. Then you turn on “Check hourly and draft a fix for new regressions.” A coworker can see a shared fix without using your Linear login. A second plugin can add “Ask before spending over $2.” You can open a draft on your laptop after it ran in the cloud. Those are five tests of the same design.

## What we have to work with

The design checkout predates the cloud experiment. I used the sibling cloud workspace at server `e8bbbfb16`, plugins `26bf84c` plus in-progress changes. The prototype observations below are a snapshot, not claims about a release. Paths in this table are relative to the named checkout.

| Existing behavior                                                                                                                                                                                                                                                                  | Implication                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server: `packages/runner/README.md:161`, `packages/sdk/README.md:277`. A headless Runner connects out. A machine owned by a plugin can execute only that plugin's actions. Matching builds must already be installed. A disconnect yields `machineLost`; reconnect doesn't replay. | Preserve outbound attachment. A sandbox plugin cannot just dispatch AI's private actions onto its machine. Either launch an approved standalone executor, or give the owning agent plugin a scoped way to bind the machine. Distribute exact builds separately. |
| Plugins: `plugins/ai/src/server/turns.ts:257` checks message author, device, active Turn and queue. `finish` at line 780 writes the Chat reply and closes steps.                                                                                                                   | There is already an owner for conversational work. Count a cloud Turn in the same queue and use the same finalization rules.                                                                                                                                    |
| Prototype: `plugins/sandbox/src/server/sandbox.ts:33` checks for existing Turns but writes a separate job with a truncated text history. `workers/sandbox/launch.mjs` calls CLIs directly.                                                                                         | Useful proof of remote prompting. A second desktop Turn could start unless both entry points reserve the same writer. A prompt copy is not a transfer of files, tools, or session state.                                                                        |
| Prototype: `workers/sandbox/main.mjs:15` awaits execution in the claim loop. `job.mjs:32` destroys before delivering the result. `daytona.mjs:8` already sets a hard TTL.                                                                                                          | One slow job holds this coordinator. A lost final callback can lose the result; a delete error can report good work as failed. Use bounded parallel claims. Save the outcome **before** cleanup and track cleanup separately.                                   |
| Server: `packages/sdk/README.md:482`. Caller grants expire within six hours and are invalidated on restart, plugin reload and revocation. A connected hosted Runner cannot mint them.                                                                                              | A saved schedule needs durable, revocable permission independent of any current grant. A key minted at installation will not run next week's task.                                                                                                              |

These are good reasons to separate the **decision to do work** from the **attempt to execute it**. One Turn might take two attempts. One hourly check might produce zero Turns.

The smallest useful change is in the AI plugin. Its existing `turns.enqueue` (line 118) already saves the Chat message and queued Turn together. Extend that path with an execution choice. Preserve **who asked** (member and originating device or automation) separately from **who can write now** (the authorized executor and attempt number). The sandbox plugin supplies capacity; it should not need a list of supported agents, know how to serialize Chat, or maintain a competing Thread queue. Agent plugins supply launch and resume details. The runtime just knows how to authorize, dispatch and record an invocation.

## Four ways to build the product

**1. Keep the workspace server; rent the computers.** This is my pick for the current goal. Keep trusted first-party plugins and the existing desktop. The always-reachable process on Coolify handles requests, admits work, checks permissions and records progress. It runs no agent CLIs. One external timer can wake a small dispatcher. Use a prebuilt [Daytona snapshot](https://www.daytona.io/docs/en/snapshots/) containing tools but no user data. Allocate a fresh sandbox when a Turn requires it. This preserves existing agent integrations and machine-independent plugins. You own recovery, bundles, live progress and process supervision. A 1 GB server is a place to try coordination for a personal workspace, not a measured multi-tenant capacity target.

**2. Rent the agent loop as well.** [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/scheduled-deployments) can start scheduled sessions with budgets; [OpenAI's Agents API](https://developers.openai.com/api/docs/guides/agents-api/sessions/automations) can start or continue a managed Codex session. Attractive for “every morning, summarize changes” where the product is the result. These are not the user's desktop CLI session. Provider session, tool, approval and billing semantics differ. Claude's scheduled starts can jitter by up to nine minutes and a rate-limited start is recorded without retry. OpenAI may wait behind active work. A successful delivery is not a successful Turn. For a schedule wholly owned by one provider, mirror its IDs and events. For interchangeable providers or a shared Thread, let Tokamak own scheduling and invoke providers on demand. **Never arm two timers for the same automation.**

**3. Give each member a private Runner.** Let people attach their own machine or self-hosted VM to the same workspace. A user can keep an official sign-in there, use a local MCP and retain build caches, subject to provider support. The cloud queues work; a sleeping or disconnected machine means “waiting for your machine.” A stopped disk is not a live process. This option is useful for data that cannot leave a network and for subscriptions that cannot move. Never silently substitute another member's identity or bill a paid API if the machine is unavailable.

**4. Become a host for third-party mini-apps.** A much bigger bet if anyone can upload code. [Cloudflare Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/) let a supervisor load code with selected bindings and network access. [Durable Object Facets](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/) give a child its own SQLite database. This maps unusually well to a workspace supervising an installed plugin. [Their Scheduler](https://developers.cloudflare.com/agents/runtime/capabilities/scheduler/) persists callbacks across eviction. Run the lightweight plugin there; heavy programs still need a sandbox. The price is architectural: independent stores cannot offer Tokamak's current synchronous rollback across plugins without another shared transaction owner. Good for isolated extensions; a poor transparent substitute for the existing plugin kernel.

These choices can coexist underneath a single Thread. Choose **who owns the agent loop**, **where its tools run**, and **whose account pays** separately. For instance, [Anthropic can run the loop while your own worker runs tools](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes). “Agent provider” and “sandbox provider” should not be synonyms.

## What actually happens at 09:00

1. **Wake a function.** A scheduler plugin owns cron syntax, time zone, holidays, missed ticks and overlap policy. A replacement could use a webhook, a queue, or a calendar. The host needs only a durable request to deliver a named function at or after a time, or an authenticated external delivery. [Laravel uses one cron entry](https://laravel.com/rust/docs/scheduling); [Trigger.dev supports dynamic per-user schedules](https://trigger.dev/docs/tasks/scheduled). A single minute tick plus indexed due rows is sufficient initially. Advance the due date and save a unique occurrence together, keyed by installation, schedule version and intended UTC instant. A late retry uses the original instant. For “check for changes” combine missed ticks into one catch-up; for a monthly report preserve the period.
2. **Ask if anything changed.** Verify the current grant and look for new issues using the connection's cursor. Where permitted, a signed [Linear webhook](https://linear.app/developers/webhooks) can flag a change immediately. Verify, record the delivery ID and acknowledge promptly. Keep an occasional reconciliation scan; webhooks can be disabled. Do not require admin permissions just to get a personal digest. Deduplicate the meaningful change (rule + source item + relevant revision), not only the delivery. Avoid reacting to the agent's own comment. Empty check: update cursor, finish. No model or sandbox.
3. **Accept work once.** In one transaction record the observed revision and a Turn queued through AI, with its input version, member, selected Profile, approved plugin builds and limits. For a busy Thread queue behind the current writer or coalesce by rule. Never advance the cursor past work that has not been durably accepted. A pending Turn can itself be the dispatch record. If using a separate broker, write an [outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) in that transaction and relay it after commit. No dual write to two databases.
4. **Lease an attempt.** Only head-of-queue work can claim the Thread. Check member, spend, concurrency and tool availability again. Record a monotonically increasing attempt number, deadline and provider request identity before provisioning. Start, attach or reconcile by that identity; issue short-lived credentials for that attempt. A heartbeat renews the lease, not the budget. Reject updates from older attempts, including late completions. Never hold a DB transaction open while calling the provider.
5. **Leave a trail another device can read.** Append ordered progress in batches, save the reply, and upload any patch against the pinned base version. Verify artifact hashes. A window closing only removes its subscription. For Ask first, persist the exact proposed action and native continuation details. Resume only if the executor supports it; otherwise stop at a safe checkpoint or show “needs a new attempt.” Never pretend a process can be reconstituted from chat text.
6. **Commit success, then release resources.** Publish the final reply, version reference and outcome in one commit for the current attempt. Revoke access and delete the sandbox. A separate cleanup record can be retried by a sweeper. [Daytona's wall-clock TTL](https://www.daytona.io/docs/en/sandboxes/#wall-clock-ttl) is the last line of defense if the coordinator dies. It is not a substitute for saving work.

| What goes wrong                                                            | What the member should see                                                                                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Coordinator crashes after provider creation, before saving the provider ID | “Checking cloud run.” Look up the tagged attempt or use the provider's idempotent create. If its fate is unknown, do not immediately launch a duplicate elsewhere. |
| Runner loses connectivity after sending an email                           | “Checking delivery.” Reconcile against a provider receipt or idempotency key. Without either, request a decision before sending again. A lease cannot unsend mail. |
| Laptop edited files while the sandbox worked                               | Show a proposed version or a fork against the common base. Never overwrite local edits.                                                                            |
| Admin removes the member or a build asks for new permissions               | Revoke grants and prevent further dispatch or tool calls. Cancel active work where supported; require new consent before widening access.                          |
| Sandbox deletion fails after a good result                                 | Show the finished reply. Retry cleanup and alert on lingering resource cost, never rerun the agent.                                                                |

### The router's first decision should be whether to provision anything

For code work, filter by required tools, architecture, approved region, isolation, network rules, checkpoint format and available budget. Then compare expected cost to **finish**: provisioning + restore + compute + storage + transfer + retry risk + waiting. A cheap cold machine can lose to a warm one. Keep an active attempt pinned; only move at a verified checkpoint. Start with one provider and record these measurements. Keep a portable bundle (base commit, permitted diff and untracked files, artifact hashes, tool manifest, versioned context). A vendor's memory snapshot can accelerate resume there; it is not a portable interchange format.

For scale, imagine 1,000 hourly rules, 30 days, 10% with new work. At [Daytona's posted rates](https://www.daytona.io/pricing), 2 vCPU and 4 GiB cost $0.1656 per reserved hour. Assume 30 billed seconds per empty check and 180 per useful run, including transitions. Starting every time costs about **$1,490** in CPU + RAM. Filtering first costs **$596**. The all-in difference depends on check costs, tokens, storage and traffic. The larger operational difference is avoiding 648,000 launches. Spread non-urgent work across its permitted window and cap concurrency per workspace and provider. [Billing by state](https://www.daytona.io/docs/en/billing/).

## What should it feel like to write a plugin?

The idea I would borrow from [Laravel Rust](https://laravel.com/rust) is that a model, a policy, a page and a queued job feel like parts of one app. The most interesting detail is [Inertia](https://laravel.com/rust/docs/inertia): a server handler chooses a page and supplies props. **Tokamak can make those props live and let other plugins contribute to the page.** No Rust requirement for authors, and no need to run an HTTP listener per plugin.

Try three interfaces on the same feature. These are alternatives, not three separate frameworks to ship.

### A. Routes as the interface

```ts
const app = plugin("issues")
  .get("/inbox", (c) => c.page("Inbox", { issues: c.models.Issue.mine() }))
  .post("/issues/:id/draft", (c) => c.enqueue(draft, c.params.id))
  .post("/hooks/linear", verifiedLinearWebhook);
```

[Hono RPC](https://hono.dev/docs/guides/rpc) infers inputs from validators and outputs from handlers. This design gives web developers familiar middleware, ordinary requests and a natural home for callbacks. It gets weaker when another plugin must veto a write inside the same transaction, when an agent needs a typed tool, or when a page must update live. HTTP verbs alone prove none of those properties. Use routes at the edge for OAuth, webhooks, downloads and public integrations.

### B. Models as the interface

```tsx
const issues = useLive(Issue.mine().where({ state: "open" }));
await Issue.byId(id).requestDraft();
```

Best leverage for tables, notes and settings. Generate read-only handles in the Window; authorize the method on the server. An ORM is excellent **inside** a plugin. An unrestricted remote ORM turns the storage layout into a public contract, makes upgrades harder, and forces the runtime to secure and sync arbitrary joins. Limit the exposed scopes; don't export database access. A multi-hour workflow also fits poorly as a model save.

### C. Pages with live props, plus named work (my pick)

```text
issue-watch/
  plugin.ts             dependencies, contributions, capabilities
  server/issues.ts      models, policies, live reads, commands
  server/check.ts       scheduled work and external calls
  window/Inbox.tsx      Solid page or a contribution to Chat
  runner/               optional; only if this app itself needs files or programs
```

```ts
// server/issues.ts — framework supplies a scoped model handle.
export const inbox = live(({ Issue, member }) => Issue.visibleTo(member).where({ state: "open" }).latest(50));

export const draft = command({ id: Issue.id }, async (tx, { id }) => {
  const issue = await tx.Issue.require(id, "draft");
  return tx.ai.enqueue({
    thread: issue.thread,
    prompt: "Draft a fix for " + issue.key,
    key: [issue.id, issue.sourceRevision, "draft"],
  });
});
```

```tsx
// window/Inbox.tsx — generated references, no server implementation in the bundle.
export default page("/issues", { issues: api.inbox }, ({ issues }) => (
  <For each={issues()}>
    {(issue) => <button onClick={() => api.draft({ id: issue.id })}>Draft a fix for {issue.key}</button>}
  </For>
));
```

```ts
// server/check.ts — illustrative. One approved connection per rule.
export const check = job(async (ctx) => {
  const batch = await ctx.linear.changesSince(ctx.cursor);
  await ctx.commit(async (tx) => {
    for (const change of batch.items) {
      const issue = await tx.Issue.applyIfNewer(change);
      if (issue?.needsFix) await tx.call(draft, { id: issue.id });
    }
    await tx.advanceCursor(batch.next);
  });
});

// Expose opt-in entry points. Registration by itself grants nobody access.
schedule.offer(check, { every: "1h", overlap: "coalesce" });
tools.offer(draft, { name: "draft_fix" });
chat.toolbar.offer(draft, { label: "Draft fix", when: hasLinkedIssue, args: linkedIssueId });
```

The server validates input and rechecks access whichever entry point invokes the command. The first call gets a receipt; a duplicate for the same installation, actor, connection, issue and revision gets the existing receipt. A deliberate second draft needs a new intent. The command can be called within the importing transaction. `tx.ai.enqueue` is a typed call into the AI plugin, not built-in knowledge of Claude. An app that just shows a page need not learn about jobs.

**What the implementation keeps behind that interface:**

| What the author writes                   | What the host guarantees                                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live` or a page's read-only loader      | A query that can be rerun and subscribed to. A page may combine multiple independent reads. Use one read when values must share a snapshot.                                           |
| `command` or a model method              | A validated mutation. Its database changes, compatible hooks and pending work commit together. No network/process effects inside a retryable transaction.                             |
| `job`                                    | Durable intent followed by one or more attempts. Each attempt can use existing actions; persistence, retry rules and completion are new. A short immediate action can stay an action. |
| `route`, `schedule.offer`, `tools.offer` | Different ways to reach the same operation with different caller checks. Exporting a function does not make it public to the internet or every agent.                                 |

No automatic inference from whether a function happens to call `fetch`. The host must know **before** execution whether it can repeat it. Keep the existing function kinds as the compiled representation and existing plugins working. Generate bound calls so the Window rarely spells `client.mutation` or `client.action`. Keep placement choices in the execution policy except where a feature genuinely depends on a specific machine.

Locality test: swapping Daytona for another executor changes no app code. Adding a budget plugin should hook AI's admission command once, covering the toolbar, schedule and tool. A provider denying access should change the available execution choices, not require a new desktop build.

## What WorkOS can take off the table

| Question                               | Make it somebody's explicit job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who signed into Tokamak?               | [AuthKit](https://workos.com/docs/authkit/users-organizations) for hosted login, invitations and organization membership. Start with one organization per shared workspace if the membership sets coincide. Use a server callback for web or [PKCE for a native public client](https://workos.com/docs/reference/authkit/authentication/get-authorization-url). Verify the [session](https://workos.com/docs/authkit/sessions) at a trusted gateway, map external identity to an internal Member and Device, propagate revocation. Keep the existing local identity path. |
| May this member connect Linear?        | [WorkOS Pipes](https://workos.com/docs/pipes) can manage the consent and refresh lifecycle; there is a [Linear example](https://workos.com/blog/fetch-data-from-linear-with-pipes-tutorial). Use personal connections by default. Organization-shared connections should be an explicit admin choice. A Profile references connection IDs and usage policy.                                                                                                                                                                                                               |
| Who can call which tool?               | Tokamak. Authorize a named operation and validated arguments, then call [Pipes Relay](https://workos.com/docs/pipes/relay) from trusted code where supported. The Relay API key is environment-wide. Keep it outside every plugin and sandbox. Derive the user and organization from the active attempt. A raw GraphQL endpoint allows many operations at one URL; a host allowlist alone cannot implement “read issues only.”                                                                                                                                            |
| Which direction does MCP go?           | [WorkOS Connect](https://workos.com/docs/authkit/mcp) can authorize external callers of **our** MCP server. Calling someone else's MCP server is a different problem. For arbitrary servers needing dynamic discovery, evaluate [Nango's generic MCP integration](https://nango.dev/docs/api-integrations/mcp-generic) against the actual servers. A desktop-only stdio tool still needs a reachable Runner.                                                                                                                                                              |
| May an automation act while I am away? | At activation record the member, workspace, installation, allowed operation, Profile, connections, allowed tools, spending/time ceilings, expiry and revocation. On each attempt intersect this with current membership and current policy. A short-lived token represents this decision. [WorkOS Agent Blueprints](https://workos.com/docs/authkit/agent-blueprints) can supply scoped first-party identities if enabled; they do not supply third-party model usage rights.                                                                                             |

Do not make “Connect Claude” a promise to transport a consumer session. [Anthropic's rules](https://code.claude.com/docs/en/legal-and-compliance) distinguish direct sign-in inside unmodified hosted Claude Code under stated conditions from collecting, storing or intermediating credentials. [OpenAI's local plan flow](https://developers.openai.com/siwc/token-sharing-open-source) directs paid or remote apps to separate onboarding. [Antigravity](https://antigravity.google/docs/faq/) permits official headless use but restricts credential extraction and proxying. Keep provider support explicit: native personal sign-in, API-backed cloud work, or an approved hosted integration. If a configuration cannot run unattended, say so when the member enables a rule. Charge for the workspace and execution separately from inference where the provider requires direct billing.

## Where I would draw the storage seam

The deciding question is **what must roll back together?** In the current SDK, another plugin's trigger can veto a write, and a typed reference can cascade deletes. See the cloud checkout's `packages/sdk/README.md:1406` and `packages/server/src/data/README.md:54`. [Convex Components](https://docs.convex.dev/components/understanding) demonstrate the useful combination of private data and transactional calls across modules. If that promise stays, keep the affected state under one transaction owner. One private database per plugin changes that promise.

- **Existing store:** fine for testing the execution model. Persist pending work beside the Turn. Do not start a database rewrite just to prove that a laptop can close.
- **Managed Postgres:** my default for a fresh hosted version. Workspace-scoped membership, unique occurrence keys, ordered events, spend reservations and dispatch records can transact together. Use a restricted database role, [row policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) for defense in depth, indexes and tenant-scoped uniqueness. For trusted curated apps, ordinary migrated tables are fine. For arbitrary installed schemas, prefer a host-owned typed record namespace and declared indexes over giving plugins DDL. Keep trusted transaction handlers close to the database; a remote round trip per ORM call inside nested hooks is a migration risk. [Claiming queue rows](https://www.postgresql.org/docs/current/sql-select.html) or [managed Postgres queues](https://supabase.com/docs/guides/queues/pgmq) are viable; neither ensures exactly-once email delivery.
- **Turso:** compelling for a portable workspace database and local operation. [Sync](https://docs.turso.tech/sync/usage) moves state between local and remote stores; [partial sync](https://docs.turso.tech/sync/partial) lazily fetches database pages. This is not a per-member authorization filter. Don't replicate everyone's private tools, drafts and tokens onto every laptop. If offline reads are core, compare against [PowerSync's filtered streams](https://docs.powersync.com/sync/streams/overview) with real authorization changes.
- **SurrealDB Cloud:** possible, but the current store opens low-level KVS, datastore and index crates directly, not a remote SurrealQL connection. Re-express transactions and invalidation; [live queries and replay are different mechanisms](https://surrealdb.com/docs/learn/querying/real-time/real-time-best-practices). [The FAQ](https://surrealdb.com/license) and [4.0.0 license file](https://github.com/surrealdb/surrealdb/blob/v4.0.0/LICENSE) focus on third parties creating, managing or controlling schemas or tables in a database service, not simply writing a custom runtime. The local 4.0.0 crate license files have that language too. Ask about customers uploading plugins with their own schemas, including under the proposed Cloud agreement, before assuming either outcome.
- **Object storage:** add [R2 or equivalent](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) for large artifacts, plugin bundles and patches when another machine needs them. Use scoped upload/download URLs and store verified references in the database. A durable volume plus backups can serve the first workspace.

**What sync means here:** replace a list with a new authorized snapshot on reconnect. For progress, resume after a sequence number and deduplicate, falling back to a snapshot plus tail if history expired. On access loss clear cached data and deny new reads. A disposable Runner needs its assigned inputs and a place to upload outputs, not a workspace replica. If a human keeps editing a diverged Thread offline, [fork and consolidate](https://linear.app/pixelscortex/issue/TKM-132) instead of replaying arbitrary agent effects. [Earlier comparison](realtime-patterns-evidence.md).

## What changes between your own server and a platform?

**A workspace becomes an installation record, not a permanent VM.** Keep the current one-server-per-workspace model for a small private test. When offering hosted signup, a directory maps a verified identity to memberships and routes each workspace to its active server. Persist the installed build set, capabilities, schema version and schedule ownership. Start with one active authority per workspace; coordinate takeover before a replacement can write. Later a pool can activate workspaces on demand if the directory and scheduler can wake them. A database URL alone does not virtualize the plugin registry, subscriptions or process caches. [Forge's tenant guidance](https://developer.atlassian.com/platform/forge/tenant-data-isolation/) is a useful example of why reused globals matter.

**Decide how much you trust a plugin before promising a marketplace.** First-party plugins can keep deep hooks and native Solid composition. An arbitrary upload that can intercept every function or read every DOM element can see far more than its own tables. For untrusted code, expose explicit contributions and handle-based calls, restrict egress, and use isolated origins with a validated bridge or host-rendered UI. Compare [Shopify App Home](https://shopify.dev/docs/api/app-home/latest) and [Forge resolvers](https://developer.atlassian.com/platform/forge/runtime-reference/forge-resolver/). A signed build identifies the publisher; it doesn't justify every permission. Installing for a workspace should never silently activate a member's personal connections.

**Deploy a build, not a moving folder.** Resolve one compatible set of Window, server and optional Runner bundles. Keep running attempts pinned to the original set or stop explicitly if it is revoked. Stage additive schema changes, activate only after validation, and delay destructive changes until old runs drain. Develop against a separate preview workspace with synthetic data, separate OAuth callbacks and no live schedules by default. Test a single rule manually. Promote the same artifact hash. A self-hosted install can use the same package and a local timer without a SaaS account.

## The experiment that would change my mind

Take Issue Watch through a real [thread handoff](https://linear.app/pixelscortex/issue/TKM-395). Use two members, distinct connections and one Thread. Deliver one change twice, close the laptop, restart the coordinator just after sandbox creation, then drop the final acknowledgment. Open the Thread on another device. Expect one accepted Turn, one published patch, attributable cost and no leaked credentials. Try a competing desktop Turn, revoke the grant mid-run, and leave the next tick empty. Expect orderly queuing, no new privileged calls after revocation and no new sandbox for the empty check.

If a managed agent can do that with the required tools and approvals, use it for that class of work. If exact CLI behavior, code handoff or a local-only dependency breaks, use a Runner. If the hardest part is shipping third-party plugins safely, prioritize the isolation design before investing in provider routing. These are proposed tests, not observed production results.
