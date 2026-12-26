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
