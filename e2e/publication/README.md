# Local publication probe (TKM-440, step 3)

Run from the checkout root with workspace dependencies and Playwright Chromium installed:

```sh
cargo build --locked -p tokamaq-db -p tokamaq-runner -p server -p tokamaq-plugin-host --features tokamaq-db/publication-probe --bin tokamaq-runner --bin tokamaq-server --bin tokamaq-plugin-host
PROBE_COMMITS=1 PROBE_GRACE=1 proto run bun -- e2e/publication/run.mjs
```

Optional arguments override the server, Runner and plugin-host binaries, in that order. Omit
`PROBE_GRACE=1` for the short test. HTTP 503 messages during the extended test are deliberate.
With ordinary binaries, omit `PROBE_COMMITS=1` to skip commit timing and Chromium tracing.
The test uses temporary stores, a generated plugin and two fresh device keys on a loopback
workspace. The last line reports binary SHA-256s, sample counts and nearest-rank p50/p95 pairs.

The test renders two Solid panels in one foreground Chromium page. Each has a separate authenticated
WebSocket, client and cache. Only the producer has local IPC. A real Runner mutation changes one
published row. Both panels use `useQuery(published(local, shared))`. The workspace's transactional
receiver inserts a separate receipt for every invocation, so a replayed effect cannot hide behind
an unchanged final row.

The proxy delays eight separate publications by 500 ms each, then blocks the head of the
single-row queue for ten seconds. Local IPC and the two window sockets stay live. The test checks that local text advances
without a blank or stale intermediate render, the producer shows pending, and the other panel
retains its last confirmed value. It then drops a successful reply, closes the machine connection,
and requires a successful retry of the same version and exactly one receiver effect.

## What the timer measures

The optional Rust feature adds a marker immediately after the local storage commit succeeds,
before subscriptions are invalidated. Only the test Runner sets `TOKAMAQ_PROBE_COMMITS`.
It emits a Unix timestamp in microseconds, with no row content, keys or identities.

`commitToPaintMs` ends at the first Chromium renderer `Paint` completion for the producer's
own layer after Solid changes the text. The trace uses the layer's backend DOM node ID and a
per-step performance mark. Both processes run on one host. The test aligns their clocks with
`performance.timeOrigin` and checks each commit falls between submission and local delivery,
allowing 1 ms clock tolerance. One update at a time and one commit per update are required.

The warm-up establishing the producer is excluded. `noticeMs` and `submitMs` end at the second
animation frame, a separate check that the output persisted. Renderer paint is observable;
GPU presentation and physical display scanout are not measured.

## Measured on 2026-12-15

macOS arm64, debug binaries, Bun 1.4.4, Chromium 159.0.8154.6. Working tree based on
`a6f833cbf` with in-progress API v2 changes. One run; no throughput or production SLA claim.

| Publication hold | Samples | Commit → Paint p50 / p95 | Submit → second frame p50 / p95 |
| ---------------- | ------: | -----------------------: | ------------------------------: |
| None             |      30 |           17.6 / 19.2 ms |                  49.2 / 50.0 ms |
| 502–510 ms       |       8 |            9.0 / 26.1 ms |                  31.9 / 65.1 ms |
| 10,002 ms        |      30 |           10.8 / 15.8 ms |                  47.5 / 68.8 ms |

All 71 updates painted in order on the producer. The second panel rendered 71 changes and
the server recorded 71 receipts. Losing acknowledgement 70 and reconnecting caused a second
acceptance of version 70 but only one receiver effect and one visible revision. The ten-second
sample included updates more than nine seconds into the hold.

With the machine link then disabled, two more writes painted locally, including one after 40 s.
At 45,006 ms the producer hid pending output and reverted to its last authorized workspace value.
The next write failed with `machineOffline`. On reconnect, both panels caught up and the
receipt table contained exactly versions 1 through 73.

A final deliberately rejected revision painted as pending before the server declined it.
The producer restored revision 73 with `publication === "rejected"`. The receiver's write
rolled back. Reopening the window did not surface the rejected text.

```text
server       b5ee79dc5d06d5e2ede6f972df509e3df74c9abd9fb55096886b99f72c190028
runner       ac5bb73eb57fc0e5bd76fa9751ae83322f5beb22c2887448a0f17d7871823c63
plugin-host  e61222d030b1736a673460a7e88e5bfdfa7aacc9d778f21a5e887792e205a9f8
```

This is a deterministic engine and hook test. It does not exercise a model, real tools, a native
webview, two physical devices, or Fly staging. Those require separate release evidence.

## Device revocation with a pending write

Run `bun e2e/publication/revocation.mjs` with the same optional binary arguments. No timing feature
or external login is needed. The disposable workspace issues real credentials for two devices on one
account and one on another. Chromium runs the app's server selection, session, SDK and cache code.
The test substitutes the unrelated plugin renderer and bridges Tauri commands to a real desktop
Runner. Platform account metadata is a fixture; this does not verify a hosted identity provider.

The proxy holds revision 2 **before delivery** while the producer displays it as pending. The other
device revokes that producer. Even with the shell's detach command blocked, an independent local
database socket must close within five seconds, and the old proof must fail to reopen it. The
workspace socket closes with 4001. The revoked target becomes forbidden and the browser clears
its protected snapshots. Releasing the held frame cannot add a second receipt.

The replacement member sees revision 1 and no private row. Removing that platform account returns
the app to its embedded server and detaches the remote Runner. Finally, another device on the
original account cannot take over the pending queue. The resulting Runner database reopen warning
is expected. This verifies isolation, not deletion of pending data from disk.
