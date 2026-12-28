# Tokamaq architecture audit (Opus)

Read-only audit of `tokamaq` at `1ce70250` and `tokamaq-plugins` at `08b918f`.
Paths starting `P/` are in `tokamaq-plugins/plugins/`. Paths starting `T/` are in `tokamaq/`.
**VERIFIED** means I opened the code and the claim follows from it. **SUSPECTED** means I inferred it and did not prove it.
Nothing was built, type-checked, linted or run, because neither worktree has `node_modules` or built plugins.

## Top ten, ranked

Ranked by harm avoided for the effort. Every item says what it costs, what it breaks and the best reason not to do it. Costs, here and below, are rough guesses in working days for one person, not measurements.

**1. Agents can call functions that were meant to be blocked. Make exposure part of the function, closed by default.** VERIFIED
mcp blocks agent access with a list of names it keeps about other plugins. When chat replaced `setFolder` with `attach` and `startLocal`, the list was not updated. Five such functions are now open, including one that creates threads as the person (6.2).

- _Cost_: five lines today. About two days for the real fix: one field on the function, the builder, then delete the list.
- _Breaks_: agents lose every write tool whose owner has not opted in.
- _Against_: agents on Full access can already do all this through a shell. True, but restricted turns are the reason the list exists.

**2. Deleting a thread leaves agent output on disk.** VERIFIED in ai's code
The `output`, `progress` and `drafts` rows are never removed with their thread. After an interrupted turn, `drafts` holds the whole reply (7.1, V5).

- _Cost_: half a day, plus a cleanup of old rows.
- _Breaks_: nothing I found.
- _Against_: the engine might clean these up in a place I missed. One test settles it.

**3. Lint the plugins.** VERIFIED
Nearly all the interface lives in a repository where no linter runs. The rules are already written and published. A text search finds 23 raw buttons, 4 negative margins and 49 arbitrary values, 38 of them in mcp (6.1).

- _Cost_: half a day to switch on with a ceiling. Two or three to clear.
- _Breaks_: nothing while they are warnings.
- _Against_: there is no CI there, so it depends on people running it. Put it inside `bun run check`.

**4. Put "kind" on each relationship, derived by the compiler, and show it to the user.** Design
ai is an owner, provider, extender and replacer at once, so one label per plugin would hide most of what it does. The code already states each edge. Collect them in the manifest and print them on the Plugins page (section 2).

- _Cost_: about a week without new syntax.
- _Breaks_: nothing until `replace` and `intercept` arrive.
- _Against_: for 14 plugins by one owner this may be more than needed. But answering "what touches what" took nine separate searches here.

**5. Queued messages can end with a false reason, or in the wrong order.** VERIFIED in code, not run
Some start failures are neither retried nor settled, so 45 seconds later the message says "Tokamaq was closed" in an open app. Two "stop and send" messages run in reverse (7.1, V1 to V3).

- _Cost_: a day with tests.
- _Breaks_: anyone relying on the last "stop and send" going first.
- _Against_: the first case needs an outdated Runner, so it is rare.

**6. Share the agent start code and path code as packages inside the plugins repository.** VERIFIED
`agent-start.ts` exists three times, 499 identical lines each, tested in one place. `paths-core.ts` exists twice. The builder already accepts a linked package (4.1, 5.2).

- _Cost_: about a day. Saves around 1,150 lines.
- _Breaks_: setup and possibly the release script need a new link.
- _Against_: copies let claude and codex diverge. They have not.

**7. Do not create a `tokamaq-essentials` repository yet.** Judgement
It would turn one commit into two ordered pull requests, and there is no working way to state versions between plugins. Libraries should be packages. Only replaceable things, such as highlighting, should be contracts. `essentials` is also already the name of the file preview plugin (5.3).

- _Cost_: none. Renaming the plugin to `preview` is small if done soon.
- _Breaks_: a rename may need existing installs to migrate.
- _Against_: a separate repository would force clean interfaces and help outside authors.

**8. Make broken links between plugins fail early and visibly.** VERIFIED
A server hook whose target is gone is skipped with a log line. Eleven call sites retype another plugin's functions by hand, five without need. A copied contract has drifted by 68 lines despite a rule that it be exact. Imports of undeclared plugins are not checked at build (1.3, 2.4, 6.1).

- _Cost_: two or three days, in independent parts.
- _Breaks_: builds that pass today may stop.
- _Against_: I found no undeclared import today, so that part only prevents future mistakes.

**9. Verify with table checks and random sequences. Skip Lean.** Judgement
None of the nine problems in section 7 needed a proof. A function that checks the tables after each existing test would have caught two at once. Code sync already has seeded random tests with crashes, and I found nothing wrong there (7.3).

- _Cost_: a day for the checks. About a week for random turn sequences, mostly a fake clock.
- _Breaks_: nothing.
- _Against_: random tests of three cooperating processes can be slow and flaky. Do the table checks first.

**10. Give chat's hidden interfaces a real form.** VERIFIED
39 of 45 window additions target chat. Five `attach` calls exist only to start background work and stop when an element is hidden. Highlighting rewrites chat's page after it is drawn. Add a `background` contribution and a highlighter seam, and move Markdown to `@tokamaq/ui` (1.5, 2.5, 5.2).

- _Cost_: `background` is two days. The Markdown and highlighter move is about a week.
- _Breaks_: styles that target chat's Markdown by selector.
- _Against_: it works today, and chat is stable. Do `background` first and the rest when highlighting next causes trouble.

## 1. MAP: what the plugins really do to each other

### 1.1 Declared dependencies (every `plugin.ts`, VERIFIED)

| Plugin                      | depends                    | optional                              |
| --------------------------- | -------------------------- | ------------------------------------- |
| chat, agent-proxy, settings | none                       | none                                  |
| ai                          | chat                       | mcp, code (`P/ai/plugin.ts:7-8`)      |
| claude, codex, antigravity  | ai                         | none                                  |
| code                        | chat                       | ai, settings (`P/code/plugin.ts:8-9`) |
| mcp                         | ai                         | chat, code (`P/mcp/plugin.ts:8-9`)    |
| code-sync                   | chat, ai, code             | none                                  |
| ai-profiles                 | ai, agent-proxy, chat      | none                                  |
| sandbox                     | chat, ai, ai-profiles, mcp | code (`P/sandbox/plugin.ts:8-9`)      |
| brainstorm, essentials      | chat                       | none                                  |

`depends` says who must be installed. It does not say what is done to them. That information is spread over nine mechanisms.

### 1.2 The nine mechanisms

