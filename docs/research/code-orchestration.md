# How should Code coordinate independent agents?

Design proposal, 2026-12-17. Source paths below are relative to the local tokamaq-plugins checkout under plugins/ (base f88428d, working changes present). This is a source review. No running thread inventory was queried.

## What exists

- Code stores named projects per user and device. Creation requires a folder. The group list can also infer a project from a path, which explains why a single checkout can look like a permanent project. Explicit scope wins. See code/src/server/projects.ts and code/src/shared/project-groups.ts.
- In code/src/client/pages/code.tsx, startInProject starts in repos[0], attaches each remaining folder, then announces the send. code/src/server/repo-data.ts requires a primary binding or worktree to attach extras. code/src/server/hooks.ts describes all roots to the agent but snapshots turn.folder. A second attached checkout can therefore be edited outside that snapshot.
- ai/src/server/threads.ts serves statuses for up to 500 supplied IDs and shows up to five recent helpers per active turn. This is a display query. ai/src/server/tasks.ts and task-data.ts scope delegation to the parent. task-lifecycle.ts builds a bounded completion summary from reply and change data. Native provider helpers and Tokamaq delegated threads have different visibility and control.
- ai/src/server/task-limits.ts allows two concurrent children and four total per parent turn. Shared execution requires Full access. code/src/server/worktrees.ts starts a delegated worktree from the primary repository's HEAD, so a child can miss the parent's uncommitted fix. code/src/local/worktrees.ts guards removal. closeWorktree forgets the record even when removal leaves a warning.
- ai/src/contracts.ts already offers turn hooks for context changes, restoration, notes and lifecycle. The Codex adapter in codex/src/server/turn-input.ts builds text and image inputs and recognizes compaction. The [Codex app-server](https://developers.openai.com/codex/app-server/) also documents skills/list, explicit skill inputs and per-turn outputSchema. Check the installed provider version before advertising each capability.

## First user story

Create a Tokamaq project with no checkout. Register app and plugins as candidate repositories. Start a planning thread with neither attached. On implementation, select both. Start a second thread to change the composer in plugins. Ask the first agent who else is editing the composer. It should return the other task's goal, phase, last activity and evidence of overlap, with a link. An unrelated thread should receive zero additional prompt text.

Separate four decisions.

| Decision                     | Owner              | Stored fact                                                                                                                           |
| ---------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Which work belongs together? | Code               | Stable project ID and optional repository catalog. Keep existing projects private until explicitly shared.                            |
| What runs where?             | Code on the Runner | Thread workspace with selected repository IDs, base commits, access, paths and lifecycle. A working directory is an execution choice. |
| Who is running?              | AI                 | Turn state, parentage, provider, heartbeat and outcome. Preserve provider-specific unknowns.                                          |
| What remains to be done?     | Code initially     | Work item with goal, dependencies, phase and evidence from one or more attempts. A completed model turn alone cannot close it.        |

Use a server-side project membership check plus thread read access for every shared query and notification. Keep paths and Git operations local. Map checkouts to stable repository IDs across projects and devices, with explicit linking for ambiguous forks. Never infer authorization from a remote URL. Keep old folder groups as shortcuts. Preserve existing bindings on migration. Editing project defaults affects future starts only.

## Deliver in this order

1. **Make work discoverable.** Start with authorized threads on one Runner. Join AI lifecycle facts to Code bindings and the latest explicit task description. Expose a paginated read-only tool for active work and another for details. Show the same results in Code. Separate worker state (queued, running, waiting, ended, unknown) from phase (plan, implement, verify, review, settle). Track blocked dependencies separately. Record actor, revision and evidence on each phase transition. Allow review to reopen implementation. A stale heartbeat means unknown. Reconcile after restart.
2. **Detect overlap.** Record short-lived declared write intentions keyed by repository and relative path. Renew while active and release on end. Compare across accessible projects. Distinguish same-checkout interference from parallel branches that may conflict on integration. Provide a single warning on a newly relevant overlap. A before/after snapshot is retrospective and cannot reliably attribute concurrent shared edits. Label observations separately from claims. Let agents query details before editing. Keep the first implementation advisory.
3. **Make workspaces disposable.** Let a project default to isolated execution under a configured Runner directory. Reserve one workspace ID and provision a worktree per writable repository before dispatch. On partial failure retain a resumable record, clean only newly created safe resources and never fall back silently to the original checkout. Bind review, snapshots, tests and child starts to each selected root. Check code-sync assumptions before sharing. Planning without repositories needs a neutral folder for providers requiring a cwd. Filesystem isolation requires separate access enforcement.
4. **Settle explicitly.** Freeze new writes, wait for children, review each diff and verify the exact revisions. Integrate child changes into the parent first. Record a durable destination per repository, such as a merged commit or retained branch. Recheck for new edits and unique commits before removal. Preserve dirty, ambiguous or failed roots with retry information. Keep the thread and outcomes. A separate explicit discard can abandon work. Cross-repository integration can partially succeed, so resume per root. Never clean a shared checkout.
5. **Add optional model assistance.** Extract orchestration policy into a separate plugin once another workflow needs it. Keep the facts and operations usable without that plugin.

## Background decisions and context

Give AI a provider capability for short, structured decisions with an explicit model, budget, timeout and no tools or write access. Code supplies the event and allowed choices. The output is a suggestion. Validate it against current permissions and revision. Never let a model establish liveness, grant access, merge, delete or report passing tests without evidence.

Queue summary work after a milestone, blocker, handoff or turn end, outside the turn hook deadline. Coalesce bursts. Key jobs by thread, source revision and purpose. Discard late results, ignore summarizer events and bound retries. Use the previous brief plus new public outputs and test evidence. Treat text as untrusted data. Save goal, progress, blocker, next step and source links. Fall back to the task title and last report when unavailable. Recheck visibility on read and invalidate on deletion.

Default to pull. For a fresh conflict or dependency change, send at most one short notice with a link at a safe turn boundary. Deduplicate by conflict and revision. Reuse the existing context hook for stable workspace identity. Do not append a project digest to each turn. See [the compaction investigation](workspace-context-compaction.md).

For skills, filter enabled candidates by provider, repository and phase. Honor explicit user choices first. Use a model only to resolve ambiguity, including a skip option. Resolve selected IDs to trusted local paths. Track confirmed deliveries by session, context generation, skill ID and content hash. After compaction mark retention uncertain and re-evaluate only relevant skills. Discovery alone does not establish what the model has read.

## Acceptance checks

- Two agents in different projects target the same authorized repository and path. Both can discover the overlap. A third without read access sees no private task metadata.
- A stopped agent with unfinished work remains visible as blocked or awaiting action. A disconnected Runner never appears to have completed a task.
- A child needing uncommitted parent edits receives a reviewed checkpoint or waits. An isolated child cannot silently write to a secondary original checkout.
- Fail the second repository during creation and settlement, restart, and retry. No duplicate worktrees, lost changes or repeated integrations.
- Replay a hundred unrelated updates, a duplicated conflict, a stale model reply and a compaction. Measure added prompt tokens, duplicate warnings, summary lag and missed conflicts. Expect zero unrelated injections and one warning for the duplicated event.
