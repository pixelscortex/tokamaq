# Zed Delta and parallel agent work

Reviewed 2026-12-17 against Delta’s documentation. No CLI trial.

**Recommendation.** Borrow the isolated checkout and explicit merge workflow for local agents. Offer Delta as an opt-in integration for users who want synchronized sessions. Its [coding agent plugin contract](https://delta.dev/docs/cli/build-a-plugin) requires a signed-in account and directs integrations through the beta CLI. I found no documented standalone DeltaDB embedding interface in that contract.

## What isolation covers

- [Delta worktrees](https://delta.dev/docs/concepts/worktrees) are managed checkouts independent of Git’s linked worktrees, so multiple threads can start on the same branch. Each participant has a local checkout synchronized within a thread. Isolated children use copy-on-write clones on APFS, Btrfs and XFS, with a full file copy elsewhere.
- [Worker and Reviewer](https://delta.dev/docs/agents/subagents) default to separate checkouts and explicit merge. Scout shares the parent checkout. Scout and Reviewer can both write through the shell despite lacking file-editing tools.
- [Permissions profiles](https://delta.dev/docs/privacy-and-security/sandboxing) separately control tools and MCP servers and apply OS restrictions to terminal commands. A terminal file restriction alone cannot hide data from Delta’s file tools. Tokamaq should enforce read-only access across all enabled tools and command execution.

## Integration path

1. Check compatibility with `delta --json thread contract`. Keep the session identity stable across retries. A [coding agent plugin](https://delta.dev/docs/cli/build-a-plugin) must retain unacknowledged records, deliver incoming activity and stop a turn on takeover.
2. Request [`--isolated-worktrees`](https://delta.dev/docs/cli/build-a-plugin) for a child to include the parent’s uncommitted changes. Start `thread mount`, wait for the [JSON readiness event](https://delta.dev/docs/cli/get-started), then run the agent in that checkout while supervising the mount process.
3. Preview each fork with [`delta worktree diff "$DESTINATION" --merge "$SOURCE"`](https://delta.dev/docs/cli/get-started). Show the patch and conflicts before applying the selected changes with `delta worktree merge "$SOURCE" --into "$DESTINATION"`.

**Data boundary.** Obtain consent before connecting a checkout. In the [CLI sharing workflow](https://delta.dev/docs/cli/get-started), creating and attaching a worktree alone does not upload files. Mounting the existing checkout for sync uploads uncommitted files too. [Private threads can still be stored on Delta servers](https://delta.dev/docs/privacy-and-security/data-storage).