| #   | Mechanism                                                                                                                                                              | Real uses                                                                                                                                                                                                                | Visible in `plugin.ts`?                | Checked by                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------- |
| 1   | Contract + `provide`                                                                                                                                                   | 8 contracts besides `mcp-source`: `ai.agent` (3 providers), `ai.turnHooks` (3), `code.folderHooks` (1), `chat.memberFolders`, `localCheckout`, `threadDeletedServer`, `threadDeletedLocal`, `settings.section`           | no                                     | build and types                                         |
| 2   | Typed import of another plugin's server, client or tables                                                                                                              | ai, code, code-sync, mcp, ai-profiles, sandbox, brainstorm, essentials                                                                                                                                                   | only as "depends"                      | types                                                   |
| 3   | Hand-typed `createApi<{…}>("owner")`                                                                                                                                   | 11 sites, see 1.3                                                                                                                                                                                                        | only as "depends" or "optional"        | **nothing**; the shape is retyped by hand               |
| 4   | Hook on a function or point                                                                                                                                            | ai-profiles only: `chat.startThread` (`P/ai-profiles/src/server/thread-profiles.ts:125`), `proxy.setEnabled` (`turn-profile.ts:20`), `ai.listAgents` (`:27`), `turn.points.launch` (`:42`), `turn.points.ended` (`:103`) | no                                     | owner's build warns; missing at load is a log line only |
| 5   | Trigger on another plugin's table                                                                                                                                      | mcp on `ai.turns` (`P/mcp/src/server/sessions.ts:140`)                                                                                                                                                                   | no                                     | types                                                   |
| 6   | Window addition (`before`, `after`, `append`, `prepend`, `layer`, `hide`, `attach`)                                                                                    | 45 calls: 39 aimed at chat, 5 at ai, 1 at code                                                                                                                                                                           | no (in the built manifest, as targets) | builder, plus a "Plugin alerts" notice at run time      |
| 7   | Window registries exported by chat (`onSent`, `onDraftSubmit`, `onFolderStart`, `holdSend`, `onShowThread`, `registerThreadSurface`; `P/chat/src/client/api.ts:21-37`) | 10 registrations in ai, code and brainstorm                                                                                                                                                                              | no, **not in the manifest either**     | types                                                   |
| 8   | Direct DOM or CSS reach into another plugin                                                                                                                            | 6, see 1.4                                                                                                                                                                                                               | no                                     | nothing                                                 |
| 9   | Call by string name through `functions:call`                                                                                                                           | mcp to sandbox, see 1.3                                                                                                                                                                                                  | only as a permission                   | nothing                                                 |

Count for row 6: `grep -rnoE "\b(before|after|prepend|append|hide|layer|attrs|attach)\(\s*(chat|ai|code)\.find" P/*/src`, over `.tsx` files (43 matches), plus the two multi-line layers at `P/ai/src/client/api.tsx:61` and `:74`.

### 1.3 Edges you cannot see

1. **A hidden cycle: mcp calls sandbox. VERIFIED.** `P/mcp/src/server/cloud.ts:19` runs `ctx.functions.call("sandbox/worker:authorizeMcp", …)`. sandbox requires mcp (`P/sandbox/plugin.ts:9`); mcp names sandbox nowhere in its `plugin.ts`. The call passes because `functions:call` permits any public function. Renaming `authorizeMcp` breaks cloud sessions with no build error.

2. **mcp knows the inside of every other plugin. VERIFIED.** `P/mcp/src/server/excluded-functions.ts:4-71` lists 9 plugins, 7 modules, 26 functions, 6 sync queries and 6 cross-thread queries by string. Everything not listed is offered to agents by default (`P/mcp/src/server/catalog.ts:68`, `:96`). Section 6 shows this has already leaked.

3. **Eleven hand-copied function types. VERIFIED.** The compiler never compares them with the owner:

| Site                                       | Owner    | Owner is a hard dependency?                                                |
| ------------------------------------------ | -------- | -------------------------------------------------------------------------- |
| `P/code/src/client/pages/code.tsx:34`      | chat     | **yes**                                                                    |
| `P/code-sync/src/client/lib/ai.ts:11`      | ai       | **yes**                                                                    |
| `P/mcp/src/server/lifecycle.ts:11`         | ai       | **yes**, and already exported as `isTaskThread` (`P/ai/src/server/api.ts`) |
| `P/mcp/src/server/sessions.ts:30`          | ai       | **yes**, and already exported as `consumeMcpTicket`                        |
| `P/ai-profiles/src/client/lib/api.ts:15`   | ai       | **yes**                                                                    |
| `P/code/src/server/settings.ts:9`          | settings | no                                                                         |
| `P/code/src/client/lib/agent-status.ts:24` | ai       | no                                                                         |
| `P/code/src/client/lib/changes.ts:25`      | ai       | no                                                                         |
| `P/ai/src/server/task-code.ts:3`           | code     | no                                                                         |
| `P/ai/src/server/task-data.ts:34`          | mcp      | no                                                                         |
| `P/ai/src/server/run.ts:50`                | mcp      | no                                                                         |

Five have no reason to exist. The other six exist because the SDK has no typed way to say "call this plugin if it is installed". The comments in `P/code/src/server/settings.ts` and `P/code/src/client/lib/agent-status.ts` say so.

4. **brainstorm hides a call from its own types.** `P/brainstorm/src/client/api.tsx:268` uses `Reflect.get(chat, "stageImage")`, although chat exports it (`P/chat/src/client/api.ts:49`).

5. **ai-profiles hard-codes agent plugin ids.** `agentOf = { anthropic: "claude", openai: "codex" }` (`P/ai-profiles/src/client/lib/api.ts`). It depends on neither plugin.

6. **sandbox declares `optional: ["code"]` and never uses it. VERIFIED** by grep over `P/sandbox/src`: no import, call or string names the code plugin.

### 1.4 DOM and CSS reach-ins (VERIFIED)

- `P/code/src/client/ui/syntax-snippets.tsx:8-11`, `:125` rewrites text nodes inside chat's rendered Markdown and reads `[data-slot="code-block"] span`, an internal of `@tokamaq/ui`.
- `P/code/src/client/api.tsx:191-199` adds a click listener to the whole **document** to catch file paths in chat. `P/essentials/src/client/api.tsx:67` listens for `a[href]` in the same transcript. Two plugins each implement "open the file mentioned in chat".
- Both then draw into `Region.Panel`. Every filled region mounts its own portal into one outlet (`T/packages/sdk/regions.tsx:55-65`), with no rule for which wins. SUSPECTED: opening both shows two stacked panels.
- `P/ai/src/client/ui/permission-card.tsx:76` and `P/sandbox/src/client/thread-sandbox.tsx:64` climb out of their own element with `closest(…).parentElement`.
- `P/essentials/src/client/styles.css` and `P/code/src/client/styles.css` restyle chat's Markdown by selector.

### 1.5 What the map says

- **Chat is a platform, not a peer.** 39 of 45 window additions target it. Its element names are a public interface with no version and no list of who relies on each.
- **`body` in a chat message is the most contested element**: five additions, all from ai.
- **`attach` is being used as "run this in the background".** `P/code/src/client/api.tsx:127`, `:156`, `:209`, `P/code-sync/src/client/api.tsx:51` and `P/brainstorm/src/client/api.tsx:24` attach to a chat element only to start a listener, poller or registration. The work runs only while that element is mounted. The comment at `P/code/src/client/api.tsx:127` says code has no window entry of its own.

## 2. KINDS: where "kind" belongs

### 2.1 Answer

**Put the kind on each edge. Never on the plugin.** A plugin-level kind (`addon`, `library`, `provider`, `override`) fails on the current set, because the important plugins have several at once (VERIFIED from section 1):

