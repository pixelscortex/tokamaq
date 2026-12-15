# Plugin API v2 — solo coding rehearsal

15 December 2026 · TKM-440 and TKM-442 · **Verified on a local Mac for solo use.** The installed release, earlier debug checks and hosted rehearsals below are distinct. No customer data cutover or public desktop release.

## Desktop follow-up

A real Claude session in an isolated macOS window created Postcard, a local HTML editor backed by a server table. The scratch project supplied shell wrappers for scaffold and load. The first run exposed three failures: Profiles blocked local agent discovery, installing a plugin interrupted Chat, and the inspector tried to count private Runner tables. Postcard itself loaded and saved two designs.

After correcting hook authorization, limiting reloads to affected plugins and inspecting only the selected store's schema, the same desktop profile reopened both designs with Profiles enabled. The inspector matched both titles and displayed the stored HTML. From the original thread Claude added a reset button, loaded build `39f5a9f4` and completed the reply. Reset restored Kyoto without losing either save. In a separate folder selected through the native picker, Claude created Swatches (`5beca125`). The reply finished, the generated TSX opened in Files and the palette cycled back to its starting point. Neither demo is a shipped plugin.

The first installed build included those fixes and the remote action lease update. The ten-plugin set preserved all ten pre-existing rows in a private copy of the regular store. After installation, the local app showed 29 inspector tables and 37 MCP tools. Claude and Codex both reported signed in using existing CLI setups after a second launch. No agent wrote to a personal project during the test.

The final bundle adds the reload fixes below. Using its signed Runner and plugin host, a separate desktop IPC test loaded the exact ten plugin builds with a fixture CLI, installed and reloaded Postcard mid-turn, reopened the history and checked profile restrictions. See [the reload rehearsal](./local-plugin-reload.md) for rollback on compile errors, duplicate-hook checks and timings.

macOS arm64 0.1.0, locally ad-hoc signed, not notarized. SHA-256: app `47e7188310f13d1098aa956a19032a99983494b11dd0c610fc20d7667bd27100`, Runner `b3db7586dbebb18dc019c5722990c8efb75a9dbe96f3661d8364ee817d9f1d7c`, plugin host `d066ba53cf12b77cbfde712ce4fb3c849f1f4ba3de8032e301120df72a495d78`.

### Follow-up checks on reload and recovery

