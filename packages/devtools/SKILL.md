---
name: tokamaq-devtools
description: Inspect and operate a running Tokamaq desktop WebView from the CLI or MCP.
---

Start Tokamaq and check Settings → DevTools bridge (on by default).
Use `tokamaq-devtools` or run `bun packages/devtools/src/cli.ts` from the repo.
Set `TOKAMAQ_DEVTOOLS_FILE` to select a specific devtools.json.
Keep the discovery file private: it contains the local bearer token.

Start with these reads:

```sh
tokamaq-devtools health
tokamaq-devtools explain
tokamaq-devtools snapshot
```

Check webviewConnected, heartbeatAgeMs, server and pathname before acting.
If explain says stale, inspect Rust events before trying more UI actions.
For a stuck database view, correlate op.start and its terminal event by opId:

```sh
tokamaq-devtools explain --region shell.database
tokamaq-devtools events --source ui --after 0 --limit 50
tokamaq-devtools events --source rust --after 0 --limit 50
tokamaq-devtools export --out events.jsonl  # omit --out for NDJSON on stdout
```

Advance each source separately using its last returned seq. Check dropped counts.
A 401 and a 403 share a UI message; use the raw status to distinguish them.

```sh
tokamaq-devtools navigate /settings/database --server local
tokamaq-devtools query --text Settings
tokamaq-devtools act '[{"ref":"Settings","action":"setOpen","args":[true]}]'
tokamaq-devtools capture --out window.png
```

Use only advertised actions. Refresh refs after navigation; verify changes with snapshot.
Use query --kind or --within to narrow results. PNG capture requires macOS.
Run `tokamaq-devtools mcp` over stdio for the same tools prefixed with `tokamaq_` (export returns up to 64 KiB).

## Analytics: stack traces and timings

Off unless an OpenTelemetry endpoint is set. In a Tokamaq checkout:

```sh
brew install --cask ctrlspice/tap/otel-desktop-viewer  # once; a single program, no Docker
bun run app:analytics                                  # the app plus a local DuckDB store
```

Query it while it runs, or open http://localhost:8000. `otel-desktop-viewer skills` prints its full guide.

```sh
# Latest failures with their stacks
otel-desktop-viewer query "select make_timestamp_ns(observed_timestamp::bigint) as time, attributes from logs where severity_text = 'ERROR' order by observed_timestamp desc" --json
# Slowest plugin functions
otel-desktop-viewer query "select name, count(*) calls, max(end_time - start_time) / 1e6 max_ms from spans where scope.name like 'tokamaq%' and (name like 'query %' or name like 'mutation %' or name like 'action %') group by name order by max_ms desc"
```

- Failures carry `exception.type`, `exception.message` and `exception.stacktrace`, plus `plugin.id` and `plugin.function`. `source` says where they were caught: `plugin.query`, `plugin.mutation`, `plugin.action`, `plugin.view`, `window.error`, `rust.panic`.
- Plugin calls are spans with `plugin.outcome`: `ok`, `error`, `rejected` or `conflict`. No outcome means the call was cancelled, or a nested query refused its caller. A function called inside another call's transaction has its own child span, and a failure names the innermost function: a tool that breaks behind MCP is reported as that tool, not as `mcp/invoke:write`. A `channel` span lasts as long as its conversation.
- Arguments and results are never recorded. Credentials in error text are removed.
- Tokamaq only speaks OTLP over HTTP. Set `TOKAMAQ_OTLP_ENDPOINT` (and `OTEL_EXPORTER_OTLP_HEADERS`) to send the same data to any other collector.

Without an endpoint, failures and plugin calls over 100 ms are still in `tokamaq-devtools events --source rust`.