| Plugin                     | Owner of contracts or slots | Provider                   | Extends a window | Intercepts or replaces                                                                                                                           | Uses privileged access            |
| -------------------------- | --------------------------- | -------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| chat                       | yes                         | no                         | no               | no                                                                                                                                               | no                                |
| ai                         | yes                         | of chat's delete contracts | yes              | yes: replaces the message header, steered replies, the Send button and delegated thread rows (`P/ai/src/client/api.tsx:47`, `:88`, `:70`, `:93`) | no                                |
| code                       | yes                         | of ai, chat, settings      | yes              | wraps chat's text in three syntax layers (`:174-182`)                                                                                            | no                                |
| mcp                        | yes                         | of ai                      | yes              | no                                                                                                                                               | yes: list and call every function |
| code-sync                  | no                          | of ai, chat, code          | yes              | yes: hides a code notice (`P/code-sync/src/client/api.tsx:66`)                                                                                   | no                                |
| ai-profiles                | no                          | of chat                    | yes              | yes: hooks send, launch, agent list                                                                                                              | no                                |
| sandbox                    | no                          | no                         | yes              | no                                                                                                                                               | yes: mints caller grants          |
| claude, codex, antigravity | no                          | of ai                      | no               | no                                                                                                                                               | no                                |
| essentials                 | no                          | no                         | yes              | click capture                                                                                                                                    | no                                |
| settings                   | yes                         | no                         | no               | no                                                                                                                                               | no                                |

Any single label for `ai` would hide most of what it does.

### 2.2 What to change

The author already states each edge in code (`provide`, `hook`, `layer`, `hide`, `attach`). Asking for it again in `plugin.ts` would create a second copy that drifts. So:

1. **The compiler derives an `edges` list into the manifest.** Most of the data exists already: `contributes`, `hookTargets` and contract providers are written at `T/packages/build/src/vite.ts:249-287`. Missing today: triggers, table references, typed calls, optional calls, chat's window registries and string calls.
2. **The author adds words only where the edge takes something away from someone else.** That means a layer that never draws `Original`, a `hide`, and a hook that can refuse or rewrite.
3. **The Plugins page prints the list**: "Changes Chat: replaces the message header. Hides: Code's skipped-files notice."

### 2.3 Sketch

```ts
// @tokamaq/sdk. Derived by the compiler, never written by hand.
export type Edge =
  | { kind: "provides"; contract: `${string}.${string}` } // ai.agent
  | { kind: "calls"; target: FnName; optional: boolean }
  | { kind: "reads"; table: `${string}.${string}`; via: "ref" | "trigger" }
  | { kind: "extends"; element: Target; how: "before" | "after" | "prepend" | "append" | "attrs" }
  | { kind: "wraps"; element: Target } // layer that draws Original
  | { kind: "replaces"; element: Target; reason: string; when?: true } // layer without Original, or hide
  | { kind: "observes"; target: FnName } // cannot change anything
  | { kind: "intercepts"; target: FnName; stage: "before" | "after"; reason: string }
  | { kind: "runs"; where: "window" | "maintenance" } // new, see 2.5
  | { kind: "privileged"; permission: string };

// Author side: only the last two change.
export const ReplyAuthor = replace(chat.find("header"), Author, {
  reason: "Replies show the agent and model",
  when: isAgentReply,
});
export const BlockUnsafeStart = intercept(chat.startThread, {
  reason: "Checks the chosen profile before a thread starts",
  before: async (ctx, args) => args,
});

// Optional calls keep their types and declare the edge in one place.
import { api as ai } from "plugin:ai/server" with { optional: "true" };
const turns = await ctx.useOptional(ai)?.listTurns({ threadId });
```

What the compiler would derive for the ten plugins named in the brief:

```ts
chat:         []                                              // owner only
settings:     []                                              // owner only
ai:           [provides chat.threadDeletedServer, chat.threadDeletedLocal,
               extends chat.{box,top,header,footer,body,status,agent-mark,detail},
               wraps chat.{heading,body}, replaces chat.{header,body,SendButton,thread-row} (each with a `when`),
               calls? code/worktrees:*, calls? mcp/lifecycle:*]
claude:       [provides ai.agent]
mcp:          [provides ai.turnHooks (no-op, delete), reads ai.turns via trigger,
               calls ai/mcpTicket:consume, extends chat.ScrollArea,
               calls? sandbox/worker:authorizeMcp,            // invisible today
               privileged functions:list, functions:call, caller-grants:manage]
code:         [provides ai.turnHooks, chat.localCheckout, chat.threadDeletedLocal, settings.section,
               extends chat.{footer,folderOptions,title,ThreadMenu},
               wraps chat.{markdown,inline-comment-quote,quote-comment-snippet}, runs window x3]
code-sync:    [provides ai.turnHooks, chat.memberFolders, code.folderHooks, chat.threadDeleted*,
               replaces code.SnapshotNotice, wraps ai.OpenThreadRow/span,
               extends chat.{FolderChip,footer,top}, extends ai.statusExtras, runs window]
ai-profiles:  [provides chat.threadDeletedServer, reads chat.threads via ref,
               intercepts ai/agents:list (after), ai/run:turn#launch (before),
               observes chat/threads:start, proxy.setEnabled, ai/run:turn#ended,
               extends ai.{extraColumns,chipExtras,detailExtras}, chat.detail]
sandbox:      [calls mcp/cloud:openCloud, ai-profiles/execution:*, extends chat.ScrollArea,
               privileged caller-grants:manage]
essentials:   [extends chat.OpenThread/log]
```

**The hook stage does not tell you the kind.** `narrowAgents` is an `after` hook and removes agents from the result (`P/ai-profiles/src/server/turn-profile.ts:27-39`), so it intercepts. `endProfile` is a `before` hook and returns its input untouched (`:103-118`), so it only observes. Today both look the same to a reader and to the compiler. A separate `observe(...)` whose handler returns nothing would make the difference checkable.

### 2.4 Override and intercept rules

| Question                             | Today                                                                                                                                                                                                                                               | Proposed                                                                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Window order**                     | Install order first, then `order`, plugin id, export name (`T/packages/sdk/component-attributes.ts:38`). Documented in the SDK README. Install order is stored per machine, so two people with the same plugins can see different nesting. VERIFIED | Dependency order first, then `order`, then id. A plugin that depends on another sits outside it. No plugin sets `order` today (`grep -rnE "\border:"` finds comments only), so changing this breaks no declared order |
| **Hook order**                       | Alphabetical by plugin id, because `register_hooks` walks a sorted map (`T/packages/server/src/plugins/loading.rs:387`). A different rule from windows. VERIFIED                                                                                    | The same dependency order                                                                                                                                                                                             |
| **Two replacements of one element**  | The outer one wins, and "Plugin alerts" reports the covered one (SDK README, "Plugin alerts")                                                                                                                                                       | Keep the alert. Also report it when the plugin is installed, before the user finds it on screen                                                                                                                       |
| **Two interceptors of one function** | Run in turn, with no report. `launch` is the exception: ai merges results and refuses a clash with both plugin names (`P/ai/src/server/run.ts:530-556`)                                                                                             | Copy the `launch` rule. It is the best conflict handling in the codebase                                                                                                                                              |
| **Target gone**                      | Window: alert. Server hook: skipped with a log line only (`loading.rs:387-465`). The owner's build warns (`T/packages/build/src/hook-targets.ts:4`), but only about plugins it can find on that machine                                             | A skipped hook becomes a visible plugin problem in the same list. **An `intercepts` edge whose target is gone should stop the plugin from loading**, because it may be a guard                                        |
| **Target absent (optional owner)**   | Hand-typed calls fail at run time and are caught one by one                                                                                                                                                                                         | `useOptional` returns undefined; the type forces the caller to handle it                                                                                                                                              |

