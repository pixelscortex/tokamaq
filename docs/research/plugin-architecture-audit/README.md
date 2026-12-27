# Plugin architecture audit

26 December 2026 · `tokamaq` at `1ce70250`, `tokamaq-plugins` at `08b918f`.

GPT-6.3-Astra (high) and Opus 5.6 (high) audited both repositories separately from the same [brief](brief.md).
Their full reports are [astra.md](astra.md) and [opus.md](opus.md). This page is the combined result.

## Evidence levels

| Finding                                                                                                                   | Evidence                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A live member's queued message is ended after 5 s instead of 45 s                                                         | Reproduced: [queue-model.mjs](queue-model.mjs) finds it, [queue-replay.mjs](queue-replay.mjs) runs the real handler |
| Code Sync can overwrite an edit made while an update is being applied (`code-sync/src/local/apply-update.ts:411-492`)     | Read, not reproduced                                                                                                |
| Deleting a thread leaves its `output`, `progress` and `drafts` rows (`ai/src/server/thread-deleted.ts`)                   | Read, not reproduced                                                                                                |
| Agents can call functions the exclusion list meant to block                                                               | Four of Opus's five were in a live agent's tool list; `code/repo-data:attach` was not                               |
| A queued message that hits `runnerCapabilityUnavailable` is never retried or settled (`ai/src/client/lib/queue.ts:26,78`) | Read, not reproduced                                                                                                |
| "Review turn N" opens live files, not that turn (`code/src/client/ui/thread-header.tsx`)                                  | Read                                                                                                                |
| The app's lint rules give 150 errors and 219 warnings on plugin source, tests excluded                                    | Measured in a throwaway copy                                                                                        |

## Since the audit

- Fixed, uncommitted, on this branch in `tokamaq-plugins`: the 5-second queue bug, the message that was never retried
  or settled, and "Review turn N".
- Code Sync is deleted, to be redone later. Its overwrite finding and sync-first advice go with it.
- Agent access is being closed by default in tokamaq #397 and tokamaq-plugins #77.

## Decisions the audits support

1. **Kind belongs on each connection, not on the plugin.** The compiler derives the list; authors add words only to replace, hide or intercept.
2. **No `tokamaq-essentials` repository yet.** Shared code becomes packages in `tokamaq-plugins`.
3. **Agent access is declared on the function and closed by default for writes.**
4. **Model the queue and sync protocols; do not start with Lean.**

## Where the auditors disagreed

| Question  | Opus                  | Astra                          | Chosen                                   |
| --------- | --------------------- | ------------------------------ | ---------------------------------------- |
| Markdown  | Move to `@tokamaq/ui` | Keep Chat's export             | Keep: every user already depends on Chat |
| Lean      | No                    | Later, for a small stable core | Later, if the models keep paying off     |
| First fix | Agent access          | Sync race                      | Sync race: it can lose work              |
