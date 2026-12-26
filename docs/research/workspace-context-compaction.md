# How should Tokamaq preserve workspace context across compaction?

Research snapshot from 2026-12-16. **Recommendation** — Keep the active workspace and checkout path in thread state. Supply a short description when starting or rebuilding context, and update it when the binding changes. Let each agent load its own repository instructions. Test recovery with two worktrees of the same repository so the repository name alone cannot pass the test.

## What survives

| Agent       | How it handles project context                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Codex discovers project instructions from the project root down to the working directory. Its compaction code builds initial context from session and world state, then inserts it before the last real user message or summary. This does not establish that every file is reread from disk. [Instruction discovery](https://developers.openai.com/codex/guides/agents-md/) and [replacement history](https://github.com/openai/codex/blob/main/codex-rs/core/src/compact.rs#L89-L120) |
| Claude Code | After `/compact`, Claude Code rereads the project root’s `CLAUDE.md`. Nested files and path-specific rules return on demand. Instructions given only in chat can disappear. [Claude Code memory](https://code.claude.com/docs/en/memory#instructions-seem-lost-after-compact)                                                                                                                                                                                                           |
| Pi          | Pi renders project context files in the system prompt. Its default compactor summarizes older messages, keeps a recent portion and tracks paths read or modified. File paths alone cannot reconstruct current file contents. [System prompt](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/system-prompt.ts) and [compaction reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)                        |

## What repetition costs

In a local Codex transcript, four consecutive user inputs carried the same two-repository list. Encoding each input with and without its suffix using tiktoken’s o200k_base gave differences of 51, 50, 51 and 50 tokens. Token boundaries at the join account for the variation. This measures text overhead with a reference tokenizer. Actual billing depends on the model and plan.

At 50 tokens per copy, 100 turns would leave 5,000 tokens of repository text in the final context. With one request per turn, full history and no compaction, the copies account for 50 × (1 + … + 100) = 252,500 input tokens across requests before cache discounts. Keeping one copy accounts for 5,000 across requests.

- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) can discount an eligible unchanged prefix. Keep stable instructions first. A fresh copy appended after different history falls outside the previously shared prefix.
- [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) generally charges 1.25× base input for a five-minute write, 2× for a one-hour write and 0.1× for reads, with model-specific exceptions. At those rates one five-minute write and nine hits cost 2.15× one ordinary read of the same eligible prefix.

These are API examples. To estimate actual savings, compare uncached input, cache writes and cache reads on the chosen adapter before and after forced compaction. Check that the first subsequent file operation resolves to the correct worktree.

## Tokamaq implementation notes

The installed Code plugin supplies a note for two or more repositories. The AI plugin appends notes to the prompt on every normal turn. The matching plugin source at revision `a2f2efa` is in `plugins/code/src/server/hooks.ts` and `plugins/ai/src/server/run.ts`. In `plugins/ai/src/server/agent-turn.ts`, privateReports masks the primary folder in outgoing replies. A literal prefix match can partially mask a sibling directory. Keep credentials masked and map all attached roots to recognizable repository labels, matching the longest root first.

Track the last delivered repository set per agent session. Include checkout identity, primary selection and branch. Send a replacement snapshot on change, including detach to one or zero repositories. Invalidate delivery state on fresh sessions, history recovery and compaction. Where an adapter cannot detect context loss or supply persistent instructions, retain a compact reminder with a reliable way to retrieve the current list. Test normal resume, forced compaction, failed delivery, detach and two checkouts with the same name.