The third-last row matters most. ai-profiles' `launch` hook is what puts a turn on the chosen subscription. If the point were renamed, turns would run without the profile and only a server log would say so. SUSPECTED consequence: I did not trace whether `ai-profiles` has a second check.

### 2.5 One missing kind: work that is not a drawing

Five `attach` calls exist only to start something (section 1.5). Add `background(owner?, start)`: it runs once per window after the plugin loads, and stops on reload. It would replace those five calls, plus ai's module-level `listenForSends()` (`P/ai/src/client/api.tsx:28`) and two `Symbol.for` guards that stop doubled listeners (`P/ai/src/client/lib/turn.ts:76`, `P/code-sync/src/client/lib/catch-up.ts:70`).

### 2.6 The case against

- **Cost**: about 6 edge sources to collect in the builder, one manifest field, one screen. Roughly the size of the existing contributions pass (`contributions.ts`, 166 lines).
- **What breaks**: `replace` and `intercept` are new names, so old calls need a period where both work. A strict "stop loading" rule can turn a harmless rename into a dead plugin.
- **Strongest counter-argument**: with 14 plugins by one owner, a printed list of edges is a nicety. The answer is that the owner already asked "what relates to what", and it took a hand audit with nine separate searches to produce section 1. A derived list costs once and cannot go stale.

## 3. REMOVE

Evidence of non-use covers both repositories. "Tests only" means the only remaining uses are tests.

| #   | Remove                                                                                                            | Evidence                                                                                                                                                                                                                                                                                                               | Confidence                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **The `breaks` field**, or finish it                                                                              | `definePlugin` accepts it (`T/packages/sdk/src/plugin.ts:12`, `:85`, `:111`), and the server reads it (`T/packages/server/src/plugins/manifest.rs:23`, `:209`; `dependencies.rs:137`), but the parser that reads `plugin.ts` rejects it (`T/packages/sdk/tools/plugin-descriptor.ts`). Nobody can write it. Tests only | VERIFIED. **Decide, do not just delete**: it is the only compatibility statement in the design. Either let the parser accept it or remove all of it |
| 2   | **`runtime: "worker"` and `entries.worker`**                                                                      | Accepted by the server (`manifest.rs:229-231`, `:261`; `artifact.rs:183`, `:199`). Only `T/packages/server/tests/build-worker.mjs:47-48` writes it                                                                                                                                                                     | VERIFIED unused by plugins. SUSPECTED: may be planned for hosted workers. Ask first                                                                 |
| 3   | **`mcp-source` contract** and its reader                                                                          | Declared at `P/mcp/src/contracts.ts:15`, read by `P/mcp/src/server/sources.ts` (95 lines) and the popover (`thread-popover.tsx:92`). No `provide(mcpSource` in either repo; the only other mention is a release receipt in `T/docs/research`                                                                           | VERIFIED no provider in these repos. An outside plugin could exist                                                                                  |
| 4   | **mcp's empty turn hook**                                                                                         | `P/mcp/src/server/hooks.ts:6` returns `undefined`. It is still listed and called for every turn's notes                                                                                                                                                                                                                | VERIFIED. 10 lines and one routed call per turn                                                                                                     |
| 5   | **`extendSchema`, `createTypedFunctions`, `memberFields`, `threadPrompt`, `threadRecordBytes` as public exports** | No plugin or app uses them. `extendSchema` appears in SDK tools, docs and one build test (`placement.mjs:414`, `placement-v2.test.mjs:36`); it exists for a v1 to v2 bridge no plugin took                                                                                                                             | VERIFIED for plugins and app. Keep the internal code; drop the public names                                                                         |
| 6   | **SDK v1 `defineSchema` and `createFunctions`**                                                                   | Only two plugins still use them: code-sync (`_functions.ts:1`) and sandbox (`functions.ts:1`)                                                                                                                                                                                                                          | VERIFIED. Convert those two first                                                                                                                   |
| 7   | **`optional: ["code"]` in sandbox**                                                                               | Section 1.3                                                                                                                                                                                                                                                                                                            | VERIFIED                                                                                                                                            |
| 8   | **`threads:setFolder` and `basic-auth` in mcp's list**                                                            | `setFolder` was removed from chat in `a3df6e3`. `basic-auth` no longer ships, but its comment says old servers may have it                                                                                                                                                                                             | VERIFIED for `setFolder`; keep `basic-auth` while old installs count                                                                                |
| 9   | **`@tokamaq/ui` exports** `chipVariants`, `formatKeys`, `inputVariants`, `tv`                                     | No use outside the package                                                                                                                                                                                                                                                                                             | VERIFIED. Trivial                                                                                                                                   |

**Do not chase v1 validators.** `v.` appears about 1,783 times in plugin source and the v2 `t.` 21 times. That is not a half-finished migration in need of a push. It is a sign that `t` has not earned its place. Decide whether `t` stays before converting anything.

**Not dead, although it looks so**: `createHookRegistry`, `invokeFunction`, `functionMetadata` and similar have no plugin users, but the SDK's own bundler and worker use them (`T/packages/sdk/tools/placement.mjs`, `worker/dispatch.ts`, `worker/action-process.ts`). Move them to an internal entry instead of deleting them.

## 4. ABSTRACT

I hashed every source file and scanned both repos' plugin source for identical 8-line windows. **Duplication is low and concentrated.** Most of it is two files. This argues against a broad extraction effort.

### 4.1 Worth one deep module each

