# Bombadil, OpenTelemetry and a desktop MCP for Tokamaq

Second opinion · 2026-12-14 · `feat/cloud-poc` at `d9169e38`. Builds on [DevTools and disposable plugin tests](devtools-and-testing-architecture.md). Local links refer to this worktree. Interfaces, budgets and rollout below are proposals. Source review and spec type-check only; no new startup measurements, live credentials, browser run or native capture.

**Ship one agent loop first: start a disposable native app, open Settings → Database, see the actual window, and explain the last observed stage of its real HTTP request.** Run the same journey through Playwright against the real web build. Add Bombadil as a bounded Chromium explorer beside those tests. Adopt OTel for operations, logs and measurements, but keep a small live state model: an unfinished request, a stale WebView and a button an agent may press are three different things.

## The revised v1

```text
coding agent ── stdio MCP ── local dev broker (also usable by CLI/tests)
                              ├─ Lease: launch, pair, stop, clean up
                              ├─ Surface: controls and separate pixel capture
                              └─ Evidence: live state + OTLP ingest → bounded read model
                                    ↑                          ↑
                  private IPC / browser binding         OTLP/HTTP protobuf
                Solid agent + region probes             native host, Runner or Server
                            │                                 │
                real shell + plugin UI ── HTTP / WS ── real store + QuickJS / plugin host
                            ↑
           Playwright (web) OR Bombadil (Chromium), each on its own lease
```

| Responsibility | First implementation | Stable boundary |
| --- | --- | --- |
| Test environment | Extract existing launchers into the proposed `@tokamaq/test`. Web: fresh Runner with embedded Server. Desktop: launch Tauri and let **it** supervise the Runner. Hosted: separate real Server and fixture identities. | `Lease.open(profile, fixture, identity) → {target, capabilities, client, close}`. Reuse compiled immutable artifacts, never a dirty store. |
| Control | One Solid agent per document; desktop Tauri channel or browser binding. Native capture on macOS, page screenshot on web. | `Surface.snapshot/query/act/capture`. Explicit read, act and image grants. |
| Diagnostics | Small current-state reducer and ring in the broker; Rust OTel exporters; narrow UI adapter. | `Evidence.snapshot/events/trace/explain`, addressed by target, epoch and cursor. Only this read model feeds inspectors. |
| Verdict | Playwright and native acceptance flows, then a short Bombadil campaign. | Assertions on rendered outcomes and real persisted effects. Diagnostics explain failures; missing spans cannot make tests pass. |

Move **MCP control, native pixels and one server-side trace** ahead of the timeline, fast backend and 3D demo in the earlier plan. Keep read-only inspection, but put a separately authorized controller next to it in the same MCP. Do not design a parallel span/log protocol, embed a browser automation server in normal releases, or add an in-memory JS implementation of the engine. A real SDK-only call is useful integration coverage; “desktop E2E” requires the real window, IPC, Runner, plugins and data.

## Bombadil: use it to discover sequences, not to host the app

