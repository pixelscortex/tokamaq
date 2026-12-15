---
name: plugin-state-boundaries
description: Choose and review window, device, Runner and server ownership in Tokamaq plugins. Use when adding persisted state, queries, subscriptions, caller actions, file or Git access, agent pickers or latency-sensitive interactions.
---

# Place state where the decision happens

Before adding a table or action, name the reader besides the current window, how long the value must survive, and who can enforce it. If there is no other reader, start local.

| Need | Default |
|---|---|
| Focus, selection, scroll, expansion, temporary input | Component signal or plain SDK state for the window |
| Reopen on this device | SDK state with keep: "device"; include member scope for personal values, bound the data and handle storage failure |
| Intentionally follow a signed-in user across devices | keep: "me" for a small preference; it calls the server and is not a live collaborative subscription |
| Files, Git, CLI installation, local identity, machine preferences needed without a window | Runner; keep absolute paths and credentials there where possible |
| Shared history, queue, permissions, routing, leases or facts other clients must trust | Validated server query/mutation or server action; scope by the actual owner |

**Commit at the boundary.** Moving a cursor, typing a draft or trying a model should not write the DB. Send, Queue, Attach and explicit shared-default changes are commands. Snapshot the requested settings once; validate permissions and availability, record what actually ran, and preserve queued settings. Never grant access based on a client preference. Before moving a field, check other windows, hooks, background tasks, recovery and headless callers. Preserve their contract or migrate them first.

**Trace the wire.** Follow the event through the SDK, selected server, Runner and nested operations, then back to paint. A caller action chooses an execution machine; it does not promise a local transport. Count sequential waits separately from parallel requests. State which arguments and results cross the server even when nothing is stored. Use only supported, authorized channels. If no suitable local path exists, minimize payloads and document the gap; never open a raw filesystem bridge or silently choose another machine.

**Keep repeated work out of gestures.** Reuse one scoped subscription or in-flight request. Avoid a query per row, a CLI probe per menu, or a full repository scan per selection. Paint useful content before optional decoration. Bound caches by bytes or entries, key them by identity and resource revision, cancel or discard superseded results, and invalidate on edits, detach, sign-out or build change. Keep secrets out of window storage, caches and logs.

**Show evidence.** For a changed hot path, report the owner, commit event, request/DB-write counts and invalidation rule. Check cold and warm behavior on the relevant real app/Runner topology, including a fast repeated gesture and a change of identity or resource. Separate measured timings from estimates. If runtime verification is unavailable, state exactly what was checked.