| #   | Module                                                                                              | Every occurrence                                                                                                                                                                                                                                                                                                                                                                           | Lines saved | Notes                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Agent CLI kit**: find a program, probe its version, read sign-in, race startup against a deadline | `P/ai/src/server/agent-start.ts`, `P/claude/src/server/agent-start.ts`, `P/codex/src/server/agent-start.ts`. All three are 499 lines with md5 `a9f6fec6…`                                                                                                                                                                                                                                  | about 990   | ai uses only `firstLine` (`agent-turn.ts:21`) and `DISCOVERY_MS` (`agents.ts:5`), so it can drop the file now. The only test is in ai (`P/ai/tests/agent-start.test.ts`): a fix made in claude's copy would pass every test and leave codex broken. The module branches on `name === "Codex"` (`:258-275`); config folder and credential file names should become arguments, which would also let antigravity use it |
| 2   | **Local paths**: Windows volumes, UNC shares, comparison                                            | `P/code/src/local/paths-core.ts` and `P/code-sync/src/local/paths-core.ts` (127 lines, same md5), the `paths.ts` wrapper in both, a partial copy in `P/chat/src/server/folders/local-path.ts:9-35`, and related logic in `P/code/src/shared/worktree-path.ts`                                                                                                                              | about 160   | Tested only in code-sync. The plugins README (`:29-30`) says a shared package for these exists. It does not                                                                                                                                                                                                                                                                                                          |
| 3   | **Floating popover** in a thread's corner                                                           | `P/mcp/src/client/thread-popover.tsx:111-128` and `P/sandbox/src/client/thread-sandbox.tsx:60-100`; both mounted with `after(chat.find("ScrollArea"))`                                                                                                                                                                                                                                     | about 80    | They already differ: sandbox's Escape stops the event and mcp's does not, so Escape in the mcp popover can also reach whatever else listens. SUSPECTED visible effect. `@tokamaq/ui` exports no Popover (`T/packages/ui/src/index.ts`)                                                                                                                                                                               |
| 4   | **"What this agent can do"** as data                                                                | Provider ids tested in the shared runner: `P/ai/src/server/run.ts:132` (antigravity), `:331` (claude, codex take images), `:541` (codex); `P/ai-profiles/src/server/turn-profile.ts:77`; `P/ai-profiles/src/client/lib/api.ts:22`; and in the SDK: `T/packages/sdk/caller/agent-launch.ts:14`, `:39-55`, `T/packages/sdk/src/agent-command.ts:8`, `T/packages/sdk/worker/contracts.ts:118` | few         | The gain is not lines. Today a new agent plugin cannot take images or custom launch settings without edits to ai **and** the SDK. Add `images`, `company` and `launch` fields to the `Agent` contract (`P/ai/src/contracts.ts:104`)                                                                                                                                                                                  |
| 5   | **Window-machine helpers** `isDesktopWindow`, `runnerFailureMessage`                                | Defined in `P/chat/src/client/lib/runner-failure.ts:3-7`, imported on 15 lines across other plugins                                                                                                                                                                                                                                                                                        | about 0     | They describe the Runner, not chat. They belong in `@tokamaq/sdk/client`. This removes a reason to import chat                                                                                                                                                                                                                                                                                                       |
| 6   | **Layout tokens**                                                                                   | `--spacing-title: 28px` in ai and ai-profiles (the second has a comment pointing at the first); 760 and 264 px in code and settings (`styles.css:26-27`, `:8-9`, again with a comment)                                                                                                                                                                                                     | about 10    | Move to `@tokamaq/ui/theme.css`                                                                                                                                                                                                                                                                                                                                                                                      |
| 7   | **Test window state**                                                                               | `tests/window-state.ts` in 7 plugins, 4 distinct versions                                                                                                                                                                                                                                                                                                                                  | about 100   | Low priority                                                                                                                                                                                                                                                                                                                                                                                                         |

Smaller repeats, not worth a module: claude `agent.ts:66` with codex `agent.ts:32` (14 lines), `managed-config.ts` pair (11), `managed.ts` pair (8), brainstorm `board.ts:46` with `tools.ts:163` (15).

### 4.2 Do not build these

- **A generic "job" or "session" state machine** shared by turns, sandbox jobs, MCP sessions and tasks. The states rhyme, but the owners differ: a turn is ended by silence, a sandbox job by its expiry, an MCP session by its turn. One engine would need every difference as an option.
- **One Markdown component for chat and brainstorm.** Chat renders finished text. Brainstorm edits it live (`P/brainstorm/src/shared/markdown.ts` with ProseMirror). They share a syntax and nothing else.
- **A shared `managed.ts` for agent clients beyond what ai already has.** claude and codex download and sign in differently. ai already owns the common 715 lines.
- **A generic settings-page layout.** The `settings` plugin already draws simple sections from data. ai, mcp and ai-profiles need live lists.
- **A plugin base class.** Nothing repeated would go in it.

## 5. LIBRARY PLUGINS

### 5.1 What exists

| Capability           | Lives in                                                                    | Used by                                                                                  | How                                      |
| -------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------- |
| Markdown rendering   | chat (`P/chat/src/client/ui/markdown.tsx`, 212 lines, `@tanstack/markdown`) | ai in 3 files (`reply-text.tsx:5`, `reply-cards.tsx:5`, `turn-steers.tsx:5`), essentials | `plugin:chat/client`                     |
| Code block frame     | `@tokamaq/ui` (`code-block.tsx`), plain text only                           | chat                                                                                     | package                                  |
| Highlighting         | code (`lib/syntax.ts`, a worker, 14 grammars)                               | chat's output                                                                            | **rewrites chat's DOM after it renders** |
| Diff                 | code (`review-panel.tsx`, `lib/changes.ts`)                                 | code only                                                                                | none                                     |
| PDF and HTML preview | essentials                                                                  | essentials only                                                                          | none                                     |
| Agent CLI kit, paths | copies                                                                      | see 4.1                                                                                  | copy and paste                           |

### 5.2 Package, contract or UI kit?

A simple test decides it. **If swapping the implementation at run time makes no sense, it is a package. If it does, it is a contract.**

| Thing                      | Verdict                                                      | Why                                                                                                                           |
| -------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Agent CLI kit, local paths | **Package** in a new `packages/` folder in `tokamaq-plugins` | Pure code. Nobody wants two. Each plugin bundles its own copy at build time, so there is no load order and no version clash   |
| Markdown                   | **`@tokamaq/ui`**                                            | It is presentation, it already draws the kit's `CodeBlock`, and three plugins need it. ai should not import chat to draw text |
| Highlighting               | **Contract**                                                 | It is heavy, optional and replaceable. Chat must work without it                                                              |
| Diff                       | Leave in code                                                | One user. Move it when a second appears                                                                                       |
| Preview                    | Leave in essentials                                          | It is a feature, not a library                                                                                                |

The package route works with today's builder. VERIFIED by reading: `assertPluginResolution` refuses a target only when its folder has both `plugin.ts` and `package.json` (`T/packages/sdk/tools/plugin-boundary.mjs`, `pluginOwner`), and it accepts a workspace link that resolves through `node_modules`. `package.json` would add `packages/*` to its workspaces, and `setup.sh` would link the folder, since it currently links only from the Tokamaq checkout. SUSPECTED: the install and release scripts need a matching line.

Highlighting as a seam:

```ts
// chat or @tokamaq/ui
export const highlighter = contract<{
  highlight(code: string, language: string, signal: AbortSignal): Promise<readonly Line[] | undefined>;
}>("highlighter", { on: "window", single: true }); // window contracts do not exist yet
```

`CodeBlock` asks for lines and draws plain text until they arrive. That deletes most of `syntax-snippets.tsx`, three layers and the selector coupling. The missing part is `on: "window"`: contracts run on the server or the caller's machine only. A one-function registry in `@tokamaq/ui` (`setHighlighter`) is a cheaper first step, but it is another hidden edge like chat's six registries. I would accept it only if the builder lists it.

### 5.3 A separate `tokamaq-essentials` repository?

**Not now.** Compared honestly:

