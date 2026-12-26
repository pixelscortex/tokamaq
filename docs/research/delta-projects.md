# Projects in Zed Delta

Reviewed 2026-12-25 against first-party documentation. No app or CLI trial. See also [parallel agent work](delta.md).

## One conversation across repositories

A [thread](https://delta.dev/docs/agents/threads) can start empty or span several projects. By default each project gets a [DeltaDB worktree](https://delta.dev/docs/concepts/core-concepts) with its own file history. A checkout puts those files on a participant’s machine. Delta synchronizes participants’ checkouts of the same worktree. Its managed checkouts are independent of Git’s linked worktrees, so separate threads can work on the same branch. [Delta worktrees](https://delta.dev/docs/concepts/worktrees)

1. **Attach a project.** On desktop, use Add Project inside the thread to attach another repository or clone one from a URL. Delta requires a Git remote. The sidebar groups clones of the same repository under one project, and a thread can attach several of those clones simultaneously. [Repositories and local clones](https://delta.dev/docs/concepts/worktrees)
2. **Choose where edits land.** Add Project follows the project’s checkout preference. The default isolated checkout starts from the remote default branch unless configured otherwise. Existing local checkouts and linked Git worktrees retain their current files and branch. Threads sharing one checkout see each other’s edits. The choice locks when the agent first uses that project. [Checkout selection](https://delta.dev/docs/concepts/worktrees)
3. **Review together or separately.** Compare Against gives each project its own base branch. A separate filter shows All Projects or one project. Changing a base leaves the filter intact. [Review and sync](https://delta.dev/docs/agents/review-and-sync)

## Setup and cleanup

Delta runs the repository’s executable `.agents/prepare` when creating or recreating a checkout. With a local clone, `.agents/linked` can share Git-ignored files across checkouts through symlinks. Cloud runners run `.agents/setup` after checkout preparation. A matching file in `.delta/` overrides each of these independently. [Project setup](https://delta.dev/docs/configuration/project-setup) and [checkout configuration](https://delta.dev/docs/concepts/worktrees)

[Archiving a thread](https://delta.dev/docs/agents/threads) preserves its conversation and worktrees. Delta removes [managed checkouts](https://delta.dev/docs/concepts/worktrees) from disk and leaves existing user checkouts in place. Reopening can recreate managed checkouts while the recorded history is available. The [project setup guide](https://delta.dev/docs/configuration/project-setup) documents no repository cleanup hook.

**Implication for Tokamaq.** Track each thread’s checkout choices separately from the sidebar project list. A project ID alone cannot distinguish two attached clones. Record who owns each checkout so archiving can reclaim managed copies safely.

## Proposed Tokamaq flow

The [interactive prototype](../../spikes/code-workspace.prototype.html) explores one thread with two repositories. Open the HTML file locally. It simulates all operations. It is also preserved on the local `prototype/code-thread-workspaces` branch of tokamaq-plugins at `plugins/code/workspace.prototype.html`.

**What is missing today.** In the plugins checkout, `plugins/code/src/client/pages/code.tsx` starts a project thread with the first repository as its actual folder and attaches all other original folders. The worktree picker in `plugins/code/src/client/api.tsx` mounts on Chat’s folder options. The Runner in `plugins/code/src/server/worktree-data.ts` looks up one worktree per user, device and thread. Adding a single checkbox to the project composer would leave the other repositories exposed to direct edits.

**Project → thread → workspace → checkouts.** A project lists candidate repositories. A conversation can start in planning mode with none. Before the first implementation turn, select repositories and see the starting folder, checkout mode and base for each. The first version uses one mode for the whole selection. Default to isolated. Display the original paths explicitly if the user chooses in place. A local workspace records a stable identifier per checkout, the thread, device, repository identity, base commit, branch, ownership and preparation state. Use a separate Git branch per checkout. Lock used bindings and retain them when project membership changes.

**Prepare and review.** Resolve each selected base to a commit. Explain that uncommitted changes in the original checkout stay there. Prepare all selected folders before dispatch. A failed second checkout leaves the first reserved for retry. Snapshot each writable checkout. Show one combined review with a repository filter and independent comparison bases. Record the commit retained or merged for each checkout. Leave child work and uncommitted edits visible until resolved.

**Settle, then clean up.** Wait for active turns and children. Settling saves the conversation in Settled. Cleanup is separately confirmed. First display the command, working directory and affected folders. Run the approved command once per workspace while the checkouts still exist. Keep the command outcome through restart. On failure keep the checkouts and allow a retry. On success recheck all roots before removal. Preserve local edits, ignored files, unexpected branches, moved folders and incomplete Git operations. Track each removal separately so a retry never repeats a successful hook or removes an original checkout. Reopen from retained branches.

### Optional project configuration

For projects with a common parent, one possible `tokamaq.toml` sits beside the repository folders. Keep branch names, absolute paths, credentials and per-thread progress out of the file.

```toml
[workspace]
mode = "isolated"
repositories = ["tokamaq", "tokamaq-plugins"]

[cleanup]
cwd = "workspace"
argv = ["./scripts/cleanup-workspace"]
timeout_seconds = 60
```

The executable resolves relative to the approved configuration file. The working directory is the managed thread workspace. Give the script a workspace ID and selected paths so it can release that thread’s ports and services. Get fresh approval for changed configuration or script contents. Never execute configuration just because a repository was opened. For unrelated repository locations, keep membership in the existing project settings and let the owner select a trusted config file. Treat this as a proposed interface pending a real project example.