- The first call after a named reload now keeps its new binding while the full catalog arrives. Both direct and older sockets release superseded provider builds. A new call on an unchanged socket picks up the current providers only if the caller's original authorization is still live. Already admitted calls keep their existing permissions.
- Reproduced and fixed two failures in the wider run: the old Codex process did not drain, and replacing Code could break subsequent cleanup of Git snapshot references. The targeted routing and snapshot suites passed after the fixes. The Runner database tests also verify that changing a hook invalidates the old caller.
- The standalone browser preview now supplies the same base URL as the hosted server. The AI and MCP screens passed on Chromium and WebKit after correcting the preview and waiting for the MCP switch to finish saving.
- The all-plugin suite is **not green**. [TKM-443](https://linear.app/pixelscortex/issue/TKM-443) tracks the deferred Code Sync plugin. Its server fixtures and both browsers still expect functionality that depends on a path now kept private to the Runner. It is not part of the installed ten.

## What changes in the app

Open a thread on another device and you get the conversation. Attach a folder there to work on its checkout. Reading a file uses the selected Runner; it does not wait for a workspace reply or a Git diff. During a turn the local window follows the Runner's own draft. Another device sees only accepted updates. Once the turn finishes, history remains readable without the Runner.

The [API walkthrough](../../wiki/content/docs/walkthrough.mdx) and [routing guide](../../wiki/content/docs/routing.mdx) explain the contract. Queries and mutations use the database where they are declared. Actions do I/O. Only selected Runner records publish, under one writer and a private authorization check. Plugins don't operate a second delivery queue. Code owns checkout validation; this is not an OS sandbox for arbitrary third-party plugins.

## What passed

| Gate                     | Result and scope                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Checkout and routing  | **Pass.** Independent device roots, same-account relay and explicit `machineOffline` on disconnect. The selected file returned while a real Git diff was held. Rejected traversal, escaping symlinks, unbound roots and stale replies. The browser with no checkout showed the thread without the local branch, files or snapshots.                                                                                                     |
| 2. Coding loop           | **Pass.** Claude and Codex each edited a disposable repo through Chat. Code showed the diff, and history and edits survived Runner restart. In separate live checks both approved one command, declined one, and stopped a shell plus descendants (Codex 0.89 s, Claude 0.63 s). A deterministic provider ran simultaneous worktrees, A → B → A, steering, a file comparison and independent Stop.                                      |
| 3. Publication           | **Pass.** Real Runner + Chat + AI with deterministic Echo: 502 ms and 10,001 ms holds, lost acknowledgement, two connections, 60 matching chunks, one final message and one tool effect. In a separate sustained interruption, local progress at 40 s, stopped at 45.003 s. The second device retained the accepted contiguous prefix (24 chunks this run), not an invented successful completion.                                      |
| 4. Identity and recovery | **Pass in isolation.** Revocation during revision 2 closed the socket, retired IPC and hid the preview. Neither a different member nor another device could replay that queue. Only revision 1 was accepted. Sign-out, account removal and account switching covered by shell tests and a [bridged revocation exercise](../../e2e/publication/README.md). Offline history, Fly wake, fresh-disk restore and rollback passed separately. |
| 5. Handoff               | **Pass for trial.** No T3 fallback was needed inside these scripted scenarios. TKM-379 owns the actual working day and fallback log. TKM-441 gates customer traffic.                                                                                                                                                                                                                                                                    |

## Responsiveness

A 4 KiB file, A → B → A after restart: **70.77 / 13.39 / 11.91 ms**. Warm median over ten cycles: **11.25 / 11.28 / 11.16 ms**. The first call used eight workspace control frames; the following 32 used zero. No matching absolute path, file name or contents appeared in the inspected frames. These are action times, not display times.

| Publication delay | Local commit → Chromium paint, p50 / p95 | Samples |
| ----------------- | ---------------------------------------: | ------: |
| None              |                           17.6 / 19.2 ms |      30 |
| 502–510 ms        |                            9.0 / 26.1 ms |       8 |
| 10,002 ms         |                           10.8 / 15.8 ms |      30 |

The [instrumented probe](../../e2e/publication/README.md) measured renderer paint for a published row, not model latency, GPU presentation or a packaged webview. All 71 updates painted in order without duplicate effects. A refused revision rolled back and stayed hidden after remount. The AI fault test separately compared actual reply bytes.

## Failure and recovery

- **Offline:** keep the same device, build and data directory. Each local commit includes its outbox entry. A lost acknowledgement retries that entry, not the action. The receiver commits the authorized projection and receipt together. A rejection requires a new attempt.
- **Limits:** 1,024 entries or 16 MiB pending per store, 448 KiB per serialized publication, at most 16 entries or 768 KiB per batch. A send times out after 10 s; flush and disconnected authorization each have a 45 s limit. A full queue refuses the write. Recovery retains at most 256 acknowledged entries or 16 MiB. A gap outside that journal fails the affected writer; preserve the data for reconciliation.
- **Local upgrade:** use the plugin checkout's `scripts/migration/README.md`. Drain on the original build, stop writers, keep a backup and prepare a copy. Switch binaries, builds and data together. The rehearsal preserved one thread, one message, one local checkout and ten grants. Unauthorized binding, stale client, incompatible runtime, bad contract and rollback over changes were refused. Roll back only an unchanged copy; after writes preserve both sides.
- **Hosted:** follow the platform checkout's `docs/workspace-volumes.md`. Fence the old writer and credentials first. Before new writes the frozen source can be reopened. After new writes restore the accepted head onto a fresh disk and compare IDs before routing. Backup is asynchronous: losing a disk can lose unflushed writes. Never substitute a stale backup for pending Runner delivery.

## Hosted evidence and open risk

**Staging release, 15 December.** Platform `3388c32` now provisions fresh workspaces on Fly volumes. With the first optimized image, the public edge took 5.18 seconds to wake a test workspace. Two authenticated SDK clients saw a Chat update in 138 ms, with a 135 ms write acknowledgement and an accepted backup 11.758 seconds later. After replacement with a fresh disk, both original device credentials recovered the Chat plugin and identical thread and message IDs. These are single samples. The second release candidate updated the web shell; a new Fly machine served its exact entry bundle through the edge. Both tests used synthetic owners. The first installed Chat explicitly; new workspaces have empty plugin directories. No legacy workspace changed.

**Earlier debug rehearsals:**

Two isolated Railway/Fly/Tigris rehearsals used synthetic identities. The final one exercised real control SQL, a legacy SurrealDB 3.0.4 fixture, a pinned Linux debug image, Chat v2 and two issued device keys. After a fenced rollback rehearsal, the source went offline. On the new writer, one message took 171 ms to acknowledge and 172 ms to reach the subscriber. The new backup was observed 3.392 s after acknowledgement. Both devices verified both message IDs after wake and fresh-volume replacement. Replacement through history verification took 21.12 s; including Runner relay, 68.13 s. Cross-workspace backup access and a private remote mutation were denied.

**Customer rollout remains blocked.** Some public connections timed out after 25–30 s despite passing health checks. Retry connection setup only; do not repeat tools or writes. [TKM-441](https://linear.app/pixelscortex/issue/TKM-441) covers investigating this, persistent control-plane restart, the identity provider, edge forwarding and release binaries. The disposable services, Machines, disks and bucket were removed. The Railway project is scheduled for deletion on December 17. Existing staging and production were untouched.

## Builds and reproduction

The [sanitized build receipt](./plugin-api-v2-receipt.json) lists source snapshots, binaries, all ten plugins, contracts and migration counts. Runtime base `a6f833cbf`, plugins `a32f0a1fe`, platform `e1aaa966c`, all with working changes. This is a local debug candidate. No commit alone reproduces it. The verified binary set is Runner `d271ae05`, Server `835271f2`, plugin host `71f5eb00` (SHA-256 prefixes). Use the matching set: a mixed development build failed with `unknown function: tokamaq:runnerBinding`. All 19 selected Chromium workflows passed after rebuilding together. The final independent build passed 24 TypeScript configurations with no generated-reference differences.

The AI fault and live edit/restart runs used those binaries and scratch-built plugins. AI fault manifest SHA-256s: Chat `0ed15e5ea218e0799309e5cdea5300efe61588af4950657537bd4fd7acc6c195`, AI `aa3f9c73340c7de716d81010de8b3c3926b304a82c76d9790c46857284de48a9`, Echo `0da2e7e514ac9af8d4d9b88c19ba6a65c4024a3483d98e05d32f466d0b8c98ef`. Earlier live approval and Stop checks, the instrumented paint build and the hosted image were separate runs. One Codex approval attempt timed out; an explicit ask-first prompt passed. The hosting runbook and paint probe list their own binary hashes.

**Native smoke check:** macOS arm64 Tauri 0.1.0, debug build with the web assets embedded, SHA-256 `df2a223850c60fbc17179e07203f5339a6d917d3aa0380cb2231e66fb8f606fc`. The isolated trial launcher uses a distinct app identifier, a private webview and a separate persistent Runner directory. The native window connected locally with all ten plugins, opened Chat, accepted and cleared an unsent draft and quit cleanly. Live provider and fault scenarios used the Runner harness, not this window. This is not a signed installer.

**Regression checks:** 332 Rust tests passed across the database, Server and Runner with serial test execution. The optional live Earth test returned early without credentials; the staged import used the separate legacy fixture. Strict workspace and cloud Clippy passed. The app (118), SDK (94 Bun and 84 Vitest), runtime (18), builder and reload checks passed. The original run found QuickJS heap exhaustion on repeated calls, a shutdown diagnostic mismatch and an overbroad compiler check. Reusing compiled code with fresh execution state, distinguishing refused requests from admitted ones and leaving disabled UI diagnostics to the window builder resolved them.

From the runtime checkout with dependencies installed:

```sh
cargo build --locked -p server -p tokamaq-runner -p tokamaq-plugin-host
bun packages/runner/tests/database.mjs
bun packages/runtime/tests/runner-db.mjs
bun e2e/publication/revocation.mjs
```

From the matched plugin checkout, set `TOKAMAQ_DIR` to the runtime root and run `./setup.sh`. Then:

```sh
bin="$TOKAMAQ_DIR/target/debug"
bun scripts/suites.ts code-changes
bun scripts/suites.ts code-worktrees
bun tests/runner/ai-publication.mjs "$bin/tokamaq-runner" "$bin/tokamaq-plugin-host" "$bin/tokamaq-server" --grace
```

For the human trial, [TKM-379](https://linear.app/pixelscortex/issue/TKM-379): use a disposable repo copy, match the desktop and plugin builds, attach two independent worktrees, edit, review, test, steer, stop one turn and reopen both. Record the packaged app version, every forced return to T3 Code, the reason and any lost work. Stop on duplicate output, wrong-machine execution, exposure of private data or failed recovery. Code Sync and multi-member collaboration are outside this gate.