|                                       | Folder in `tokamaq-plugins` | New repository                                                                                                                                                                           |
| ------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change the kit and its users together | One commit                  | Two pull requests, in order, with a broken state between                                                                                                                                 |
| Versions                              | None needed                 | Needed, and there is no working mechanism: plugin versions cannot be ranged and `breaks` cannot be written (section 3)                                                                   |
| Checkouts per working copy            | 2                           | 3, each needing setup                                                                                                                                                                    |
| Outside authors reuse it              | Harder: they copy or link   | Easier                                                                                                                                                                                   |
| Load order                            | Not involved for packages   | Not involved for packages. Library _plugins_ would need every user to `depends` on them, and one failed library would disable all of them (`dependencies.rs` marks dependents as failed) |

Move it out when two things are true: someone outside this repository needs it, and there is a published package with a version. Until then the split costs a pull request per change and buys nothing.

**The name.** `essentials` is taken by a plugin that previews files, and its description says so (`P/essentials/plugin.ts:7`). Rename that plugin `preview` before reusing the word. It has 407 lines and one public function, so now is the cheapest moment. A plugin id is also its data and settings key; SUSPECTED that installed copies would need a migration or a reinstall.

## 6. ENFORCE

### 6.1 Rules that exist only as text or habit

| #   | Rule                                                                                         | Enforce with                                                                                                                           | Current violation                                                                                                                                                                                                                                                                                                                                       | False-positive risk                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Design rules apply to plugins** (`T/packages/ui/lint/oxlint.json`)                         | Lint: add a config to `tokamaq-plugins` that extends the published one                                                                 | **No lint runs there at all**: no config, `scripts/check.ts` runs only `tsc`, and `AGENTS.md` says there is no CI. By grep in window code: 23 raw `<button>` (code 10, brainstorm 6, mcp 4, chat 2, ai 1), 4 negative margins, **49 arbitrary values, 38 of them in mcp**, 6 inline styles. Four `oxlint-disable` comments sit in files no linter reads | Low for buttons and margins. Medium for "raw button": some are canvas or tree handles. Start as warnings with today's count as a ceiling |
| 2   | **A public function that acts for the person is kept from agents** (`excluded-functions.ts`) | Type and builder: `agents: "read" \| "act" \| false` on the function, **default false for mutations and actions**                      | **Yes, see 6.2**                                                                                                                                                                                                                                                                                                                                        | Low. The first build lists every function that needs a decision                                                                          |
| 3   | **Every hook target exists**                                                                 | Load-time check shown to the user                                                                                                      | Silent skip, `loading.rs:387-465`                                                                                                                                                                                                                                                                                                                       | Low                                                                                                                                      |
| 4   | **An installed owner is imported, not retyped**                                              | Lint: `createApi<…>("x")` where `x` is in `depends`                                                                                    | 5 of 11 sites, section 1.3                                                                                                                                                                                                                                                                                                                              | None                                                                                                                                     |
| 5   | **Copied contracts match the owner** ("an exact copy")                                       | Builder: compare when the owner's source is beside it                                                                                  | `P/code/contracts/ai.ts` has 128 lines, the owner 182; `diff` shows 68 changed lines. It lacks the managed client and MCP session types                                                                                                                                                                                                                 | Low                                                                                                                                      |
| 6   | **Imports are declared**                                                                     | Builder error. Only contract providers are checked (`T/packages/build/src/vite.ts:143`); the rest fails when called (`loading.rs:732`) | None today; I compared every import                                                                                                                                                                                                                                                                                                                     | None                                                                                                                                     |
| 7   | **Contract compatibility means the shape**, not the text                                     | Hash the declarations, not the file. A comment edit in `contracts.ts` invalidates every provider today                                 | By design today                                                                                                                                                                                                                                                                                                                                         | Medium: normalising types is real work. Stripping comments and whitespace gets most of the value                                         |
| 8   | **Add-on targets are named by the owner**                                                    | The builder already warns. Make it an error for elements another shipped plugin targets                                                | 3 unnamed targets: `essentials/api.tsx:142`, `code-sync/api.tsx:57`, `:66`                                                                                                                                                                                                                                                                              | Low                                                                                                                                      |
| 9   | **A plugin does not touch another plugin's DOM**                                             | Lint: `document.addEventListener` and `closest(…).parentElement` in window code                                                        | Section 1.4                                                                                                                                                                                                                                                                                                                                             | Medium. Popovers and drag handling need document listeners; allow with a reason                                                          |
| 10  | **Core does not know plugin ids**                                                            | Lint: string ids of plugins in `T/packages/**`                                                                                         | `sdk/worker/contracts.ts:118`, `sdk/caller/agent-launch.ts:14`, `:39-55`, `sdk/src/functions.ts:557`, `worker/src/lib.rs:383`, `build/src/plugin.ts:16`, `app/src/shell/plugin-row.tsx:22-32`                                                                                                                                                           | Low                                                                                                                                      |
| 11  | **Design sync**: a visual change updates its note and Paper                                  | Not a compiler job. A pull request check can say "window files changed, `DESIGN.md` did not"                                           | Not measured                                                                                                                                                                                                                                                                                                                                            | High as an error. Keep it a reminder                                                                                                     |
| 12  | **Docs point at things that exist**                                                          | Test: check paths named in `AGENTS.md` and `README.md`                                                                                 | `docs/adr/` is missing in Tokamaq; `deps/` and the `hello` example are missing in the plugins repo                                                                                                                                                                                                                                                      | Low                                                                                                                                      |

### 6.2 The exclusion list has already leaked (VERIFIED)

198 public functions exist in the seven plugins agents can reach. 69 pass the list and are on by default. (Count: a script over `P/*/src/server/_generated/api.ts` that applies the four sets and two rules in `excluded-functions.ts`.) Among them:

| Agents can call                                                        | What it does                                                      | What the list blocks for the same reason                                                           |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `chat/folders:startLocal` (`P/chat/src/server/folders/folders.ts:113`) | Creates a new thread as the person, in any folder the agent names | `chat/threads:start` ("Creates another thread and posts as the member") and `chat/folders:resolve` |
| `chat/folders:attach` (`:102`)                                         | Binds the thread to any folder                                    | `chat/threads:setFolder` ("Binds the thread to a caller-selected folder")                          |
| `code/repo-data:attach` (`P/code/src/server/repo-data.ts:76`)          | Adds any absolute path as one of the thread's repositories        | `code/worktrees:locate`                                                                            |
| `ai/updates:release` (`P/ai/src/server/updates.ts`)                    | With `install`, switches the installed agent client               | the whole `ai/managed` module                                                                      |
| `chat/threads:cleanupPending`                                          | Deletes local data for every thread waiting for cleanup           | `code/worktrees:cleanupPending`                                                                    |

**The cause is visible in history.** The list blocked `chat/threads:setFolder` from 8 December (`440c83d`). On 15 December `a3df6e3` removed that function and introduced `attach` and `startLocal`. The list still names the function that is gone and not the ones that replaced it. The test that should catch this (`P/mcp/tests/catalog.test.ts:50`) feeds invented function records, so it passes.

**How bad is it?** Limited, and worth stating fairly. A turn has Full access by default (`run.ts:85-86`), and such an agent can already read and write anywhere through its shell. `attach` also refuses when this device already owns the thread's folder. The person can switch tools off in settings. The gap matters most for turns on restricted access, where a Tokamaq tool should not be a way around the restriction. SUSPECTED: I did not test whether restricted agents ask before calling these tools.