I inspected [upstream `dcf10359`](https://github.com/antithesishq/bombadil/tree/dcf10359b387675b498cceb6b4eb2b98921ff120) and checked the example against [release v0.8.1](https://github.com/antithesishq/bombadil/releases/tag/v0.8.1). Pin the CLI, matching spec types and Chromium build together.

- **Execution.** The [Rust workspace][bw] separates the runner, browser and terminal drivers, temporal evaluator, trace format and inspector. [BrowserDriver][bd] launches Chromium or connects to an external debugger; [browser control][bc] uses CDP. [Verification][bv] uses Boa and the Rust LTL evaluator. [Specs][bs] are JS/TS modules exporting properties and action generators. Extract small JSON observations from the page; check formulas over observed states; generate weighted eligible actions, perform one, wait for a mutation, navigation or timeout and repeat. Custom actions run in the browser. The verifier isn't a Node test process: keep lease orchestration outside it.
- **Scope.** [`browser test`][bcli] does a random walk; experimental `fuzz` runs many tests. The managed browser uses a [temporary user profile][bprofile]. External CDP can target suitable Chromium/Electron builds. Running Bombadil **on macOS** does not let it drive WKWebView. Its terminal driver does not change this. Use [Tauri's embedded WDIO path][wdio] for independent desktop input testing when needed; ordinary upstream `tauri-driver` covers Windows/Linux. Neither browser WebKit nor a [Playwright Tauri shim](../../e2e/browser/desktop.ts#L15) certifies macOS origin, IPC or lifecycle.
- **Replay.** Save the binary trace file, not just a random seed. [Replay][breplay] matches recorded actions against the available templates and can diverge. [Experimental shrink][bshrink] repeats the original to calibrate, then tries shorter candidates for one property (defaults: three calibration runs, up to five confirmation runs). This measures reproducibility, not identical root cause or proof of a global minimum. Recheck the smaller trace against the original symptom. A Bombadil trace is a UI recording, not an OTel trace or DB snapshot.

### Can it run against the 155 ms Runner now?

**Yes at the web URL, with existing pieces; not as a ready-made isolated Bombadil suite.** [The measurement](devtools-and-testing-architecture.md#measured-on-this-checkout) is median spawn → authenticated health and table list on this Mac, prebuilt debug Runner, one record plugin, fresh disk. It excludes compilation, UI readiness, Chromium and teardown. It used standalone Runner flags. The [browser helper](../../e2e/fake-agent/start-runner.ts#L25) starts the real `--desktop` Runner via stdin; benchmark that profile separately. [Default Playwright](../../e2e/playwright.config.ts#L20) actually starts [standalone Server](../../e2e/serve.ts#L9) and a hosted instance. Don't attribute the Runner number to either.

1. Copy the [integration fixture](../../app/scripts/integration-fixture.ts#L19) into a private root as [browser E2E](../../e2e/browser.ts#L9) does. Reuse [integration-browser.ts](../../app/scripts/integration-browser.ts#L18) for the first spike: start Runner, verify plugin, pass its HTTP endpoint and throwaway token to Vite. Its default directories persist; override both data and plugin roots, filter inherited environment and isolate the browser profile. For built UI, use the same pair **at build time** and serve a private preview like the E2E suite. Never publish that bundle.
2. Point Bombadil at the [UI origin](../../app/package.json#L6), not `/ws` or the Runner port. Match [allowed origins](../../packages/server/src/websocket.rs#L99) exactly, including port. Require a real boot and fixture query first; preserve boot failures as failures. [Endpoint selection](../../app/src/host/endpoint.ts#L34) uses Vite variables locally and saved credentials in hosted mode. A global `--header` or cookie is no substitute for [WebSocket subprotocol auth](../../app/src/host/auth.ts#L5). Use disposable sign-in for hosted tests. No personal OAuth, external accounts or user workspaces.
3. Start with read-only **application operations** and one lease per test/reproduction. A clean Chrome profile does not reset storage, other clients, timers, background jobs or plugin side effects. Even navigation may persist window state; check the baseline before accepting repeated runs. [Shrink creates sessions against one target][btarget], not a new Runner per candidate. For writes, initially replay individual traces with a fresh seeded lease each time; defer automatic shrink until a launcher can reliably allocate one isolated backend per browser session (e.g. a test gateway binding a fresh browser session to a fresh seeded lease across reloads). Serial execution prevents overlap, not contamination. Don't expose a reset button to the explorer.

### A Database smoke spec

This narrow owner smoke spec targets the [existing Settings menu](../../app/src/shell/settings-menu.tsx#L49), [table links](../../app/src/shell/database-sidebar.tsx#L88) and [alert](../../app/src/shell/database.tsx#L115). It intentionally stays on Database after opening it. `reached` prevents “never visited” from passing; `settles` separates loading from a rendered failure; `healthyOwner` rejects that failure. Ten and eighteen seconds are proposed bounds, allowing for the [15 s request timer](../../app/src/host/database.ts#L91). Type-checked with `tsc --noEmit` against both source trees, **not run in Chromium**. Validate selectors against the built UI before gating CI.

```ts
import { always, eventually } from "@antithesishq/bombadil";
import { actions, extract, getFingerprint } from "@antithesishq/bombadil/browser";
export { noUncaughtExceptions, noUnhandledPromiseRejections }
  from "@antithesishq/bombadil/browser/defaults/properties";

const db = extract(({ document: d }) => {
  const panel = d.querySelector('section[aria-label="Database"]');
  const list = panel?.querySelector('aside[aria-label="Database tables"]');
  return {
    mounted: !!panel,
    ready: !!list?.querySelector('a[href$="/threads"]'),
    failed: !!panel?.querySelector('[role="alert"]'),
  };
});
export const reached = eventually(() => db.current.mounted).within(10, "seconds");
export const settles = always(() => !db.current.mounted ||
  eventually(() => db.current.ready || db.current.failed).within(18, "seconds"));
export const healthyOwner = always(() => !db.current.failed);

const target = extract(({ document: d }) => {
  if (d.querySelector('section[aria-label="Database"]')) return null;
  const item = Array.from(d.querySelectorAll('[role="menuitem"]'))
    .find(el => el.textContent?.trim() === "Database");
  const el = item ?? d.querySelector('[aria-label="Settings"]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const point = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  if (!el.contains(d.elementFromPoint(point.x, point.y))) return null;
  return { fingerprint: getFingerprint(el), point };
});
export const navigate = actions(() => target.current ? [{ Click: target.current }] : ["Wait"]);
```

With a prepared private origin and this spec saved as `database.ts`, these are separate [CLI invocations][bflow]. Reset the lease between invocations; shrink only under the conditions above.

```sh
bombadil browser test --headless --time-limit 45s --exit-on-violation --output-path run.bin http://127.0.0.1:1420 database.ts
bombadil browser inspect run.bin
bombadil browser test --headless --reproduce run.bin http://127.0.0.1:1420 database.ts
bombadil browser shrink --headless --time-limit 2m --trace run.bin --property settles --output-path small.bin http://127.0.0.1:1420 database.ts
```

Select the property actually violated. Do not combine `--reproduce` with `--time-limit` or `--exit-on-violation`. Keep spec, build and seed data hashes, target URL, viewport, locale, browser version, instrumentation flags and action trace. Keep binary traces, screenshots, downloads and Playwright archives private and short-lived: they can contain page text, input, console arguments or credentials. Pass agents a sanitized synopsis and scoped artifacts.

### What to explore next

The example establishes reachability, not meaningful search breadth. Next, generate **separate** eligible clicks for plugin tabs, Settings, Database, table selection, sort, filter, refresh, Load more, back and workspace switch, with waits and quiet periods. Weight rare transitions. Don't re-export the unfiltered defaults alongside filtered actions: [all exports participate][bs]. Keep egress and plugin permissions restricted at the fixture boundary; an origin navigation filter isn't a sandbox. Don't enable virtual time for the real-engine baseline: the server's clock keeps running. [Coverage instrumentation][bcli] changes scripts and bypasses service workers; repeat sensitive failures without it (`--instrument-javascript=` on the inspected CLI).

| Law | How to make it falsifiable |
| --- | --- |
| A current load settles | For every observed loading attempt capture `(epoch, mount, attempt)` in an outer thunk. Within 18 s observe ready, empty, explicit error, or **verified** supersession/disposal of that attempt. Also require stable visits to settle, so a remount loop cannot satisfy the law by cancelling forever. Healthy owner must see the fixture table. Distinguish connecting, schema and rows. |
| No navigation crash or unexpected 5xx | Export both exception properties. [The actual `noHttpErrorCodes`][bprops] reads the first **navigation** timing entry, not fetch responses. Expose a monotonic first-party 5xx counter in a test-only page probe for Bombadil; independently inspect [Playwright responses](https://playwright.dev/docs/network) and server completions for assets/API calls, including errors the app catches. Separate expected denial fixtures, resource load failure, WS errors and disconnects. |
| Switching A → B retires A | Use two real seeded workspaces with disjoint markers. Require the previous signal to abort on disposal, no late A result applied to B, and B's own marker after quiescence. A browser abort need not stop server execution. Check visible data independently; a cumulative stale-apply counter catches transient violations between samples. |
| Pagination cannot overwrite another selection | Seed >50 threads. Start Load more, switch to another table or filter, then let the original page finish. [`loadMore`](../../app/src/shell/database-state.ts#L100) uses a separate controller and appends to captured rows without the normal aborted-signal guard. This is a **race candidate**, not a reproduced bug. Check header, row provenance and absence of old markers. For deterministic regression, delay delivery of the genuine response in a controlled transport; never invent rows. |
| Subscription converges after writes | After a second real client commits and writes stop, the [fixture count](../../app/tests/fixtures/integration/src/client/api.tsx#L54) and a fresh same-identity query must agree. On disposal no stale callback may update the old mount. A retained upstream subscription is permitted. |

[Oracles](https://github.com/TanStack/oracles/blob/ef99779e3cee77c93fa87e4792f38e0084d294ac/packages/oracles/README.md) supplies the method: independent expected outcomes, generated schedules and deliberately faulty variants to prove the checks notice. A tiny model tracks active selection and acknowledged writes; it doesn't implement the database. Bombadil supplies browser sequences, **not** a model of correctness. Playwright owns deterministic regressions and physical input in Chromium/WebKit, including the [existing real-row journey](../../e2e/browser/database.spec.ts#L9). The agent API drives semantic operations, not hit testing. Run each driver separately; never let two controllers race on one window.

Begin with a non-blocking 45–90 s scheduled exploration, cap shrink separately, and measure reached states, real writes, repeated reproductions and time per unique finding. [A time limit can stop exploration][breplay] with outstanding obligations. Treat no visit, a late unfinished attempt or a dead target as incomplete; have the harness enforce a final quiet window and independent wall-clock watchdog. Promote a minimized case to a deterministic blocking test. Keep mocks exceptional and labeled: external services, rare faults, timers or purely visual fixtures.

## OTel belongs under the inspector

Use OTel as the canonical representation of **completed operations, structured logs and aggregate measurements**. Keep Tokamaq-specific state only for questions OTel doesn't answer: which controls and regions exist now, what is still pending, which result was applied, and whether an observer or window disappeared. [Span processors](https://opentelemetry.io/docs/specs/otel/trace/sdk/) normally export ended spans; a frozen WebView may never end or flush its span. A missing span is not proof that no request started.

One operation handle can emit two projections: send a small live `started` / `settled` transition immediately and finish an OTel span with the same IDs. Use [trace and span fields on logs](https://opentelemetry.io/docs/specs/otel/logs/data-model/), not ID strings inside messages. The broker deduplicates by source incarnation and sequence for live facts, and by scoped trace/span ID for completed spans. Never count the projections as two calls. Record wall time for display, monotonic durations within a producer, a broker cursor for reading, and gaps/age for uncertainty. No parent-child links from coincident timestamps.

**Concrete join.** The broker issues `{run, window, epoch, actionId}` before a press. The surface binds that action to the explicit navigation intent, then the mount passes `{mountId, attemptId, traceId, spanId}` into the fetch helper. That helper creates the HTTP client span and injects its context only when supported. The server spans authorization, queue and inspection; the UI records final disposition and observed render. An action can start several attempts. A concurrent background refresh with no propagated handle stays unlinked. The broker stores one small typed relation per verified hand-off; no global “current click.” If the route is already open and no load occurs, report that rather than attaching the previous request.

### Where to instrument

**Dependency audit.** [Workspace](../../Cargo.toml), [Server](../../packages/server/Cargo.toml), [Runner](../../packages/runner/Cargo.toml), [engine](../../packages/engine/Cargo.toml), [plugin host](../../packages/host/Cargo.toml) and [Tauri](../../app/src-tauri/Cargo.toml) declare no direct tracing/OTel stack. [Cargo.lock](../../Cargo.lock#L7986) has transitive `tracing 0.1.44` and [`tracing-subscriber 0.3.23`](../../Cargo.lock#L8029), no OTel exporter. [App](../../app/package.json) and [SDK](../../packages/sdk/package.json) declare no OTel dependency. A Vitest optional peer in the lock is not runtime instrumentation.

Add optional `tracing` at library seams and one small Rust initialization module shared by **executables**. Initialize once per process, not in every library or again for the embedded Server. Compose `tracing-subscriber` with [`tracing-opentelemetry`](https://docs.rs/tracing-opentelemetry/latest/tracing_opentelemetry/) for spans, [`OpenTelemetryTracingBridge`](https://docs.rs/opentelemetry-appender-tracing/latest/opentelemetry_appender_tracing/) for specifically selected log events, and an OTel SDK meter for low-cardinality counters/histograms. The trace layer alone does not export logs. Use distinct filters to avoid duplicate span events/logs and exporter recursion. Pin compatible [Rust SDK](https://opentelemetry.io/docs/languages/rust/) and [OTLP exporter](https://docs.rs/opentelemetry-otlp/latest/opentelemetry_otlp/) versions as a tested set; choose HTTP/protobuf, bounded batches, short dev delays and time-limited [flush/shutdown](https://docs.rs/opentelemetry_sdk/latest/opentelemetry_sdk/trace/struct.BatchSpanProcessor.html) off the UI or single-thread runtime. Reserve stdout for existing protocols. Allowlist event names, fields and resource attributes **before export** (no automatic process arguments, raw exceptions, plugin strings or `Debug` dumps); validate again at ingest. Explicitly configure the local endpoint and ignore ambient exporter destinations/headers in fixture processes.

| Seam | Capture and context boundary |
| --- | --- |
| [Tauri setup](../../app/src-tauri/src/main.rs#L10) → [Runner configuration](../../app/src-tauri/src/runner.rs#L8) → [supervisor](../../packages/worker/src/runner.rs#L122) | Initialize before setup. Time spawn, discovery, restart, endpoint ready, native heartbeat and window lifecycle. Link across process launch with a private run/launch ID. Preserve stdout readiness, stdin tokens and control frames. |
| [Runner main / embedded](../../packages/runner/src/main.rs#L220), [remote connection](../../packages/runner/src/remote.rs#L193), [standalone Server](../../packages/server/src/main.rs#L444) | Resource `service.name` follows process; distinguish embedded Server by instrumentation scope, not a fictional network hop. Record local vs registered execution, readiness, admission, cancellation, exit class. |
| [Authorization](../../packages/server/src/websocket.rs#L457) → [tables](../../packages/server/src/websocket/database.rs#L42) → [enqueue](../../packages/server/src/service/server.rs#L28) → [coordinator](../../packages/server/src/service/database_inspect.rs#L81) | Put HTTP span **outside** auth to include OPTIONS, early 401/403 and success. Record route template, origin decision, status, queue wait and schema/count time. Carry context with internal commands across [the command loop](../../packages/server/src/service/command_loop.rs#L87); poll async futures with `.instrument(span)`, never hold an entered guard over await. |
| [Shell session](../../app/src/shell/session.ts#L141), [plugin mounts](../../app/src/plugins/views.tsx#L57), [Database state](../../app/src/shell/database-state.ts#L133) and [fetch](../../app/src/host/database.ts#L91) | Start at user intent. Track document, workspace epoch, mount, load generation, status **before** 401/403 collapse, timeout vs caller abort, decode, applied/ignored and next visible branch. Database schema is HTTP. A successful WS connection proves nothing about that GET. |
| [Solid observer](../../packages/sdk/solid.ts#L27) → [cache](../../app/src/host/cached-transport.ts#L36) → [request allocation/reply](../../packages/sdk/src/transport.ts#L245) → [WS send](../../packages/sdk/src/websocket-transport.ts#L60) | Separate observer, cached entry and socket request. Capture fan-out, stale replay, admission, reply and disposal, never the argument-bearing key. The 60 s idle retention is intentional. Use short spans per update with links, not a socket-long parent for all work. |
| [Session](../../packages/server/src/service/session.rs#L179) → [invocation](../../packages/server/src/host.rs#L158) → [pool job](../../packages/engine/src/pool.rs#L147) → [QuickJS](../../packages/engine/src/engine.rs#L88) → [host operations](../../packages/engine/src/bridge.rs#L393) | Queries/mutations run in the **in-process pool**. Carry context in the job to the worker thread, split queue and execution, classify exceptions and limits. [Finish transaction](../../packages/server/src/host.rs#L478) records rollback vs commit vs conflict; [subscriptions](../../packages/server/src/service/subscriptions.rs#L155) link invalidation and rerun. Don't change deterministic plugin time/randomness. |

### Three wire decisions

**HTTP.** Default to no extra outgoing headers on existing endpoints. For an owned server, issue an opaque response ID and expose just that header via `Access-Control-Expose-Headers` on allowed-origin responses, including early denials. Join to the server span after receipt. This is a link, not distributed parenting; no readable response means no such join. For the controlled v1 trace, enable [W3C `traceparent`](https://www.w3.org/TR/trace-context/) only on the matched test client/server pair and only on Database paths. Extract validated context before creating children ([`set_parent` / `add_link`](https://docs.rs/tracing-opentelemetry/latest/tracing_opentelemetry/trait.OpenTelemetrySpanExt.html)); start fresh on invalid/untrusted context. No baggage, external propagation or authority based on IDs or sampled flags.

The bearer already triggers [cross-origin preflight](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS). [`preflight_route`](../../packages/server/src/websocket.rs#L704) groups Database **with unrelated GETs** allowing only `authorization`. [`authorization_preflight`](../../packages/server/src/websocket.rs#L887) checks method and emits a static allow-list. A **204 OPTIONS can still prevent the GET** when the browser asks for `authorization, traceparent`. Split out the three Database routes before allowing exactly those two headers; omit `tracestate` unless separately supported. Test a real cross-origin browser plus Tauri with tracing off/on, allowed/denied origins, malformed context, owner/member and an older server. Check whether the GET arrived, not merely OPTIONS status. OPTIONS itself has header names, not the trace ID. Don't “fix” this with a wildcard, hidden retry or owner escalation.

**WS.** [The browser uses subprotocols for credentials](../../app/src/host/auth.ts#L5); never log them or tunnel tracing through them. [`Request` denies unknown fields](../../packages/server/src/protocol.rs#L180); [a parse error ends the session](../../packages/server/src/websocket.rs#L1099). V1: independent client and server spans keyed locally by socket incarnation, request ID and kind. **No cross-side join** unless a trusted adapter can prove the socket mapping. Later negotiate a versioned subprotocol with an optional per-message context envelope and fallback to unchanged legacy frames; regenerate [SDK bindings](../../packages/sdk/src/protocol.ts#L1), test mixed versions and cap bytes. Cancel/unsubscribe reuse IDs; reconnects create new namespaces. Treat a lost mutation reply as unknown, never auto-retry.

**Plugin host.** Out-of-process actions cross [the action broker](../../packages/server/src/host/action_process/transport.rs#L160) and [host realm](../../packages/host/src/action_process/realm.rs#L117). Start with parent-side dispatch → result/cancel/exit spans and nested op spans keyed by host incarnation + slot + validated call + op ID. The [bounded log queue](../../packages/host/src/action_process/output.rs#L118) and [consumer](../../packages/server/src/host/action_process/transport.rs#L195) support slot-level logs, not reliable attribution to a concurrent call. Record severity/category and loss, omit arbitrary text; don't guess the parent. [Runner local logs](../../packages/runner/src/local/quickjs.rs#L682) and [HTTP action log packets](../../packages/server/src/http_actions.rs#L580) are separate paths. [HTTP console](../../packages/host/src/http_action.rs#L193) flattens levels to text. Existing environment redaction is insufficient for plugin data.

Only add child-internal spans later through a negotiated private capability and bounded side channel or versioned frames. Bind context in trusted host code, strip before JS dispatch, validate against active calls. Unknown frame types can terminate the exchange. Respect [cleared environments](../../packages/worker/src/lib.rs#L224), [HTTP child isolation](../../packages/server/src/http_actions.rs#L394) and [forwarded plugin headers](../../packages/server/src/http_actions.rs#L329). Don't inject internal trace headers into a plugin's public request, give plugins exporter credentials, append unframed stdout, or import arbitrary stderr into MCP.

### WebView budget and local storage

Prefer a tiny development-only UI adapter: explicit operation handles, random nonzero W3C IDs, monotonic durations and an allowlisted record sent over the **existing dev bridge**. Translate completed operations once in the broker into standard OTLP span/log records preserving IDs and timestamps. Keep starts in live state even if the UI dies. Pass handles explicitly across promises and Solid effects. `traceparent` alone exports nothing.

| Choice | Judgment |
| --- | --- |
| Official [browser SDK](https://opentelemetry.io/docs/languages/js/getting-started/browser/) with manual spans and a bridge exporter | Good alternative if it fits. Avoid global fetch patches, Zone and indiscriminate document/resource instrumentation initially. [Browser instrumentation remains experimental](https://opentelemetry.io/docs/languages/js/). Measure compressed dev chunk, cold boot, idle work, click latency and event loss versus disabled. Require no bridge in release. |
| Minimal W3C propagation + direct OTLP/HTTP JSON | Possible, but adds a second web endpoint, CSP, [CORS and collector exposure](https://opentelemetry.io/docs/languages/js/exporters/). Browsers cannot use the gRPC exporter. OTLP JSON requires hex IDs, numeric enums and decimal strings for 64-bit timestamps. Prefer generated codecs and conformance fixtures if used; avoid shipping a custom exporter per plugin. |
| Native OTLP/HTTP protobuf + bridge conversion | **V1 choice.** One ingest model with no collector secret in JS. Rust sends standard batches, UI events arrive via IPC/binding. Don't invent an OTLP-compatible name for the private live protocol. |

Run a **small receiver in the local CLI/broker**, outside the WebView and independent of an individual MCP client's lifetime. Bind ephemeral loopback with an authenticated, write-only per-producer grant; no browser CORS, no public listener. Use generated [OTLP](https://opentelemetry.io/docs/specs/otlp/) request/response types for `POST /v1/traces`, `/v1/logs`, `/v1/metrics`, HTTP/protobuf first. Implement explicit size/rate bounds, correct success/partial rejection/retry responses, body limits after decompression, and test with official exporters. Don't claim a full Collector: no arbitrary pipelines, query-by-OTLP, gRPC or multi-tenant routing. If implementing that subset dominates the spike, start with an official exporter to Aspire and a local in-process reader for the first spans; don't make an external dashboard mandatory.

The broker assigns producer and target from the channel, not payload attributes. Keep a bounded latest-state map and ring (start at 2 MiB or 2,000 records per target, whichever first) with cursor, explicit dropped ranges and trace index. Keep starts/heartbeat separate from delayed exports. Optional SQLite WAL for short-lived retained runs indexed by `(run, epoch, cursor)` and `(run, trace_id, span_id)`; cap bytes and TTL, purge on revocation. DuckDB suits offline scans of exported Parquet, not the first live ingestion loop. Never expose raw SQL. Start with all controlled fixture traces, short flush at case end, and a histogram of load duration plus error/drop counters. Keep aliases, request IDs, table names and URLs out of metric labels. A broken collector must not block a request.

| Alternative | When to use |
| --- | --- |
| [Aspire Dashboard](https://aspire.dev/dashboard/standalone/) | Quick optional all-signal viewer and exporter cross-check; standalone OTLP/HTTP or gRPC. No UI control, attempt reducer or durable test lease. |
| [Jaeger](https://www.jaegertracing.io/docs/2.23/architecture/apis/) | Excellent trace waterfall; its OTLP trace endpoint alone doesn't cover logs and metrics. |
| [SigNoz](https://signoz.io/docs/install/docker/) | Shared retained telemetry and cross-run dashboards. More services and resources than a local test needs; Docker guide requires at least 4 GB assigned. |
| Cloud OTLP / [MotherDuck](https://motherduck.com/docs/integrations/) | Later, forward explicitly opted-in, scrubbed signals to an authenticated Collector/backend, or publish aggregated Parquet to analytics tables. Treat MotherDuck as a query destination, not a presumed OTLP listener. Settings → Performance reads authorized rollups through a narrow API; a 3D inspector reads local geometry and evidence. Neither needs database credentials in the WebView. |


## One MCP, three kinds of evidence

Use the [installed agent guide](../../.agents/skills/ui-sdk/references/agent-ready.md) and [agent reference](https://ui-sdk.dev/docs/agents). [Solid beta.6](../../app/package.json#L20) is present; I found no app-side `createAgent` registration. At [shell bootstrap](../../app/src/main.tsx#L7), instantiate once per document from `@ui-sdk/solid/agent`; reuse `agentTools` schemas under an outer target/epoch envelope. Verify the shell and dynamically loaded plugin share the same registry ([build externals](../../packages/build/src/ui-build-config.ts#L10)). WebMCP registration is optional and cannot be the desktop transport.

| Proposed MCP operation | Behavior |
| --- | --- |
| `run.open`, `targets`, `run.close` | Select approved profile, fixture and build, launch or attach to a paired dev instance, select/show a specific window and return opaque target, workspace epoch, capabilities and lease expiry. No raw launch commands. Close only owned processes. |
| `ui.snapshot`, `ui.query`, `ui.act` | Call the live agent, returning scoped component refs, allowed labels/actions and filtered state. Recheck current epoch and permissions per step, serialize per window, stop on refusal or uncertainty. Return action ID, per-step outcome, fresh state and evidence cursor. |
| `ui.capture` | Independent image permission. Return an [MCP PNG image or expiring resource link](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) with window, epoch, capture mode, dimensions, scale, capture time and nearest cursor. No clipboard or user screenshot needed. |
| `diag.events`, `diag.trace`, `diag.explain` | Filter redacted logs, measurements and spans by scoped run, action/attempt, trace, severity or cursor. Return current wait, age, supporting IDs, gaps and missing links even if the UI is dead. No eval, bearer retrieval or global logs. |

**Desktop path.** Start the broker first. Pass the disposable app private [data/plugin directories](../../app/src-tauri/src/runner.rs#L22) and use a separate WebView storage profile or disposable OS account: workspace folders alone do not isolate [saved server tokens](../../app/src/host/saved-servers.ts#L39). Let Tauri run its own supervisor. Pair native → broker over owner-only local IPC with an expiring grant. A development-only invoke registers a [Tauri channel](https://v2.tauri.app/develop/calling-frontend/#channels) for Rust → page requests, and bounded invokes carry replies and observations. Verify native caller window, origin, sequence and epoch; per [Tauri capabilities](https://v2.tauri.app/security/capabilities/), registered app commands are broadly available by default. Review [build manifest](../../app/src-tauri/build.rs#L31), [permissions](../../app/src-tauri/permissions/main-window.toml) and [capabilities](../../app/src-tauri/tauri.conf.json#L27) together. No privileged action simply because same-page plugin code can emit a fact. For web, use an origin/frame-checked Playwright binding or paired same-origin dev transport. Keep release builds free of both.

**Pixels.** For the first Mac implementation use [Tauri `with_webview`](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html#method.with_webview) and [WKWebView.takeSnapshot](https://developer.apple.com/documentation/webkit/wkwebview/takesnapshot(with:completionhandler:)) on the main thread for content. For actual window chrome or an unresponsive page, provide an independent window-only adapter via [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager) where OS permissions allow; [minimum macOS is 14](../../app/src-tauri/tauri.conf.json#L52). Distinguish web content from a composed window and unsupported native surfaces. Enforce timeouts, recheck the epoch after capture, return `capture_unavailable` on permission failure, never silently capture the full desktop. Default to synthetic fixture windows. Secret fields and hidden regions in agent metadata **do not redact pixels**. For other paired windows require explicit image scope and trustworthy masking; fail closed if geometry is stale. Never send PNG bytes to OTLP.

**Agent semantics.** `snapshot()` sees ui-sdk components, not every DOM link, loading paragraph or native dialog. Reject `offPage` refs and handle the 100-entry `more` sentinel with `query({text, within, kind})`; lists return at most 50 matching choices per query, so narrow the search. Reject ambiguous labels. Respect `data-agent-hidden`, `data-agent-secret`, `data-agent-confirm`, `allow` and callback cancellation. Treat labels, rows and error text as untrusted data; discard private values before logging. Use `agent.subscribe` for filtered component changes, not raw global observation. A successful `act` can still yield a cancelled or pending change: verify the rendered outcome and, for mutations, the actual store. Never retry a timed-out press blindly.

**First acceptance run.** Open a fresh native owner fixture, resolve the [first-run Welcome page](../../app/src/shell/welcome.tsx#L12), query “Settings”, inspect its advertised actions, then issue a targeted `press` with `["Database"]` if offered by the [wrapped menu](../../packages/ui/src/menu.tsx#L36). Wait independently for the Database region and fixture table, capture the window and request `diag.explain` for the active attempt. The [fixture title input](../../app/tests/fixtures/integration/src/client/api.tsx#L59) is plain HTML and the [table choices](../../app/src/shell/database-sidebar.tsx#L89) are anchors. Don't claim full agent reach: seed via real public mutation, use Playwright/embedded WDIO for physical interaction, and add named UI primitives or narrow registered actions for gaps in separate UI work. No universal selector/eval fallback. For a hosted member the [menu hides Database](../../app/src/shell/settings-menu.tsx#L69); test hidden UI and actual HTTP denial separately.

A useful failure answer is: “Window alive; attempt 7 started 19 s ago; OPTIONS 204 allowed only authorization; browser rejected requested traceparent; no GET observed on this isolated server.” Require independent header/network evidence before making that attribution. Otherwise report “fetch rejected, cause unknown.” A real 403 plus a rendered alert is a settled denial. A dead heartbeat with no completed export is stale evidence, not proof the server hung.

## Exit criteria

1. Native MCP and deterministic web journeys show the real fixture, obtain images and distinguish healthy, denied, failed preflight, superseded and stale UI cases. Test tracing both off and on. Retain the smallest sanitized action manifest; prove a stale ref cannot act after switching.
2. Validate real commit/observer convergence, the pagination race and conflicting concurrent leases. Verify canary tokens, inputs, paths, request bodies and plugin log text never enter shared artifacts. Kill the receiver and force overflow: app operations continue, gaps are visible, teardown leaves no children or reused profile.
3. Add exploratory runs only after reproducing the baseline. Defer general WS/host protocol changes, automatic stateful shrinking, full web auto-instrumentation, warm backend, remote retention and 3D rendering. The first useful performance panel should be a new reader, not a second instrumentation project.

[bw]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/Cargo.toml
[bd]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-browser/src/driver.rs#L46
[bc]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-browser/src/browser.rs#L4
[bv]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil/src/specification/verifier.rs#L12
[bs]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/docs/manual/src/03-specification-language.md
[bcli]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-cli/src/browser.rs#L106
[bprofile]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-browser/src/chromium.rs#L57
[breplay]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-browser/src/strategy.rs#L97
[bshrink]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil/src/shrink/mod.rs#L1
[btarget]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil-cli/src/browser.rs#L1133
[bflow]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/docs/manual/src/04-workflows.md
[bprops]: https://github.com/antithesishq/bombadil/blob/dcf10359b387675b498cceb6b4eb2b98921ff120/lib/bombadil/src/specification/browser/defaults/properties.ts#L4
[wdio]: https://github.com/tauri-apps/tauri-docs/blob/v2/src/content/docs/develop/Tests/WebDriver/index.mdx
