# Tokamaq DevTools and disposable plugin tests

Research snapshot: 2026-12-14 · `feat/cloud-poc` at `d9169e382a1193da515d8b596be613f63d8dc9b7`. All repository links below resolve from this file into **`/Volumes/mypixel/worktrees/tokamak/cloud-poc`**. Commands and interfaces marked *proposed* are designs. Measurements use existing binaries and a disposable fixture. No live workspace or user credentials were used.

## Decision

**Build a recorder before building an inspector. Run real plugin bundles before writing a database emulator.** These decisions solve two related problems: show what actually happened on the desktop, then reproduce the failure cheaply on a clean machine.

1. Put a small, development-only recorder in the shell. Tie a named UI region to its state transitions and requests. Stream bounded, redacted facts to a local process that can answer “what is this waiting for?” even when the WebView stops answering. Start with JSON and a plain tree/timeline. A 3D renderer, CLI and MCP tools all read the same recording.
2. Start a disposable **Runner with its embedded Server** for the local desktop profile. On this Mac it returned an authenticated table list in **155 ms** median. The standalone debug server took **4.24 s**; its executable-hash command alone took **4.22 s**. A warm real SDK add → toggle → get → remove took **38 ms**. Keep the standalone server for hosted behavior and Docker for the shipped Linux image.
3. Give authors one `@tokamaq/test` interface over the existing typed client. Ship real processes first. For faster isolated tests add a warm Rust process creating fresh `Backend` instances with `Storage::Memory` and the same plugin artifacts. Prove a sub-100 ms budget *including fresh instance setup* before advertising it. Avoid duplicating the query engine in JavaScript.
4. Save the minimal failure as a fixture, action sequence and expected outcome. Keep diagnostic capture read-only; the test harness owns mutations, identity setup and process lifetime. A recording alone cannot reconstruct private state.

### The first diagnostic: Settings → Database

The reported symptom was “database not working on desktop.” **“Loading tables…” is a useful reproduction target, not a confirmed root cause or even a confirmed observation.** A passing browser test or an owner request from a terminal cannot establish what the desktop received.