**Fix today**: add the five names. **Fix for good**: rule 2.

## 7. VERIFY

### 7.1 The turn: the machine most worth checking

Server states: `queued`, `running`, `waiting`, then one of `done`, `failed`, `stopped`, `interrupted` (`P/ai/src/shared/turn-shared.ts:1-4`). `stoppingAt` is a flag on top.

| Transition                             | Where (`P/ai/src/server/`)                                                      | Guard                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------- |
| none to queued                         | `turns.ts:123` enqueue                                                          | folder access; `ahead` also asks the active turn to stop |
| none to running                        | `turns.ts:290` begin                                                            | no active turn, no queue head                            |
| queued to running                      | `turns.ts:482` promoteQueued                                                    | it is the head, same device                              |
| running to waiting, and back           | `turns.ts:694` ask, `:713` answer                                               | one question; answered with its token                    |
| any active to stopping                 | `turns.ts:790`, `:800`, `stop-turn.ts:5`                                        | first request wins                                       |
| active to an end state                 | `turns.ts:842` finish                                                           | sender's device only; a recorded Stop always wins        |
| active to interrupted or stopped       | `liveness.ts:159`, called by sweep `:104`, release `:68`, releaseReloaded `:89` | 45 s of silence, or a reload                             |
| queued to stopped, failed, interrupted | `turns.ts:522`, `:544`, `:570`, `liveness.ts:205`, `task-lifecycle.ts:78`       |                                                          |

**Invariants**

- I1. A thread has at most one active turn.
- I2. An ended turn never changes state again.
- I3. Every queued turn eventually runs or is settled **with the true reason**.
- I4. A queue runs in the order the person sent it.
- I5. A heartbeat row exists only while its turn is active.
- I6. A steer the person sent is delivered, or they are told it was not.
- I7. After Stop, the turn never ends as `done`.

I1, I2 and I7 hold in the code I read: every write goes through `isActive` or `sendersRunningTurn` (`turns.ts:912`) in one server mutation. The others do not all hold.

**Violations and suspicions**

| #   | Problem                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Evidence                                                        | Status                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| V1  | **I3 broken.** If the Runner lacks a needed capability, the queue shows a notice, does not settle the message and does not retry it. `queue.ts:26` clears `attempted` only for `"noMachine"`, while `:78-80` returns `"runnerCapabilityUnavailable"` the same way. The message stays queued until the sweep ends it after 45 s as **"Tokamaq was closed"** (`liveness.ts:205`) with the app open. The comment at `queue.ts:93-97` says this wrong reason is what the code is meant to avoid | read end to end                                                 | VERIFIED in code, not run                                                                                  |
| V2  | The same false reason appears when no machine is connected for 45 s: the message waits for a Runner (`queue.ts:28`), the sweep does not know                                                                                                                                                                                                                                                                                                                                                | same                                                            | VERIFIED in code. May be accepted behaviour, but the text is wrong                                         |
| V3  | **I4 broken for "stop and send".** Each such message is placed just before the current head (`turns.ts:129-135`: `head.startedAt - 1`). Send A, then B, while the agent is still stopping: B runs before A                                                                                                                                                                                                                                                                                  | arithmetic; caller at `P/ai/src/client/ui/turn-controls.tsx:26` | VERIFIED for the mutation. SUSPECTED that the button is offered twice in that window                       |
| V4  | **I5 broken.** `finish` never deletes the turn's `signs` row. Only `interrupt` (`liveness.ts:197`) and thread deletion do. Every normally finished turn leaves one row                                                                                                                                                                                                                                                                                                                      | `grep '"signs"'` over `ai/src/server`                           | VERIFIED. Small and unbounded                                                                              |
| V5  | **Deleting a thread leaves agent output behind.** `thread-deleted.ts:14-34` removes steps, signs, turns and choices. Nothing in ai deletes `output` or `progress` rows (last text chunk; last thinking, plan and steps), and `drafts` go only after a successful finish (`run.ts:432`), so an interrupted turn keeps its **whole reply text** on that computer. The local cleanup removes only the session and launch homes (`thread-deleted-local.ts:9-12`)                                | every `output`, `progress`, `drafts` use in `ai/src/server`     | VERIFIED that ai never deletes them; I found no engine code that does. **A privacy promise, so fix early** |
| V6  | I6: on a crash, `interrupt` drops `pendingSteer` and its exchange (`liveness.ts:178-189`). The person's text disappears with no notice                                                                                                                                                                                                                                                                                                                                                      | read                                                            | SUSPECTED visible effect; the composer may still hold the draft                                            |

### 7.2 Other machines

| Machine                   | States and code                                                                                                                              | Invariant                                                                             | Finding                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP session**           | reserved, granted, closed, dropped (`P/mcp/src/server/sessions.ts:34`, `:48`, `:81`, `:59`, `:98`; trigger `:140`)                           | A closed session never admits a call; every grant is revoked or expires               | Holds as read. Closing during `attachGrant` is handled (`:53`). Good first target for a model: three actors, small state                                                                                                                                                                                                                     |
| **Worktree**              | provisioning, ready, missing, plus `pendingCleanup` and `recovery` (`P/code/src/server/worktree-data.ts:152-281`)                            | No two rows claim one path; a project's repositories share one branch (`:49`, `:110`) | **V7.** `retry` picks a new branch for one repository only (`:161-172`), breaking the shared name. The project path then returns the old branch (`worktrees.ts:115`, `:188`), so a delegated task can report a branch that does not exist. Needs Git to fail halfway. VERIFIED in code, rare                                                 |
| **Code sync**             | pending journal, version, position, update journal (`P/code-sync/src/local/journal.ts`, `publish.ts:79`, `catch-up.ts:36`, `versions.ts:27`) | Versions have no gaps; no local edit is lost; a crash at any step can be resumed      | None found. Best-tested area: `tests/server/code-sync-random-driver.mjs` runs seeded random sequences with crashes, and `parent !== newest` guards the one shared write                                                                                                                                                                      |
| **Publication**           | per writer: next version, duplicate, gap, rejected (`T/packages/database/src/publication.rs:315-400`)                                        | Each version is applied once, in order                                                | None found. Receipt and effect commit together. Has fault tests (`e2e/publication`)                                                                                                                                                                                                                                                          |
| **Plugin reload, server** | load candidate, record grants, persist sources and order, swap (`T/packages/server/src/service/plugin_control.rs:611-672`)                   | What is on disk matches what runs                                                     | **V8.** Sources and install order are saved before `update_plugins`, which can still fail (`:611-634`). `update_plugins` fails only if revoking removed devices cannot be saved (`T/packages/server/src/actions/machines.rs:77-88`), so this is rare. SUSPECTED: after such a failure the saved sources describe a build that is not running |
| **Plugin reload, window** | metadata, pending, loaded, retired (`T/packages/runtime/js/plugins.ts:78-253`)                                                               | No code of an old build runs after a swap                                             | **V9.** If fetching the paged catalog fails, the window reports an error and never retries (`:198-206`); it stays on the old build until the next change. VERIFIED in code                                                                                                                                                                   |
| **Sandbox job**           | preparing, queued, running, cancelling, then an end (`P/sandbox/src/server/worker.ts:10-147`, `sandbox.ts:59-179`)                           | One live job per thread; secrets cleared at the end                                   | Holds as read. Grants expire with the job, so the sweep not revoking them is acceptable. A cancelled job whose worker dies ends as "failed: Execution expired", not "Cancelled"                                                                                                                                                              |
| **Delegated task**        | starting, running, then an end (`P/ai/src/server/task-lifecycle.ts`)                                                                         | No task outlives its parent turn                                                      | Holds as read: `reconcileTasks` (`:116`) repairs every five seconds                                                                                                                                                                                                                                                                          |

