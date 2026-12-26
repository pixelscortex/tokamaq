# TKM-381 · Local plugin reload

2026-12-15 · macOS arm64, Bun 1.4.4, debug binaries from the v2 working tree
(base `a6f833cbf`). One disposable desktop Runner hosted its own Space at
`ws://127.0.0.1:60455/ws`. It had an empty plugin directory, private store,
temporary home and no remote connection. No shared server or user profile was used.

Two external scaffolds shared the checkout's SDK dependencies through a parent
`node_modules` link. The fixed `anchor` query returned `root`; `reloadproof`
hooked it to append `-once`. Each edit used the same explicit command, with
`TOKAMAQ_SERVER_DIR` set to the disposable Runner's discovery directory:

```sh
proto run bun -- packages/build/src/plugin.ts load "$scratch/reloadproof"
```

The CLI target matched the Runner and each successful revision matched the
live catalog. The UI column is the SHA-256 prefix of the JavaScript fetched via
`pluginAsset` and its button label, not a screenshot or a browser render.

| Edit         | Active revision | UI                    | Runner action | Server query | CLI time |
| ------------ | --------------- | --------------------- | ------------- | ------------ | -------: |
| Initial      | `4f97f567e2fe`  | `6b362c014f63` view-1 | caller-1      | server-1     |  3494 ms |
| View only    | `fdfc418f013f`  | `7383461580d5` view-2 | caller-1      | server-1     |  3410 ms |
| Caller only  | `d24c689e0a68`  | `7383461580d5` view-2 | caller-2      | server-1     |  3499 ms |
| Server only  | `be54f1499ec6`  | `7383461580d5` view-2 | caller-2      | server-2     |  4213 ms |
| Broken view  | `be54f1499ec6`  | `7383461580d5` view-2 | caller-2      | server-2     |  2370 ms |
| Repair       | `869354c650af`  | `59048bf1a214` view-3 | caller-2      | server-2     |  3476 ms |
| Server again | `030538ff9f79`  | `59048bf1a214` view-3 | caller-2      | server-3     |  3538 ms |

Replacing `src/client/api.tsx` with `export const broken = ;` exited 1.
The CLI named the file and reported `Error: Unexpected token`. The catalog
recorded a build problem, but its headline only said `Build failed with 1 error:`.
The served JS stayed byte-identical. Repair cleared the problem.

The hook returned `root-once` at every step. One open query delivered exactly
`server-1 → server-2 → server-3`. A second subscription delivered the empty list,
one thread before the edits, then both threads after one more insert. The first
thread kept its ID. No duplicate results or hook calls were observed.

Separately, both watcher tests passed in
[`local-load.test.mjs`](../../packages/build/tests/local-load.test.mjs) with
`-t watch` and `TOKAMAQ_LOCAL_LOAD_TEST_BIN_DIR` pointing at `target/debug`.
These use a mock endpoint to verify coalescing, cleanup and rejection recovery;
the real Runner rehearsal used explicit loads only.