| Step | What this checkout does | What to capture |
| --- | --- | --- |
| Select endpoint | [Database](../../app/src/shell/database.tsx#L21) gates the explorer on a connected session, keyed by endpoint. [Sidebar](../../app/src/shell/database-sidebar.tsx#L53) distinguishes loading from empty results. [Endpoint](../../app/src/host/endpoint.ts#L9) preserves a workspace prefix for HTTP. | Window, document epoch, mount ID, local vs hosted, workspace alias, prefix **shape**, connection phase, visible region and filter-active flag. |
| Load schema | [useDatabaseState](../../app/src/shell/database-state.ts#L113) sets loading, replaces an abort controller, awaits the request, ignores superseded responses, clears loading on a settled current request and picks a table. Row loading is a separate effect. | Attempt ID, start, superseded/disposed, result received, result applied/ignored, group count, selection, next observed render. Record exceptions before a promise exists. |
| Fetch | [readJson](../../app/src/host/database.ts#L91) uses a bearer GET to `/database/tables`, a 15 s abort timer, no cookies/cache and no redirects. Both 401 and 403 map to the same owner message. | Timer fired vs caller abort, route template, response status **before mapping**, parse outcome and elapsed time. A browser fetch rejection alone cannot distinguish CORS, TLS, CSP and network failure. |
| Authorize | [Server middleware](../../packages/server/src/websocket.rs#L458) checks origin, preflight, credentials and role. [Allowed origins](../../packages/server/src/websocket.rs#L99) can be replaced by environment. [Database preflight](../../packages/server/src/websocket.rs#L712) allows GET + Authorization. [Routes and role tests](../../packages/server/src/websocket/database.rs#L15) require owner; admin is insufficient. | If server instrumentation is available: matched route, origin decision, preflight, auth class, role outcome, request admitted. Never log the credential. An OPTIONS failure can prevent the GET entirely. |
| Execute | [list_tables](../../packages/server/src/websocket/database.rs#L43) adds host projections and awaits [Server.inspect_tables](../../packages/server/src/service/server.rs#L28). [Coordinator](../../packages/server/src/service/database_inspect.rs#L95) reads schemas in catalog order. [Counts](../../packages/server/src/service/database_inspect.rs#L292) enumerate [physical keys](../../packages/server/src/data/transaction/records.rs#L76), without decoding values. | Queue vs execution time, plugin/table count, per-table count duration, response completion. Counts can scale with keys; measure before changing them. |

**The first probe is HTTP, not a plugin subscription.** For a single healthy mount, even an ordinary 403 should clear loading. Beyond 15 seconds, check for recurring mounts/refreshes, an exception before settlement, a delayed timer or stuck WebView, or a stale rendered branch. Do not prescribe an auth fix without that evidence.

Proposed CLI, with **illustrative** output:

```text
tokamaq inspect targets
tokamaq inspect explain --target dev-7/main --region shell.database
target dev-7/main  document 3  workspace W2 (hosted)  heartbeat 65 ms ago
mount m8  attempt r19  GET /database/tables  403  42 ms
state loading → error(owner_required)  rendered error branch
server detail unavailable  (role denial and origin rejection not distinguished)
```

If only a start exists, return `pending` with age and last observed phase. If the UI heartbeat has expired, return `stale` with last snapshot time and independent native liveness. If events were dropped, return `incomplete`. Never manufacture a server span from a client timeout. For a 200 with no rows, follow schema → selected table → separate rows request → filter → painted grid. A second owner request can be an explicit test comparison, never an automatic retry under a stronger identity.

## What the reference tools actually expose

### Three separate TanStack ideas

- **[TanStack Oracles](https://tanstack.com/blog/introducing-tanstack-oracles)** (plural) is a preview framework for executable behavioral requirements. Its [package](https://github.com/TanStack/oracles/blob/ef99779e3cee77c93fa87e4792f38e0084d294ac/packages/oracles/README.md) combines property tests, generated operation sequences, independent reference models, fuzzing and deliberately faulty implementations (“mutants”). The coding agent helps turn decisions into checks, investigates counterexamples and tests whether those checks catch regressions. Reused evidence can be audited against fresh runs. It does **not** give an agent a running app's component tree, DOM, query cache or WebView connection.
- Its [optional checking daemon](https://github.com/TanStack/oracles/blob/ef99779e3cee77c93fa87e4792f38e0084d294ac/packages/oracles/oracle-gaps/daemon.mjs#L18-L29) uses JSON lines over a Unix socket or Windows named pipe, serialized checks, heartbeats and idle expiry. [Request construction](https://github.com/TanStack/oracles/blob/ef99779e3cee77c93fa87e4792f38e0084d294ac/packages/oracles/oracle-gaps/daemon.mjs#L292-L297) includes the process environment. Keep it inside an isolated test job. Do not copy that payload into diagnostics. [A completed check can exit zero with failures or gaps](https://github.com/TanStack/oracles/blob/ef99779e3cee77c93fa87e4792f38e0084d294ac/packages/oracles/skills/oracles-setup/SKILL.md#L478-L496); gate CI on the report.
- **[TanStack Devtools](https://github.com/TanStack/devtools/blob/cd15c30a4677c88f24935c1254a096813bff6854/docs/architecture.md)** separates framework adapters, a Solid shell and event transport. A typed `EventClient` namespaces messages by plugin. Same-page events use `CustomEvent`; a client bus can forward through Vite's WebSocket or SSE + POST bus. [Solid Query Devtools](https://tanstack.com/query/latest/docs/framework/solid/devtools) offers floating and embeddable panels for its own query client. Reuse the panel/producer split. Tokamaq's live data travels through its own SDK; installing a Query panel would not reveal those subscriptions. A global broadcast bus also lacks our per-workspace access rules, replay and loss semantics.
- **[Devtools WebMCP](https://github.com/TanStack/devtools/blob/cd15c30a4677c88f24935c1254a096813bff6854/docs/webmcp-tools.md#L67-L155)** exposes explicitly registered functions to a supporting browser, defaults to development, and works independently of the panel and event bus. [Chrome's imperative API](https://developer.chrome.com/docs/ai/webmcp/imperative-api) registers named tools with schemas and executable handlers on `document.modelContext`; feature-detect the supported surface. No automatic discovery of private application state, no guarantee of availability in WKWebView, and no authorization from a “read only” annotation.

Use Oracles' **method** even without adopting the dependency. Generate schedules such as mount A → refresh → switch to B → late A success → B denial → retry. A tiny independent model knows just the active mount, current attempt and settled state. Assert that an obsolete completion never changes B, an active settled request eventually leaves loading and no denied response reveals data. Deliberately remove the abort guard: the check must fail. Save the minimal failing schedule, seed and build IDs. Repeat the same approach for query observers: after writes quiesce, a connected observer must converge on a fresh query under the same identity; after disposal it must receive no callbacks. Compare values, not event counts.

### Browser and desktop evidence

| Primary source | Useful abstraction | Limit in Tokamaq |
| --- | --- | --- |
| [Chrome DevTools MCP tool reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/tool-reference.md) | Compact accessibility snapshots with element IDs, selected details, console and network lists, screenshot and performance tools. | Chrome/CDP is a useful extra channel in Chromium. A DOM snapshot is not the accessibility tree. Neither explains a Rust queue or a stale SDK observer. |
| [Solid Devtools](https://github.com/thetarnav/solid-devtools) and [React DevTools](https://react.dev/learn/react-developer-tools) | Separate runtime observation from overlay/extension. Explore ownership and reactive dependencies independently of rendered DOM; select a component and correlate updates. | [The debugger package](https://github.com/thetarnav/solid-devtools/blob/main/packages/debugger/package.json) declares Solid `^1.9.0`; [this app](../../app/package.json) pins Solid 2.0.0. Use explicit region/SDK probes first. Require compatibility tests before hooking framework internals. |
| [Tauri debug guide](https://v2.tauri.app/develop/debug/) and [WebDriver guide](https://v2.tauri.app/develop/tests/webdriver/) | Safari inspector on macOS, WebKitGTK on Linux, Edge on Windows. The native `tauri-driver` path lacks a macOS WKWebView driver. Current docs describe WebdriverIO's embedded `tauri-plugin-wdio-webdriver` on all three platforms; separate WDIO plugin enables IPC/log features. | Use a dedicated automation build to exercise real macOS windows; verify plugin/toolchain compatibility. A Playwright WebKit page does not exercise Tauri origin, IPC, native startup or Runner attachment. Keep powerful automation separate from normal inspection. |
| [Edge 3D View](https://learn.microsoft.com/en-us/microsoft-edge/devtools/3d-view/), [Firefox Tilt](https://firefox-source-docs.mozilla.org/devtools-user/3d_view/index.html), [Chrome Layers](https://developer.chrome.com/docs/devtools/layers) | Edge distinguishes DOM depth, stacking context and composited layers. Firefox's historic view extruded nested nodes, with rotation and selection; removed in Firefox 47. Chrome exposes actual compositing reasons. | Depth gives orientation, not paint order. Never label an inferred stack a GPU layer. |
| [CDP DOMSnapshot](https://chromedevtools.github.io/devtools-protocol/tot/DOMSnapshot/) and [LayerTree](https://chromedevtools.github.io/devtools-protocol/tot/LayerTree/) | Flattened DOM/layout tables, optional paint order and rects; separate experimental compositor layer IDs and reasons. | Use only as optional enrichments. Several nodes can paint together. Do not require a one-to-one mapping or treat IDs as stable across documents. |

## A renderer-independent inspection module

The stable seam is **queryable evidence**. Instrumentation knows facts and provenance. Adapters deliver them. The recorder owns identity, retention, reduction, correlation and access checks. Views choose layout. No renderer imports a Solid owner, a DB handle, WebSocket frames or a Tauri command.

```text
shell regions / Solid SDK / HTTP / WS     Runner / Server / QuickJS
           │ sanitized facts                     │ sanitized facts
           └────── producer adapters ─────────────┘
                          ↓
       local recorder: bounded log + current graph + gaps
                          ↓
           targets · snapshot · events · explain
                 ↙           ↓             ↘
            2D / 3D       CLI / MCP       failure artifact
```

**Day-one contract (proposed).** Keep one JSON schema with fixtures and generated/checked TS and Rust bindings. Use a discriminated, allowlisted payload per fact; no open-ended log dictionaries. A compact sketch:

```ts
type Target = { run: string; workspace: string; window: string; epoch: number };
type Origin = "ui" | "sdk" | "native" | "runner" | "server" | "host";
type Fact = {
  v: 1; target: Target; source: Origin; producer: string;
  seq: number; monoMs: number; trace?: string; span?: string; parent?: string;
  body: NodeUpsert | NodeRemoved | LinkChanged | Operation | Heartbeat | Gap;
};
type Link = {
  from: string; to: string;
  kind: "contains" | "owns" | "renders" | "observes" | "reads" |
        "invalidates" | "calls" | "runsOn" | "waitsFor";
  evidence: "observed" | "inferred"; via?: string;
};
type Snapshot = {
  target: Target; cursor: string; capturedAt: string; freshnessMs: number;
  capabilities: string[]; nodes: InspectNode[]; edges: Link[];
  gaps: Gap[]; truncated: boolean; nextPage?: string;
};
interface Inspector {
  targets(): Promise<TargetInfo[]>;
  snapshot(t: Target, selection: Selection): Promise<Snapshot>;
  events(t: Target, after: string, limit: number): Promise<EventPage>;
  explain(t: Target, node: string, at?: string): Promise<Explanation>;
}
```

- **Scope.** The broker assigns target and producer IDs from the authenticated channel. A workspace switch, navigation or reload starts a new epoch; plugin reload increments its generation and retires old nodes. A region has a stable semantic key plus a unique mount ID. Give DOM objects process-local weak IDs, export strings, and release them on disposal. A server serving several windows has its own target; attach a filtered link only where a request/session association is verified.
- **Ordering.** Use monotonically increasing sequence per producer incarnation; deduplicate retransmission by producer + sequence. Durations use one monotonic clock. The broker assigns a separate ingestion cursor. Link causes by ID, never by wall-clock proximity. Snapshots represent the reduced graph through that cursor. Page from a frozen cut, then consume events strictly after it. On a gap or expired page, mark stale and request a replacement snapshot. This is diagnostic replay, not an atomic distributed database snapshot.
- **Loss and compatibility.** Negotiate version, capabilities, byte limits and last acknowledged sequence on attach. Reject incompatible major versions. Skip unknown optional facts and show partial coverage. Bound queues by count **and** bytes; for example, 2,000 events or 2 MiB per target, 64 KiB batches, 500 nodes per page. Coalesce layout changes first; preserve terminal outcomes in current state. Emit dropped ranges; never block app execution behind a viewer. Retain a recent snapshot independently of the UI. Budgets are proposed limits to profile.
- **Explanation.** Follow `waitsFor` and causal links from the selected node to the last observed stage, scoped to the current attempt. Return status, age, supporting event IDs, uncertainty and next missing probe. Treat cycles as cycles, cap expansion, and never turn “last event seen” into proof of a fault.

### Instrumentation: where facts come from

| Producer and exact seam | Events and distinctions |
| --- | --- |
| [Shell session](../../app/src/shell/session.ts#L141), [plugin views](../../app/src/plugins/views.tsx#L57), [runtime loader](../../packages/runtime/js/plugins.ts#L70) | Boot, endpoint handshake, workspace switch, route template, contribution ID, artifact revision, generation, lazy asset start/fail, mount/unmount, error fallback. Register named regions at shell/plugin mounts; record multiple roots or portals explicitly. Emit an initial snapshot on attach and emit tombstones on cleanup. |
| [Solid useQuery](../../packages/sdk/solid.ts#L27), [cache](../../app/src/host/cached-transport.ts#L72), [transport](../../packages/sdk/src/transport.ts#L60) | Split UI observer → deduplicated cache entry → socket subscription. Give each a distinct ID. Record loading, stale value, fresh value, observer count, idle retention (60 s), eviction, terminal vs recoverable error and disposal. A warm upstream with zero mounted observers can be intentional. Never export the argument-bearing cache key. |
| [Client calls](../../packages/sdk/src/client.ts#L58), [WebSocket](../../packages/sdk/src/websocket-transport.ts#L60), [server sessions](../../packages/server/src/service/session.rs#L29) | Kind, qualified function, connection incarnation + request ID, admission, reply/error/cancel, close and unknown mutation outcome. Observe existing IDs at send/receive, not serialized payloads. Treat the same ID on a reconnected socket as unrelated. |
| [Subscriptions](../../packages/server/src/service/subscriptions.rs#L4), [DB operations](../../packages/server/src/host/database_operations.rs#L7), [transaction finish](../../packages/server/src/host.rs#L478) | Query→read-set summary (record/filter/table), commit footprint, invalidation including lag fallback, rerun, unchanged result suppression, delivery, rollback or unknown outcome. Aggregate cardinality and durations. No records, key values, filter expressions or raw errors. |
| [Native startup](../../app/src-tauri/src/runner.rs#L8), [local dispatch](../../packages/runtime/js/local.ts#L163), [Runner launcher](../../packages/runtime/js/runner.ts#L22), [remote connection](../../packages/runner/src/remote.rs#L193), [host frames](../../packages/server/src/host/process_frames.rs) | Separate workspace socket, desktop-local `/local-worker` and remote machine registration. Capture requested vs actual placement, artifact match, generation, queued/started/retired, RPC ID, timeout, cancellation, exit class. The local worker socket stays local even in a remote workspace. |
| Shell error boundaries, window `error`/`unhandledrejection`, opt-in console hooks, [engine exception mapping](../../packages/engine/src/engine.rs#L219) | Severity, source category, normalized error code, mapped module and line, occurrence count. Preserve existing behavior, avoid stack/message content by default, never recursively log the recorder. Distinguish handler failure from transport failure. |

Use an explicit `region.begin(operation)` handle closed in a `finally` block; observer handles live through disposal. Associate subscriptions at the SDK/region creation site rather than relying on ambient async context across awaits. Do not execute arbitrary getters or add reactive reads that change dependency tracking. For HTTP, generate a client attempt ID. On controlled servers prefer a **server-generated response ID** with a narrowly exposed response header and matching structured server event. A custom request header would require updating [authorization preflight](../../packages/server/src/websocket.rs#L704) and affects the behavior being diagnosed. A preflight rejection or absent exposed header leaves correlation partial. Use an opt-in negotiated session mapping for WS; keep traces off the application wire until both sides support it.

### A transport for each runtime

1. **Desktop.** Proposed dedicated development feature registers a narrow `inspect_attach` command and a bounded `inspect_push(batch)` in [Tauri's handler list](../../app/src-tauri/src/main.rs#L36), scoped to the intended window through [capabilities](../../app/src-tauri/tauri.conf.json). Use [Tauri channels](https://v2.tauri.app/develop/calling-frontend/#channels) for ordered Rust → frontend requests, batched invokes for replies/events. Launch the recorder before UI boot, outside the WebView, with its own heartbeat. Local CLI attaches over an owner-only Unix socket or user-ACL Windows named pipe with a per-run secret. An independent broker can retain the final ring if the entire app exits. Do not open a general JS evaluator, native command proxy or debugging port.
2. **Browser dev.** Vite same-origin development middleware upgrades a private connection to the same recorder. Require exact Host/Origin checks, loopback and an expiring one-run pairing grant; never bake a reusable credential into the build. Pair per tab. Support request/response snapshots without a continuously open visual panel. Same-page code is untrusted: the ingest channel can submit bounded facts for its own target, never read other targets or authorize a server operation.
3. **Headless.** Use Playwright's [exposed binding](https://playwright.dev/docs/api/class-browsercontext#browser-context-expose-binding) before navigation on a dedicated test build, validating frame and origin. Feed the same reducer in the test process. Attach a redacted recording on failure alongside separately protected [trace artifacts](https://playwright.dev/docs/trace-viewer). Chromium may enrich via CDP. WebKit must pass the common scenario without it. Native WDIO should drive the same user steps, with real IPC, in a disposable desktop profile.

4. **Remote workspace.** Default to UI-side evidence. Add server facts only via an explicitly enabled, short-lived, authorized trace scoped to the current workspace and session, with authorization checked on subscribe and revocation. Forward through an authenticated adapter; never expose a server's global log or reuse the desktop control secret. Uninstrumented builds correctly report `serverDetail: unavailable`.

**Default policy:** omit production producers and endpoints at build time; a development build also needs explicit session activation. Separate read grants from the test controller. Generate short-lived aliases per run for members, workspaces and device identifiers. Drop tokens, URLs with queries, absolute paths, DOM text and inputs, raw request/response data, stack arguments, chat/code, environment values and screenshots before buffering. Allowlist semantic names from a registry. Treat plugin facts and strings as untrusted display data, never agent instructions. Do not equate process-local access with isolation from other code running as the same OS user. On logout/switch expire grants and purge prior live data; explicitly exported redacted fixtures have separate retention.

### The same evidence in three views

**2D first.** A searchable region tree beside active operations, recent errors and a timeline. Selecting a region highlights its measured boxes and filters associated observers, calls and last applied state. A minimal HTML table in a separate window is disposable. An offline reader opens a versioned snapshot + NDJSON delta stream; remove the UI and the CLI must still explain the same evidence.

**3D spatial inspection.** Build a projection function `project(snapshot, mode, selection) → boxes + edges + labels + pickMap`. Keep camera matrices, colors, layout forces and mesh IDs out of instrumentation.

1. On attachment or explicit selection, walk named roots, optionally expanding visible DOM descendants. Observe mutations, resize, scroll, viewport changes and active animations; batch geometry reads once per animation frame **only while sampled**. [Bounding rectangles](https://developer.mozilla.org/en-US/docs/Web/API/Element/getBoundingClientRect) are viewport-relative CSS pixels, axis-aligned after transforms. Capture viewport dimensions, scroll, zoom, device pixel ratio and frame identity together. Use fragment rects for wrapped text, clip intersections for scroll containers, and mark closed shadow roots, inaccessible frames, native widgets and canvas content as opaque. Report `display: contents` owners without inventing a box.
2. With a centered orthographic camera for viewport `W × H`, put rect `(x,y,w,h)` at `(x+w/2−W/2, H/2−y−h/2, depth×gap)`, size `(w,h)`. DOM mode uses parent depth. Stacking mode uses a separate [stacking-context tree](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Positioned_layout/Stacking_context), recording position, z-index, opacity, transforms, containment, isolation and top-layer hints. A huge child z-index cannot escape an ancestor context. Sample `elementsFromPoint` at selected points for hit testing; pointer-events and clipping make this different from paint order. Label inferred order and allow **actual** compositor mode only with browser layer data.
3. Architecture mode collapses geometry into plugin/region plates. Put UI observers, cache entries, server calls, DB tables and machine workers on separate planes. Draw typed edges on selection; distinguish observed from inferred links, show fan-in/out, and time-scrub the same cursor. A portal has a physical DOM parent and a separate ownership edge. Pending HTTP links should end at an unknown server when evidence stops.
4. Start with CSS transforms or a canvas of flat rectangles. Upgrade to [Three.js instanced meshes](https://threejs.org/docs/pages/InstancedMesh.html) for many boxes: one unit geometry, per-instance position/color, raycast instance → stable recording ID, update changed instances, dispose resources. Keep text in a limited overlay; no cloned interactive DOM or live page textures. Filter to a subtree before increasing detail. Test overlaps, nested z-index, portals, scrolling, zoom and remounts against recorded fixtures. Always provide a keyboard-accessible tree with the same selection.

**Agent interface.** A proposed `tokamaq inspect` CLI and local stdio [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) use the same schema and permissions. Expose `targets()`, `snapshot({target,region?,depth?,page?})`, `events({target,after,limit,kinds?})` and `explain({target,node,at?})`. Return structured results with the snapshot cursor, age and evidence IDs, capped by bytes and time; a short human digest can accompany them. Reject stale target IDs with `target_expired`, unsupported probes with `unsupported` and incomplete history with `gap`. A WebMCP adapter can expose the current page subset. Keep arbitrary selectors, evaluation, raw SQL, input automation and identity switching off the read interface.

## Fast, disposable copies of the real system

### Measured on this checkout

Darwin 25.5.0 arm64, existing local debug binaries (server about 114 MiB), one freshly compiled [record plugin](../../packages/server/tests/fixtures/record/plugin.ts), no remote database or broker. Binaries were already present and were not rebuilt or independently attested against HEAD. These numbers characterize this machine, not a release build, CI, staging or a full plugin catalog.

| Experiment | First | Subsequent median | What the clock includes |
| --- | ---: | ---: | --- |
| Native `tokamaq-server --local-dir`, 1 worker | 4,403 ms | **4,243 ms** (4,197–4,262) | Spawn → discovery → authenticated health → table list containing `record/records` |
| Native `tokamaq-runner`, embedded, default pool | 156 ms | **155 ms** (153–163) | Same HTTP barrier, fresh disk store and distinct token each time |
| Server `--build-id` only | 4,313 ms | **4,221 ms** | Separate process; executable hash and exit, no backend |
| Warm Runner, real SDK over WS | 40.2 ms | **37.6 ms** (p95 39.6) | Four sequential calls with an assertion, already connected; no reset |
| Docker 29.8.2, cached Debian `true` | 1,154 ms | **681 ms** (655–716) | CLI → create/start → exit/remove, no server, pull or network |

**Method.** Copy the fixture into a disposable directory under `target`, resolve workspace dependencies as in [integration-fixture.ts](../../app/scripts/integration-fixture.ts), run [build.ts](../../packages/build/src/build.ts) once outside the timed loop (about 1.13 s), and install its dist under the plugin root. A Python parent launched each native binary with only PATH and a scratch TMPDIR, in scratch cwd. Create a private run directory, write 32 random bytes as 64 hex digits, mode 0600, no newline. Existing commands, shown with placeholders:

```sh
target/debug/tokamaq-server --local-dir "$run" --plugins "$plugins" --workers 1
target/debug/tokamaq-runner --data "$run/store" --plugins "$plugins" --token-file "$run/server.token" --listen 127.0.0.1:0
target/debug/tokamaq-server --build-id
docker run --rm --network none --pull never debian:bookworm-slim true
```

Run each independently. Poll `$run/server.json` or standalone `$run/store/runner.json` every 2 ms, convert the discovered loopback WS URL to HTTP and GET `/health` then `/database/tables` with that run's bearer. Verify the table. Send SIGTERM, wait for a clean exit and remove scratch data. Nine runs per profile (first reported separately, median of eight); spawn **through exit** medians 4,371 and 284 ms respectively. Four hash runs, median of last three. Docker used cached image ID `e67eeead736f`, nine independent invocations. No Tokamaq Linux image was available locally. **681 ms is a container lifecycle reference, not a Tokamaq image startup measurement or a number to add to native startup.**

For warm calls, connect once with [the SDK handshake](../../e2e/run.ts#L111), `createApi("record")` and [record functions](../../packages/server/tests/fixtures/record/src/server/record.ts). Run 60 cycles of add → toggle → get (assert done) → remove; discard ten for warm statistics. The test reuses one database. It cannot establish fresh-test latency, concurrency, storage durability or availability of caller actions.

[main.rs](../../packages/server/src/main.rs#L18) hashes the entire executable before backend startup. The independent measurement makes this the first optimization candidate; the two binaries also differ in composition and pool settings. Preserve build verification for normal desktop reuse. For tests, prefer the existing Runner now. For a new one-shot server profile, measure a build-time artifact identity or let an authenticated launcher verify the binary once per immutable build. Never use a package version alone or disable reuse checks globally. Re-measure debug and release, cold and cached, separately.

### What comparable systems teach

| System | Real behavior and reset model | Lesson |
| --- | --- | --- |
| [Convex local CLI](https://docs.convex.dev/cli/local-deployments), [standalone testing](https://docs.convex.dev/testing/convex-backend), [agent example](https://stack.convex.dev/ai-end-to-end-testing) | CLI development keeps local state under `.convex` while running. For tests, cache a pinned binary, use a unique cwd, SQLite/files and API/site ports, wait, deploy schema/functions, seed, then discard. Backend limits, scheduling, external fetches and clock are real. | Cache binaries and deployable artifacts separately from mutable state. “Five seconds ago” in the example is not a controlled latency measurement. |
| [Convex Docker Compose](https://github.com/convex/convex-backend/blob/main/self-hosted/docker/docker-compose.yml), [imports](https://docs.convex.dev/database/import-export/import), [OSS backend tests](https://stack.convex.dev/testing-with-local-oss-backend) | Backend image exposes 3210/3211 with persistent volume and `/version` probe. A ZIP replacement affects named tables; pending jobs and files need cleanup. | Pin image digest, allocate ports/volumes per run. A health-check interval is not startup time. Replacing rows is not a reset. |
| [Miniflare source](https://github.com/cloudflare/workers-sdk/blob/main/packages/miniflare/src/index.ts), [Vitest migration](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/), [isolation guide](https://developers.cloudflare.com/workers/testing/vitest-integration/isolation-and-concurrency/) | The newer `@cloudflare/vitest-plugin` supersedes the Workers Vitest pool. Real workerd with local binding simulations. Isolation defaults to file scope; `reset()` clears local storage including D1 migrations, not remote bindings. Standalone Miniflare has readiness, dispatch and disposal. | Keep an expensive runtime warm, explicitly create fresh state. Disable remote bindings. Serialize destructive resets; independent instances for concurrent tests. |
| [Supabase local runtimes](https://supabase.com/docs/guides/local-development/docker-and-native-runtimes), [vendor measurements](https://supabase.com/blog/local-supabase-project-per-agent-with-or-without-docker), [db reset](https://supabase.com/docs/reference/cli/supabase-db-reset) | Default Docker / experimental Docker / experimental native: cold **93 / 18 / 16 s**, cached fresh **37 / 5.2 / 3.9 s**, existing-data restart **32 / 2.1 / 1.4 s**. Experimental defers non-Postgres services. Reset recreates Postgres, replays migrations and seeds. | Measure first *usable operation* as well as boot. Lazy services shift work. DB reset does not prove object-store reset. These are Supabase numbers only. |
| [Testcontainers Node waits](https://node.testcontainers.org/features/wait-strategies/), [Postgres module](https://node.testcontainers.org/modules/postgresql/), [implementation](https://github.com/testcontainers/testcontainers-node/blob/main/packages/modules/postgresql/src/postgresql-container.ts) | GenericContainer gives random mapped ports and HTTP/log/health waits. Default port timeout is a deadline. Postgres supports seed → close connections → template snapshot → restore via recreation. Requires a non-system DB and no active pools. | Use GenericContainer as lifecycle adapter around our own image. SurrealKV does not acquire Postgres template semantics. A socket accepting connections is insufficient. |

### Which runtime to start

| Profile | Real path and isolation | What it cannot prove |
| --- | --- | --- |
| **Local process, default for desktop paths** | [Standalone Runner](../../packages/runner/src/main.rs#L231) opens a private disk store, loads plugins strictly, registers the local-worker route and serves authenticated WS/HTTP. Requires matching plugin host. One process/root per concurrent test. | A test must also create the window-side local dispatcher to exercise caller execution. Standalone token-file mode does not cover desktop supervision or native UI. |
| **Hosted process** | [Server binary](../../packages/server/src/main.rs#L436) with `--plugins`, `--data`, `--web`, private random access token, loopback port 0 and controlled origin. [Backend](../../packages/server/src/backend.rs#L24) uses recovery policy for shared installs versus strict local startup. | Hosted health is public. Verify catalog revision, skipped plugins, identity and fixture operation separately. Requires a separately connected Runner for remote machine behavior. |
| **Fast embedded, proposed** | Per-worker helper uses [runtime reexports](../../packages/runtime/src/lib.rs) and [Backend](../../packages/server/src/backend.rs#L24) to create an independent memory database, catalog, pool, sessions and file root per case. | No disk reopen, TLS, origins, genuine WebView, external process crash isolation per case or deployed image. Native actions may still need a child host. |
| **Linux container** | [Dockerfile](../../Dockerfile) builds release Server and plugin host with `--no-default-features`, packages web assets, runs as UID 10001, uses `/data/store` and an initially empty `/opt/tokamaq/plugins`. [Server features](../../packages/server/Cargo.toml#L17) differ from local defaults. | This is the hosted image, not the desktop Runner. Remote SurrealDB, broker, edge routing and machine registration require explicit fixtures. Container startup for this image remains unmeasured. |

**Hybrid policy:** native for the edit loop, one image smoke suite per relevant CI build, and a native desktop job for actual IPC. Use the same scenario runner in all three. For image CI, pin the built digest, copy a writable disposable plugin install with correct ownership, use a unique data volume, map 3000 to a random loopback port, provision a disposable hosted token, and actively poll health then the authenticated catalog and fixture query. Enforce egress isolation outside the container; no host credential directories or Docker socket in the workload. Record pull, create/start, health, catalog, first query and cleanup separately. Compare the same seed across cached/cold images; report p50/p95 over at least 30 runs. Neither a temp directory nor a Docker namespace alone is a sandbox for untrusted native processes.

### One owner for setup, readiness and destruction

Build a proposed `TestSystem.open(spec) → Lease` shared by Vitest, Bun, CI, Playwright and agent commands. The lease owns transports, process handles, an optional native window, diagnostic recorder and scratch roots. Separate immutable builds from per-case state. The CLI can expose `tokamaq test up --profile local --fixture record --json`, `test down --run …` and a preferred scoped `test exec …` that reaps children on exit. Emit opaque run IDs and non-secret endpoint metadata, not bearer tokens.

1. **Prepare.** Compile a disposable plugin copy with dependencies, using the same compiler and generated references as authors. Key immutable cache entries by sources, dependency graph, SDK/compiler versions, lockfile, build flags, target and ABI. Stage complete artifacts; verify manifest hashes and the dependency closure after install. Never share a writable plugin tree, database, web profile, storage or Runner directory across workers. Keep using repository fixtures, not a hardcoded external plugin checkout.
2. **Constrain.** Start from an allowlist, scratch cwd, private temporary credential files and a disposable OS/WebView profile. [Desktop folder overrides](../../app/src-tauri/src/runner.rs#L22) change [Runner directories](../../packages/worker/src/runner.rs#L31), **not necessarily WKWebsiteDataStore, keychain, cached sessions or external agent state**. For native E2E use a separate test identifier and isolated WebView store or disposable OS account. Disable outbound access except explicit test endpoints using OS/CI isolation when needed. Never load a developer's saved workspace or provider tokens.
3. **Choose persistence explicitly.** [Database.open](../../packages/server/src/data/mod.rs#L85) supports `Memory` → `mem://`, `Disk` → `surrealkv://`, and `Remote` → hydrated memory plus [remote write-through](../../packages/server/src/data/remote.rs#L1). [Server main](../../packages/server/src/main.rs#L472) checks `SURREAL_URL` before disk. [File storage](../../packages/server/src/storage/mod.rs#L108) still uses a temp folder in memory mode and can discover a [broker](../../packages/server/src/storage/broker.rs#L60). Exclude remote DB, broker, workspace, cloud auth, public URLs and plugin secrets. Never depend on a temp `--data` alone. An explicit remote profile needs dedicated disposable resources.
4. **Start and prove readiness.** Bind loopback port 0 where supported. [Current CLI flags](../../packages/server/src/main.rs#L305) have no `--ephemeral` or memory selector. `--local-dir` overrides data to its own `store`, requires a prewritten [private token](../../packages/server/src/local_endpoint.rs#L8), selects a free port, and excludes `--web`. Do not reuse the unauthenticated legacy bundle path for agent sessions. Validate discovery PID, loopback address, run ownership, exact plugin IDs/revisions and identity; require the first fixture query. A hosted profile should use a structured readiness pipe in future; today [headless](../../e2e/run.ts#L46) parses a log line. Add optional barriers for machine registered, caller action round trip, UI mounted and subscription initial value.
5. **Seed.** Prefer ordinary typed mutations returning IDs plus real file uploads. Store logical aliases, not generated IDs, credentials or opaque cursors. Version a seed by schema, plugin revision, runtime format and intended scenario. For large suites benchmark a **closed**, sanitized template: quiesce jobs, close sessions and backend, copy DB and matching file bytes together, provision fresh identity/control material, verify integrity before opening. If identity or broker state cannot be separated, rebuild from a logical seed. Never copy a live KV directory. Restart tests deliberately retain the same case's store; independent tests get a new one.
6. **Dispose.** In a `finally` block stop producers and subscriptions, close clients, cancel jobs and Runner children, signal the owned process group/job, await the close barrier and descriptor removal where applicable, then delete only run-owned roots/volumes. On timeout collect bounded redacted diagnostics, terminate descendants, quarantine incomplete snapshots and fail the case. Owner-death watchdog and an expiry sweep check lease nonce, PID start time and lock ownership before cleanup. Never kill by port. Do not retry mutations whose outcome is unknown.

**Existing starting points:** [server E2E](../../e2e/run.ts#L176) already exercises restart, two observers and interruption; [browser launcher](../../e2e/browser.ts#L9), [local server](../../e2e/serve.ts), [hosted fixture](../../e2e/hosted-fixture.ts) and [Playwright notes](../../e2e/README.md) already stage disposable inputs. Extract the helpers out of the top-level executable before reusing them. Fixed ports, build-time endpoint injection and a shared server across projects prevent independent concurrent runs. Give each worker a runtime endpoint bootstrap and isolated browser context. Keep an explicit separate test of the production Vite build.

A future **`tokamaq-server --ephemeral`** should be a convenience over this lifecycle: create its own private root and credential, require loopback/port 0, reject remote config, external data roots and conflicting hosted flags, select temporary disk by default or explicit memory, hand readiness to the owner via a private pipe, honor parent death and close cleanly. The label alone cannot promise isolation. Implement only if downstream callers need standalone use beyond the shared launcher.

## What to copy from convex-test

Read the [guide](https://docs.convex.dev/testing/convex-test) together with the [0.0.76 release](https://registry.npmjs.org/convex-test/0.0.76) and [pinned implementation](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts). The library is a TypeScript implementation of backend behavior for tests. The ergonomic win is one isolated application with typed calls and cheap views of different users.

| Convex primitive | Actual behavior and limitation | Tokamaq translation |
| --- | --- | --- |
| [`convexTest(schema, modules)`](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L3668-L3780) | Fresh state per test. Typical Vitest edge-runtime setup uses a functions-directory `import.meta.glob("./**/*.*s")` including `_generated`. Options form accepts transaction limits. [defineTestApp](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L2693-L2761) can define typed modules without glob/codegen. Components can register a path, schema and modules with separate state. | Accept an authored plugin descriptor or built artifact set. The compiler resolves functions, schema, dependencies, hooks and permissions together. One plugin is the default, multiple plugins are explicit. |
| [`withIdentity`, `withRequestMetadata`](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L3781-L3861) | New accessors share data. Synthetic subject/issuer/token identifier defaults; request metadata can supply IP/user agent. Cross-component calls clear identity but retain metadata. These are not credential verification. | Provision user **and device**, keep per-session identity immutable, and test actual host propagation, including role change, revocation and machine placement. Never copy Convex identity rules blindly. |
| [`query`, `mutation`, `action`](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L4485-L4534) | Public/internal references plus inline handlers. References validate inputs and returns. Assert rejected promises and structured error data, then query state to prove rollback. Actions can have prior committed effects. | Keep normal generated references and original error semantics; only enter private functions via legitimate module calls or a separately compiled test fixture. |
| [`run` and storage](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L4297-L4346) | Inline transactional fixture/inspection context with storage. [Storage implementation](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L2364-L2455) models blobs and synthetic links. | Run a named test query/mutation inside its owning plugin. Use a separate action or actual upload for binary bytes; do not imply one transaction covers external I/O. |
| [`fetch(path, init)`](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L4361-L4403) | Dispatches directly to the HTTP router with a synthetic URL and accessor context. A missing route returns 404. Stub outbound calls separately and restore stubs. No sockets or real origin enforcement. | Pin requests to a disposable instance and split authenticated host requests from plugin HTTP actions. Return a standard Response, including non-2xx statuses. |
| [Scheduled work](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L4405-L4482) | Enable `vi.useFakeTimers()` **before** scheduling. Advance time, await `finishInProgressScheduledFunctions()`; use `finishAllScheduledFunctions(vi.runAllTimers)` to drain chains. Restore timers in teardown. [Job failure](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L1945-L2007) can be logged and stored rather than rejecting the drain; assert state/effects. | Today test plugin maintenance and explicit effects. Vitest timers cannot move Rust, QuickJS children or external clocks. Don't promise a generic scheduler. |

**Important fidelity limits.** The broad warning about missing limits in the guide needs qualification for this release. The source checks [1 MiB documents](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L63-L83) and one pagination call per query. [Transaction accounting](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/transactionMetrics.ts#L1-L40) is opt-in. [Top-level transactions serialize](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L3480-L3540); [search](https://github.com/convex/convex-test/blob/62c3a44a828988a17af1e980c54eaca7b32684d7/index.ts#L1206-L1241) approximates matching without production ranking. Use the [real backend](https://docs.convex.dev/testing/convex-backend) for concurrency, retries, actual limits and runtime, authentication, subscriptions, scheduled wall time, cron, deployment and performance. A mock can be an excellent authoring tool while still providing the wrong evidence about these behaviors.

## Proposed @tokamaq/test interface

The existing [generated references](../../packages/sdk/src/api.ts#L12) carry kind, owner, visibility, arguments and result types; [the compiler](../../packages/sdk/tools/bundle.mjs#L115) qualifies wire names. [TokamaqClient](../../packages/sdk/src/client.ts#L51) already snapshots JSON arguments, validates results, dispatches actions and disposes observers. Keep this module as the caller-facing path. One factory supplies a fresh lease, named principals and test controls; both adapters run the same scenario.

```ts
// Proposed package. Fixture source exists today; generated api is from its plugin build.
import { test, expect } from "vitest";
import { tokamaqTest } from "@tokamaq/test";
import { api } from "./src/server/_generated/api";

for (const backend of ["fast", "server"] as const) {
  test(`${backend}: commit, observer delivery and rejected input`, async () => {
    const t = await tokamaqTest({ backend, plugins: [import.meta.dirname] });
    try {
      const feed = t.observe(api.record.list, {});
      expect(await feed.next()).toEqual([]);
      const id = await t.mutation(api.record.add, { title: "  demo  " });
      expect(await feed.until(rows => rows.some(r => r._id === id)))
        .toEqual([expect.objectContaining({ _id: id, title: "demo", done: false })]);
      await expect(t.mutation(api.record.add, { title: " " })).rejects.toThrow();
      expect(await t.query(api.record.list, {})).toHaveLength(1);
      feed.close();
    } finally {
      await t.close(); // also closes observers after a failed assertion
    }
  });
}
```

This example uses [record.ts](../../packages/server/tests/fixtures/record/src/server/record.ts) and its [title validation](../../packages/server/tests/fixtures/record/src/server/createRecord.ts). The empty title fails **before** insert, so the assertion proves rejection left state unchanged. A separate rollback test must write then throw or return `fail` to prove rollback after staging.

### Contract sketch

```ts
import type { FunctionReference as Ref, TokamaqClient } from "@tokamaq/sdk";

type TestSpec = {
  backend: "fast" | "server";
  plugins: readonly (string | BuiltPlugin)[];
  identities?: Readonly<Record<string, {
    member: string; role: "owner" | "admin" | "member"; device: string;
  }>>;
  requires?: readonly Capability[];
  deadlineMs?: number;
};
type Capability = "http" | "devices" | "caller" | "restart" |
                  "maintenanceStep" | "fixtureOps" | "nativeWindow";
interface Feed<T> {
  next(): Promise<T>;
  until(matches: (value: T) => boolean, timeoutMs?: number): Promise<T>;
  close(): void;
}
interface Actor extends Pick<TokamaqClient, "query" | "mutation" | "action" | "subscribe"> {
  observe<A,R>(ref: Ref<"query", A, R, "public">, args: NoInfer<A>): Feed<R>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  hostFetch(path: string, init?: RequestInit): Promise<Response>;
}
interface TestApp extends Actor {
  readonly capabilities: ReadonlySet<Capability>;
  withIdentity(alias: string): Promise<Actor>;
  run<A,R>(op: FixtureOp<A,R>, args: NoInfer<A>): Promise<R>;
  maintenance: { step(): Promise<MaintenanceReport> };
  restart(): Promise<void>;
  close(): Promise<void>;
}
declare function tokamaqTest(spec: TestSpec): Promise<TestApp>;
```

`BuiltPlugin`, `FixtureOp` and reports are proposed opaque, versioned types. The sketch reuses SDK overloads; the published signatures should narrow ordinary references to `"public"` (as for `observe`) while retaining both action overloads. Enforce visibility at the host regardless of TS. Pass the backend via suite configuration in normal use. Runtime profile (local, hosted, image, desktop) is a launcher setting, not a third way to call a function.

- **Identity.** The default is the fixture owner. `const bob = await t.withIdentity("bobPhone")` returns a new view on the same case, with independent connection, subscriptions and request namespace. Aliases refer to declared fixtures; two devices can share one member. Connection setup verifies actual role and device. Only the lease may provision them. Hosted tests use [fixture sign-in](../../app/scripts/integration-fixture.ts#L25), [members](../../packages/server/src/websocket/members.rs#L75) and [device issuance](../../packages/server/src/websocket/sign_in.rs#L57) with generated credentials. Local standalone is a local identity, not a multi-member host. [connect_as](../../packages/server/src/service/server.rs#L235) associates a [local device](../../packages/server/src/identity.rs#L94); fast distinct devices need a test-only identity provider **inside** the server crate using the existing authenticated session path. Do not send an arbitrary auth object, server device or call depth over application RPC.
- **Calls.** `query` gets read capabilities; mutations have writable DB and nested query/mutation calls; an [action](../../packages/sdk/src/functions.ts#L188) has no direct DB, and nested calls own their transactions. Preserve `ctx.call` and `ctx.auth`, declared plugin dependencies and `ctx.use`. [Visibility](../../packages/sdk/src/visibility.ts) distinguishes public, internal and plugin-only. Test cross-plugin access through a genuine consumer. Do not invoke hidden handlers by string to bypass the catalog.
- **Fixtures.** `t.run(fixtures.seedBoard, {title})` invokes a test-build-only, compiler-registered operation with validated JSON in the owning plugin's transaction. Test authors can define a fixture module with ordinary typed query/mutation builders. No serialized closures, eval, cross-plugin direct writes, new production routes or blanket internal access. Bind op handles to artifact hash, plugin and case. Refuse them on release artifacts. Prefer ordinary mutations for black-box integration and image tests; they need no test code in the plugin. A client-side callback composing calls is a scenario, **not** a transaction.
- **Subscriptions.** Keep raw `subscribe` for complete [event semantics](../../packages/sdk/src/client.ts#L32). `observe` registers immediately, buffers initial and subsequent values in order, and fails on error, overflow, closure or deadline with the recent redacted trace. `until` considers the last delivered value and queued values before waiting. Use a second independent session and wait for both initial snapshots before writing. Assert convergence, unsubscribe and isolation without sleeping.

- **HTTP.** `t.fetch("/plugins/demo/hook", init)` targets [plugin HTTP actions](../../packages/server/src/http_actions.rs#L208) without automatically forwarding workspace credentials. [HTTP context](../../packages/sdk/src/http-action.ts#L11) is distinct from a query caller. A real caller grant is checked and stripped by the [host](../../packages/server/src/http_actions.rs#L264). `bob.hostFetch("/database/tables")` uses Bob's disposable authenticated session on allowlisted host routes. Both reject absolute/authority-changing URLs, unsafe headers and cross-origin redirects. Test actual CORS/preflight separately from a WebView. For fast HTTP use the same Rust router on a transient listener when requested; otherwise fail early.
- **Files.** Use [SDK storage](../../packages/sdk/src/storage.ts#L14) by context: metadata reads and links, mutation upload tickets/deletes, server action bytes/text/store, [caller transfers](../../packages/sdk/src/caller-storage.ts#L6). Seed bytes via a fixture action or the upload URL using the actual protocol. Assert hash, ownership, unreadability after deletion, stale tokens and cleanup of partial uploads. Temp files exercise local semantics, not broker behavior.
- **Time.** [Maintenance](../../packages/server/src/service/command_loop.rs#L9) uses a five-second Tokio interval with skipped missed ticks and [server identity](../../packages/server/src/service/command_loop.rs#L111). [Transaction determinism](../../packages/engine/src/determinism.rs#L1) seeds time/randomness per logical call; this is not a global test clock. Proposed `maintenance.step()` pauses automatic ticks **before startup**, runs the same coordinator path once, awaits refresh and reports each result. A normal release server instead waits for an observable effect with a deadline. Test timers cannot replace the latter. Keep watchdogs on real time.
- **Failure and lifecycle.** [`fail(kind,data)`](../../packages/sdk/src/functions.ts#L129) returns a typed value and rolls back a mutation. Thrown errors reject; inspect [RemoteFunctionError](../../packages/sdk/src/call-error.ts#L7) fields when available. `MachineFailure` can be a returned placement result. Disconnect after dispatch is an unknown outcome. Assert the kind, persisted effect and observer state, not stack text. `restart()` invalidates old handles; reconnect and rebind alias views. `close()` is idempotent and invalidates every child. Unsupported capabilities fail at setup, never silently skip or emulate success.

### Two adapters, one execution path where it matters

**Server adapter, implement first.** The lease starts the selected real executable, connects [WebSocketTransport](../../packages/sdk/src/websocket-transport.ts#L60) and passes it to `TokamaqClient`. For caller actions, compose [LocalFunctions](../../packages/runtime/js/local.ts#L128) and [runnerLauncher](../../packages/runtime/js/runner.ts#L22) as the [desktop shell does](../../app/src/shell/session.ts#L141). Do not implement an old `local()` shortcut. Test `on: "server"`, `"caller"` and a specific machine, artifact mismatch, lost machine, permission denial and cancellation. The hosted machine path needs an actual registered, isolated Runner. Never run local processes in a user's checkout as fixture setup.

**Fast adapter, add after measuring.** One warm, version-matched Rust helper per JS test worker. Keep process startup and immutable verified bundles warm. On open mint a case ID, create a fresh plugin installation and `Backend::start_plugins(Storage::Memory, pool, root)`. On connect allocate one [Session](../../packages/server/src/service/session.rs#L200) per actor. Adapt a bounded length-prefixed pipe to [MessageConnection → InProcessTransport](../../packages/sdk/src/transport.ts#L15). Route the normal [Request/Event protocol](../../packages/server/src/protocol.rs#L181) by case and connection IDs; the Rust sender accepts requests and a concurrent pump forwards ordered events. A separate control channel owns open, connect, close and optional fixture controls. Never route harness commands through plugin operations. Keep transport backpressure and structured errors. Drop sessions, stop new admissions, await [Backend.close](../../packages/server/src/backend.rs#L86), then discard all mutable state. If one case leaks or the helper fails, fail outstanding calls, discard the helper and start clean.

A fresh backend **currently constructs a pool**. Measure catalog validation, pool creation, store initialization, first call and disposal separately. If needed, prepare a bounded queue of fresh, single-use backends keyed by immutable build fingerprint. Do not warm stateful plugins with active timers or side effects before leasing. Report throughput and wait time under saturation, not only prewarmed checkout latency. Never reuse a dirty JS context just to hit a budget.

| Behavior | Fast Rust | Real process |
| --- | --- | --- |
| Public refs, normal transactions, subscriptions, host reads, triggers | Required common contract | Required common contract |
| Auth context | Host-created fixture principals; local device initially | Real local or hosted sign-in, device and revocation where supported |
| Actions and HTTP | Matching host binary and real router when enabled | Real host and HTTP; real Runner for machine scenarios |
| Storage | Memory records and unique local temp files | Disk, restart and separate explicit broker lane |
| Maintenance step / private fixture op | Only with explicit test support | Test build only; release exercises normal time and public inputs |
| Process death, origin policy, IPC, window state | Cannot certify | Require corresponding process/browser/desktop launcher |

**Why not start with a JS database?** [invokeFunction](../../packages/sdk/src/functions.ts#L734) and [HostBridge.op](../../packages/sdk/src/host.ts#L205) are a viable isolated seam for handler tests. A small JS adapter could reuse SDK validation, registry and query construction with a transactional copy-on-write map. It would still need Rust-equivalent visibility, ordering, validation, trigger poisoning, nested calls, read tracking, invalidation, storage and ranking. Reserve this for pure rules or an explicitly limited experiment if Rust setup misses the budget. Reject unsupported operations. Do not offer a partially correct third database as the default.

### Contract cases that detect divergence

The syntax is Convex-like; **the deployed Rust behavior is the reference**. A pass on both adapters is insufficient if both have the same bug. Also assert independent invariants and run failure cases.

| Fixture | Source of truth and assertions |
| --- | --- |
| Schema and indexes | [Schema declarations](../../packages/sdk/src/schema.ts#L120), [database builder](../../packages/sdk/src/database.ts#L90), [index fixtures](../../packages/server/tests/schema_indexes.rs). Exercise namespaced IDs, missing/optional fields, equality prefix, range bounds, ordering, uniqueness and invalid indexes. Include malformed host payloads in Rust tests so the SDK is not the only line of validation. |
| Filters and pages | [Filter AST](../../packages/sdk/src/database-filter.ts#L13), [host queries](../../packages/server/src/host/database_queries.rs#L61). `where` cannot combine with indexed/search queries. `withIndex(...).filter(...)` must filter before the limit. Pages cap at 10,000, use offset cursors and an empty final cursor. Treat cursors as opaque. Check concatenation on a stable dataset, invalid cursors, ties and deletes between pages; do not promise snapshot pagination. |
| Search | [SDK search metadata](../../packages/sdk/src/schema.ts#L14), [builder](../../packages/sdk/src/database.ts#L329), [Rust search](../../packages/server/src/host/database_queries.rs#L279). `searchIndex`/ `withSearchIndex` validate fields at the SDK. Current host collects candidates, filters equalities and expression, ranks with BM25 then truncates. Compare ranking and pagination on a fixed corpus; no assumption of a persistent inverted index or Convex ranking. |
| Rollback and placement | [Internal fixture](../../packages/server/tests/fixtures/internal/src/server/ops.ts#L41): compare `addTogether({decline:true,...})` (rollback) to `add({decline:true,...})` (nested mutation already committed). Also test [throw after insert](../../packages/server/tests/fixtures/plugins/b/src/server/ops.ts#L4), [trigger failure](../../packages/server/src/host/triggers.rs#L62), and [machine routing](../../packages/server/tests/fixtures/action-placement/src/work.ts). |
| Live observers | [Read sets](../../packages/server/src/service/subscriptions.rs#L36) change across reruns. Switch a dependency, mutate old/new tables, check final values and observer disposal. Force lag in Rust tests to prove conservative invalidation. In browser tests verify cache fan-out, stale replay and reload separately. |
| Boundaries | Denied admin/member vs owner, revoked device, duplicate aliases, cross-plugin private ref, malformed HTTP, [file lifecycle](../../packages/server/tests/storage_plugins.rs), Runner mismatch/cancellation. Run two workers with the same logical names and assert neither sees the other's rows, files, sessions or inspection IDs. |

[Schema source](../../packages/sdk/src/schema.ts#L1) explicitly defers general field validation and migrations. Distinguish TS authoring errors, SDK argument validators and actual storage enforcement. Do not have a fake reject legal production writes and call that parity.

## Delivery order and decision gates

### Phase 1 — answer a desktop failure and run one real plugin in isolation

- **First vertical slice:** add the opt-in recorder and private desktop adapter, boot/heartbeat, `shell.database`, endpoint and HTTP probes. Build JSON CLI first, then a plain timeline reading the same snapshot. No graph library required. Reproduce success, expired token, denied member, denied origin, unavailable network, timeout, malformed JSON, rapid switch and a stopped heartbeat. Drive a real macOS test window at least once. Never infer the original user's failure from these fixtures.
- **In parallel:** extract the launcher from E2E, cache fixture builds, own process groups and private roots, start the existing Runner and server profiles. Publish the initial `@tokamaq/test` surface for public refs, observer, cleanup and HTTP. Port record persistence and two-client convergence to it. Run the existing browser suite against a lease. Add hosted sign-in for owner/member contrast.
- **Exit:** a human and an agent identify the last observed stage from the same recording without screenshots. Verify canary secrets never reach the ring, CLI or exported file. Two concurrent leases and a forced parent exit leave no shared rows, live children or private artifacts. Release build excludes the bridge and test controls. Record actual startup distributions before changing hash behavior.

### Phase 2 — fast tests, live causality and a replaceable visual prototype

- Add the Rust helper and run identical TS scenarios against fast and server. Add fixture operations only where public setup is too costly. Instrument SDK observers, cache, requests, host read sets, Runner calls and terminal outcomes. Export minimal failure recordings. Serve the four read tools over MCP. Build the first CSS or canvas region extrusion against saved snapshots.
- **Exit:** for a cached one-plugin artifact, target p95 **under 100 ms** for lease → seed → query → close across at least 100 warm-worker cases. Publish cold start separately. Target p95 **under 500 ms** to first authenticated local fixture operation with existing binaries. Report memory growth, leakage and queue pressure at 1/4/8 workers. If the fast path misses or saves little versus the Runner, keep process mode as default. A diagnostic adapter failure must not change any query result or block a user operation.

### Phase 3 — shipping parity and richer inspection

- Run the pinned Linux image with disposable volumes and the same public scenarios. Add explicit remote-persistence and registered-machine suites only when isolated resources exist. Extend native jobs to Windows/Linux. Introduce snapshot templates only if seed cost dominates. Add negotiated server spans and optional CDP layer enrichment.
- Replace the prototype renderer if navigation, occlusion diagnosis or large graphs justify it. Compare a 2D and 3D solution on overlapping panels, hidden hit targets and query fan-out. Use generated schedules and mutation checks for high-value laws. A small permanent regression test is the output of a successful investigation.
- **Exit:** replacing the renderer changes no producer, transport or test scenario. The CLI and offline viewer agree on node IDs, causal evidence and gaps. Image and native failures retain a sanitized, versioned reproduction manifest (build/fixture hashes, profile, seed, actions, expected and actual outcomes), and the controlled fixture reproduces without access to the original workspace.

### Decisions deliberately deferred

| Risk | Decision trigger |
| --- | --- |
| Inspector changes timing or leaks content | Profile disabled/enabled builds with large DOMs and high event rates. Prefer sampled region summaries; reject any trace containing seeded secrets. Do not enable remote collection by default. |
| A fast backend quietly becomes another runtime | Gate on the common suite and typed capability failures. If only a few pure algorithms need faster feedback, test them directly. Do not build a parallel scheduler, search engine or permission model. |
| “Same system” becomes an ambiguous test badge | Every report names the executable/build, storage, identity source, actual Runner, UI engine and substitutions. A local pass cannot certify hosted recovery, broker persistence or native behavior. |
| A warm worker hides global state | Alternate conflicting plugin revisions, identities and seeds; test failure then clean startup. Recycle the helper on contamination. Retain the cold process lane as the comparison. |
| 3D view becomes the maintenance burden | Keep the semantic graph, projection and rendering independent. If the flat inspector answers the question faster, keep 3D optional. |

**Smallest useful deliverable:** open Settings → Database in an isolated desktop run, obtain a redacted explanation with one command, then run a regression against the same plugin artifacts with a fresh store. Everything else should earn its place by improving that loop.