### 7.3 Which tool, honestly

**Lean is the wrong first tool.** It proves statements about a model you write in Lean. The code here is TypeScript, Rust and Solid, so a proof would say nothing when `turns.ts` changes, and nobody would be told that it had drifted. None of V1 to V9 needed a proof. They needed someone to state the rule and check it.

| Level                                                    | Use for                                                                                                                                                                   | Cost                                                                                     | Would have caught |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------- |
| **1. Invariant checks after every existing server test** | I1, I2, I5, orphaned rows after thread deletion                                                                                                                           | About a day. One function that reads the tables, called by the drivers in `tests/server` | V4, V5            |
| **2. Random sequences with a seed**                      | Turn, queue, steer, Stop, crash, reload. Copy the shape of `code-sync-random-driver.mjs` and use a fake clock, or 45 s waits make it useless                              | About a week, mostly the clock                                                           | V1 to V4, V6      |
| **3. A small model checker (TLA+ or Quint)**             | Two protocols only: queue with several windows and a sweep; MCP session grant and close                                                                                   | A few days each, plus upkeep                                                             | V1, V3            |
| **4. Proof (Lean)**                                      | Pure functions whose bugs lose data: `decide` in `merge-rule.ts:20`. It is 13 lines with a small input space, so an **exhaustive test** gives the same certainty for less | An hour as an exhaustive test                                                            | none              |

**Strongest counter-argument to level 2**: the turn logic is spread over server mutations, a 350-line runner function (`run.ts:113-459`) and a window queue. A random test must drive all three, so it will be slow and sometimes flaky. The remedy is to move the transitions into one pure function, `next(turn, event)`, used by the mutations. That refactor is worth doing only if level 1 and a first random test keep finding bugs.

### 7.4 UI properties a machine can check on every screen

The parts exist. `screen-tree.ts` already writes every element's box, colours, font and text as JSON for each screenshot. Nothing asserts on it: the only consumer copies it to Paper. The base is wide enough to start: 40 captures in the plugin browser tests and 11 in the app's. All of them are dark, and nearly all are 1728 by 1117.

| Property                                                  | How                                                  | Risk of false alarms                                 |
| --------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| Text contrast at least 4.5:1                              | from the tree: colour against the nearest background | Medium: gradients, transparency                      |
| No text cut off without an ellipsis or scroll             | scroll width against client width                    | Low                                                  |
| Nothing outside the viewport, no sideways page scroll     | boxes                                                | Low                                                  |
| Every control has a name; no duplicate names in one group | accessibility tree                                   | Low                                                  |
| Every control reachable by Tab, with a visible focus ring | press Tab through, compare outline                   | Medium: menus use arrows                             |
| Escape closes the top popover only                        | open each, press once                                | Low. Would show the mcp and sandbox difference (4.1) |
| Hit area at least 24 px                                   | boxes                                                | Medium: inline links                                 |
| Radius, spacing and type come from the tokens             | computed values against `theme.css`                  | Low. Complements the lint, and also sees CSS files   |
| At most one panel is filled                               | count children of `[data-region=panel]`              | None. Tests the suspicion in 1.4                     |
| Holds at 900 px wide, in light, and with 200% text        | repeat the run                                       | Low, but multiplies run time                         |

A check cannot judge hierarchy, tone, whether an empty state helps or whether a flow makes sense. A person still has to review those.

## 8. Plan

Each step stands alone and can ship without the next.

**This week, small fixes**

1. Block the five leaked functions and remove `setFolder` from the list (6.2).
2. Delete `output`, `progress` and `drafts` rows with their thread, and `signs` in `finish` (V4, V5).
3. Settle or retry queued messages on `runnerCapabilityUnavailable` (V1), and give "no machine" its own reason (V2).
4. Extend the published lint config in `tokamaq-plugins`, as warnings with today's count as a ceiling. Fix mcp's 38 arbitrary values first.

**Next, close the blind spots** 5. Replace the five needless hand-typed links with typed imports; add the lint rule. 6. Create `packages/` in `tokamaq-plugins` with the agent kit and paths. Drop `agent-start.ts` from ai. 7. Add the table-invariant check to the server test drivers. 8. Turn undeclared imports and drifted contract copies into build errors.

**Then, the design work** 9. Put agent exposure on the function itself, default closed for writes. Delete `excluded-functions.ts`. 10. Derive `edges` in the manifest and show them on the Plugins page. No new author syntax yet. 11. Use one order everywhere (dependencies, then `order`, then id), and show skipped hooks as plugin problems. 12. Add `background`, then optional typed imports, then `replace` and `intercept`.

**Only if the earlier steps show the need** 13. Random turn sequences with a fake clock. Then one small model of the queue. 14. Move Markdown to `@tokamaq/ui`; add the highlighter seam. 15. A separate library repository.

## 9. What earlier research asked for, and what happened

| Proposal                                                                                     | Status                                                                                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Check contract implementations and window targets at build (`plugin-runtime-proposal.md`)    | Done                                                                                                      |
| Check imports at build (same)                                                                | **Not done**: only contract providers (`vite.ts:143`)                                                     |
| Load and disable each window addition on its own (same)                                      | Partly: a failing addition is contained and reported. I did not confirm that they are packaged separately |
| Separate Sandbox from AI, first in its "order of work"                                       | **Not done**: `P/sandbox/plugin.ts:9` still requires chat, ai, ai-profiles and mcp                        |
| Require a supported API range in the manifest (`plugin-systems-in-other-tools.md`, lesson 4) | **Not done**: ranges and `breaks` cannot be written                                                       |
| Show requested permissions before activation (same, lesson 5)                                | Not checked                                                                                               |

## 10. What I did not check

- **Nothing was run.** No build, type check, lint or test. The violation counts in 6.1 come from grep and will differ from what the linter reports.
- V1 to V9 come from reading code. None was reproduced in the app.
- Whether mcp's `optional: ["chat"]` stays optional in its built manifest. `P/mcp/src/client/api.tsx:4` imports chat statically, and `T/packages/build/src/artifact-bundle.ts:38` promotes remaining imports to required.
- Whether agents on restricted access must ask before calling a Tokamaq tool.
- The installed app and its data, both apps' visual state, and Paper.
- agent-proxy's internals (8,031 lines) and most of brainstorm (5,093), beyond their edges.
- `apply-update.ts` after line 330, and most of the Rust server outside plugins, reload and publication.
- Research files not opened: the Delta, SurrealDB, multiplayer and observability notes. `production-plugin-platform.md` and `plugin-api-v2-release.md` were seen by heading only.

AUDIT COMPLETE
