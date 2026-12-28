# Architecture audit: Tokamaq and its plugins

You are one of two auditors working independently from this same brief. Do not look for or read the other's report.

ROOT = the folder holding both checkouts

- ROOT/tokamaq: the app, SDK (packages/sdk), plugin compiler (packages/build), UI kit and lint plugin (packages/ui, packages/ui/lint), runtime, server, host, engine.
- ROOT/tokamaq-plugins: 14 plugins under plugins/.

READ-ONLY: do not edit, format, install, build into, commit or switch branches in either repo. Do not touch the running app or other checkouts. The only file you write is your report. Do the audit yourself; do not delegate to other agents.

## What the owner wants

In their words: improve the abstraction; build linters and compilers to ensure high quality; find patterns, what to remove and what to abstract; maybe a `tokamaq-essentials` repo hosting library-like plugins that provide core features such as markdown rendering; a better way to represent plugins because there are many different types (add-ons to an existing plugin, plugins that override and intercept others, and so on). "We are at a point where we can look back and redesign how we want things to move forward." They also want something like Lean / formal verification for UI/UX and for checking that features work.

## Read first

- ROOT/tokamaq: GLOSSARY.md (use its terms), AGENTS.md, packages/sdk/{README,PLACEMENT,ROUTING}.md, packages/server/PLUGINS.md, packages/runtime/PLUGINS.md, packages/build/README.md, design/README.md, .oxlintrc.json, .ci/check.sh
- ROOT/tokamaq/docs/research: earlier audits, notably tokamaq-product-quality.md, devtools-and-testing-architecture.md, plugin-client-server-audit.md, plugin-systems-in-other-tools.md, plugin-runtime-proposal.md, production-plugin-platform.md. Their findings may be stale. Say what was already recommended and whether it was done, rather than rediscovering it.
- ROOT/tokamaq-plugins: README.md, AGENTS.md, every plugins/*/plugin.ts, scripts/, tests/

## Questions

1. MAP. For every plugin, list each real relationship to another plugin and the mechanism (depends/optional, contract provide/consume, hooks/triggers, extending a component or part, schema extension, direct calls to another's functions, importing another plugin's source, window state, CSS/DOM reach-in). Which relationships are undeclared or invisible in plugin.ts?
2. KINDS. What kinds of plugin or relationship actually exist? Judge whether kind belongs on the plugin, on each contribution/edge, or nowhere. Propose a representation with a concrete TypeScript sketch, applied to at least chat, ai, claude, mcp, code, code-sync, ai-profiles, sandbox, essentials, settings. Cover override and intercept: ordering, conflicts when two do it, visibility to the user, failure when the target changes or is absent.
3. REMOVE. Dead code, superseded APIs (e.g. v1 vs v2 authoring), unused exports, unneeded indirection. Show the evidence of non-use across BOTH repos.
4. ABSTRACT. Duplication and repeated patterns worth one deep module. Give every occurrence with file:line and approximate lines saved. Also name tempting abstractions that should NOT be made.
5. LIBRARY PLUGINS. What shared capability (markdown, code highlighting, diff, path helpers, ...) exists, where does it live, who copies or consumes it? For each: package compiled in, plugin with a contract, or part of @tokamaq/ui? Evaluate a separate essentials repo honestly against folders in the existing repo, including costs (versioning, load order, cross-repo changes). Note a plugin named `essentials` already exists.
6. ENFORCE. Which rules are only prose or convention today? For each valuable one, say whether it belongs in the type system, the plugin compiler, a lint rule, a runtime check or a test, and cite a real current violation if one exists. Give the false-positive risk.
7. VERIFY. Which state machines and invariants are worth model checking or property testing (turns, queue, steer, liveness, reload, publication, worktrees, sync...)? Name the states, the transitions with file:line, the invariant, and any suspected violation. Which UI properties could be checked mechanically across all screens?

## Standards of evidence

- Every claim about code carries file:line that you opened. Separate VERIFIED from SUSPECTED.
- Counts come from commands you ran; include the command.
- Look for reasons your proposal is wrong. For each top recommendation give its cost, what it breaks, and the strongest argument against it.
- Prefer few strong findings over many small ones. No style nits.

## Report

Markdown, at the path given in your task. Begin with the ten findings that matter most, ranked, then the seven sections, then a sequenced plan (small first steps that each stand alone), then what you did not check.
