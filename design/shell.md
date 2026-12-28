# Shell

The app frame every plugin appears in (`app/src/shell`): top strip with tabs,
the rail, the sidebar, the stage with its header and footer, and the panel.
It also owns a few pages of its own: welcome, add a server, members, devices,
plugins, database, and the sign-in and quit dialogs.
Paper page: `App 1:1 · Shell`.

The stage and panel paint their rounded 1 px edge-soft outline above plugin content, including embedded documents. The outline passes pointer events through and takes no layout space.

## Screens

| Screen                                                             | Source                                                                            | Paper artboard                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- | --------------------------------- |
| The frame with every region filled (sidebar, header, panel)        | `app/src/shell/frame.tsx`, `top-strip.tsx`, `rail.tsx`                            | `Shell · frame`                   |
| Welcome: "This Mac is ready", open Chat, join a friend's server    | `welcome.tsx`                                                                     | `Shell · welcome`                 |
| Add a server, step 1 of 4: the address                             | `connect/flow.tsx`, `connect/steps.tsx`, `connect/parts.tsx`                      | `Shell · add a server`            |
| Sign-in dialog over the "needs you to sign in" band                | `sign-in.tsx`, `credential-fields.tsx`, `states.tsx` (`Unreachable`)              | `Shell · sign-in`                 |
| Members on a shared server                                         | `members.tsx`                                                                     | `Shell · members`                 |
| Devices on a shared server: people's devices, then plugin machines | `devices.tsx`                                                                     | `Shell · devices`                 |
| Plugins: single-list workspace plugins with updates bar & catalog  | `plugins.tsx`, `plugin-row.tsx`, `installed.ts`                                   | `Shell · plugins`                 |
| Plugins: one failed / expanded row technical details               | `plugins.tsx`, `plugin-row.tsx`                                                   | `Shell · plugins, one failed`     |
| Plugins, owner: local problems and truncated output                | `plugins.tsx`, `plugin-row.tsx`, `plugin-notices.tsx`                             | `Shell · plugins, local problems` |
| Plugins: an empty plugins folder                                   | `plugins.tsx`                                                                     | `Shell · plugins, empty`          |
| Plugins, owner: Install from GitHub dialog & Remove dialog         | `plugins.tsx`, `plugin-install.tsx`, `plugin-outcome.tsx`                         | `Shell · plugins, install`        |
| Database, owner: read-only table explorer, inspector & schema view | `database*.tsx` (page, sidebar, controls, grid, parts, inspector, fields, schema) | `Shell · database`                |
| `/kit`: Input and Switch in every state (dark column)              | `packages/ui/src/kit/inputs.tsx`                                                  | `Kit · Input, Switch`             |
| `/kit`: status icons (dark column)                                 | `packages/ui/src/kit/controls.tsx`                                                | `Kit · StatusIcon`                |

The welcome copy names Tokamaq, and the add-a-server address field uses
`tokamaq.example.app` as its placeholder.

The kit artboards copy the Input and Switch section and the Small facts status
row from `/kit` (Controls tab, dark column). Focus rings are drawn as the same
2 px gap and 2 px ring in a shadow.

Settings lists core workspace primitives with leading 16 px icons — Members
(shared server owners/admins), Devices (shared server), Plugins, and Database
(owners and local This Mac) — followed by connected plugin views with
`placement: "settings"` (each with its icon) and UI kit. They open as tabs and
remain searchable, without duplicating their icons in the rail. See Shell ·
Plugin settings on the App 1:1 page. On desktop only, a final **DevTools bridge**
row shows On or Off and toggles the local bridge for this session. It starts
on unless disabled at launch. Like the window controls, this row is absent
from the browser capture used for Paper.

Not drawn yet: devices on This Mac ("Devices are managed on a shared server."), devices loading or reconnecting, members on This Mac ("Members are managed on a shared server."), the server menu, the search palette, connecting, can't reach a server (without the dialog), no
plugins, nothing here, the quit dialog, the add-member and rename dialogs,
connect steps 2 to 4, the frame without the rail or with the sidebar hidden,
the other plugins page states in the browser build (no "Reveal in Finder"),
the remove dialog, install results, loading or with
a failed read.

### Native project folder picker

When a plugin asks the desktop shell to choose a project folder, the main window
opens the system folder dialog titled “Choose a project folder”. Paper shows the
shell; the operating system draws this dialog.

### Devices

`devices.tsx` follows two live lists, each a server-sent-events stream read with
`readSnapshots` (`app/src/host/snapshots.ts`); every event is the whole list.

- **People's devices** (`/devices/live`): one row per signed-in device, a
  computer icon, the device name (with "This device" for this window), then a
  label line: the member, "Online" when connected, "Last seen <date, time>" or
  "Never connected". Each row has a ghost "Sign out" button. States:
  "Loading devices…", "No signed-in devices.", "Reconnecting to the device
  list…", and a red line when a sign-out fails.
- **Plugin machines** (`/devices/machines/live`, owner and admins only): a
  sandbox or VPS a plugin created. Below people's devices under a "Plugin
  machines" label (`text-label text-ink-3`, as the add-a-server "Recent"
  label), in the same row: a plug icon, the machine name, then the label line
  "<plugin name> plugin", "For <member>" when bound to a member, "Online",
  and the same "Last seen" text. No buttons: the owning plugin manages its
  machines. The group is not drawn at all while loading, when the list is
  empty, or when the server answers 403 (a member who may not manage
  devices); no error shows. A failed stream retries quietly every second.
- Can't reach the server: the page's `Unreachable` band covers both lists.

### Plugins

`plugins.tsx` (with `plugin-row.tsx` and `installed.ts`), at `/settings/plugins`,
opened from the Settings menu ("Plugins", shown on every server, under Members
and Devices) and from the "No plugins installed" or build/load notices. It
belongs to the shell, so it works when every plugin has failed. Everyone sees
the single installed list; only the workspace owner (`GET /account` role
`owner`) sees **Check for updates**, the **Update all** bar, per-row
**Update** / **Remove**, the **Available · from Tokamaq** catalog, and
**Install from GitHub**.

- **Stateless single-list model:** Plugins install once on the workspace; every
  computer that connects gets the same set (desktop Runners auto-fetch and
  SHA-256-cache matching plugin bundles automatically, so there is no separate
  "On this machine" section).
- It reads `GET /plugins` (`pluginsFolder`, each plugin's `folder`, `source`,
  `description`, `depends`, `entries.local`, `hash`, `skipped`,
  `skippedFolders`, and `problems`, see `packages/server/PLUGINS.md`) and
  re-reads whenever the window's plugin catalog changes or after an install or
  remove.
- Layout: `max-w-thread` (`760 px`), `px-6 py-8 sm:px-8`.
  - **Header:** `Plugins` (`text-read` semibold) + workspace subtitle ("Installed
    once for <workspace>. Every computer that connects gets the same set." or
    "Installed on this computer." locally). Owner sees status ("Checking…" / "Up
    to date") and ghost sm **Check for updates** on the right.
  - **Update bar** (owner only, shown when updates are ready or an install/update
    batch is running): `surface-tray rounded-md px-4 py-3 inset-ring-edge-soft`.
    Idle shows "<N> updates ready", release tag, and primary **Update all**.
    Running swaps the button for "<done> of <total> complete" and a segmented
    progress bar.
  - **Installed** (`ul` ringed with `inset-ring-edge-soft`, `divide-y
    divide-edge-soft`): 32 px mark (`bg-card`, or `bg-removed-tint text-removed`
    on error), plugin name + description (or plain status/error subtitle),
    version (`0.6.0 → 0.7.0` when the release is newer; an older release is
    never an update), ghost sm **Settings** for a
    plugin that has any (its own `placement: "settings"` view, else its group on
    the Plugin settings page; `plugin-settings.ts`), right action slot (outline
    sm **Update**, ghost sm **Remove** when expanded, spinner while installing,
    or check when done), and a chevron toggle to expand details. On web builds,
    plugins with a local Runner entry (`entries.local`) show a 14 px computer
    icon with a tooltip ("Runs on your computer — open Tokamaq Desktop to use")
    and a quiet footer line naming them.
  - **Expanded row details** (`bg-tray`, `border-t border-edge-soft`): shows a
    plain-English error card (with **Try again**, **Copy**, and collapsible
    **Technical details** for raw contract/load errors), plus Source (`repo ·
    release` + `Open on GitHub`), Bundle (`<hash> · in workspace storage` +
    `Copy hash`, or Folder path + `Copy path` locally), and Needs.
  - **Owner build/load problems:** Only the owner sees the Runner's latest
    problem under its plugin ("Last build failed" / "Last load failed" with
    local date/time and a selectable `max-h-16` monospace `role="region"` block
    sanitized by `formatProblemText`, plus the truncation note when
    `truncated: true`). Loaded rows keep a quiet "Loaded" label while their
    previous build runs, and rows keep focus across unrelated catalog updates.
  - **Available · from Tokamaq** (owner only): catalog plugins not yet installed
    with one-click outline sm **Install**, plus a quiet ghost sm **Install from
    GitHub** in the section header that opens `InstallSection` inside a
    `Dialog.Root` (`max-w-read`).
  - **Remove** opens `RemoveDialog` ("Remove <name>", saying table data stays on
    this server, ghost Cancel, destructive Remove, red server refusal on 422).
- Empty: "No plugins installed yet. Pick from the catalog below or install from
  GitHub."
- States: "Connecting…", "Loading plugins…", "Checking…", "Installing…", "Up
  next", "Removing…", the `Unreachable` band, and a red `role="alert"` for read,
  install, or remove failures.

### Database

`database.tsx` with `database-sidebar.tsx`, `database-controls.tsx`,
`database-grid.tsx`, `database-parts.tsx`, `database-inspector.tsx`,
`database-fields.tsx`, `database-schema.tsx`, `database-state.ts` and
`database-format.ts`, at `/settings/database`, opened from the Settings menu
("Database", owner-only on shared servers and available locally on This Mac). It
is a read-only workspace primitive (not a plugin, and not on the rail) backed by
owner-only HTTP routes (`GET /database/tables`, `GET /database/tables/{plugin}/{table}`,
and `GET /database/record/{*id}`). It follows Paper "Flow · Database viewer v2
(proposal)"; the App 1:1 copy is `Shell · database`.

The page fills the stage: the frame draws no page header for it (`frame.tsx`), so
the tables list's header and the table header share the first 48 px row. Three
app tokens in `styles.css` carry the board's sizes: `w-db-tables` (232 px),
`w-db-inspector` (380 px) and `h-compact` (28 px controls and sidebar rows).
Compact controls (record-link chips, sort and index pickers, value pills,
segmented switches) are ui-sdk parts styled from tokens, as `rail.tsx` does.

- **Tables list (232 px, on the stage, `edge-soft` rule):** "Database · N
  tables" header, a 28 px tray filter with a `/` key hint (`/` focuses it, Esc
  clears), owner groups (`Host` "built in" with `members` and `devices`, then each
  plugin with its version), 28 px rows with a table mark (an edge mark for edge
  tables: `from`/`to` refs, or exactly two required refs), mono name and a
  tabular compact count (`3.4k`); the selected row takes the tray fill and ink.
  The footer names the server.
- **Table header (48 px):** `Plugin / table` breadcrumb, a quiet lock
  `Read-only` badge, `142 rows · 0.4 ms` (or `N fields · M indexes` in the
  schema view), the `Data | Schema & Indexes` segmented switch (32 px well, 24 px
  choices, the chosen one on `band`) and a ghost Refresh.
- **Edge banner (edge tables):** `from <table>` —— links —— › `to <table>` on a
  tray strip, with "Edge table. Each row links one from to one to."
- **Query bar (28 px):** `Index <name>` picker (menu: "Read rows in the order of
  an index", each index with its fields), the `Newest first`/`Oldest first`
  toggle, a hairline, the filter chip (`archived = false`, click to edit, × to
  clear) or the inline builder (field, operator, value, Apply), `+ Filter`, and
  `118 of 142 match` at the end while a filter is on.
- **Grid:** 32 px rows in a sticky-header table; headers are the field name and
  a muted type hint (`id`, `string`, `ref`, `bool`, `json`, `ts`, with `?` when
  optional), the sorted column carries an arrow. `_id` shows its key; refs are
  grey chips (muted `table:` prefix, ink key; the viewed plugin's and the host's
  prefix dropped) that open the record; arrays and objects are pills (`2 items`,
  `{ 3 keys }`), an empty array a dash; `null` is italic and quiet; times are
  relative (`38s ago`) with the full ISO time in a tooltip. The first plain
  string column takes the spare width and truncates. Hovered and selected rows
  take the tray fill. `_creationTime` trails. Footer: `Showing 1–50 of 118` and
  Load more.
- **No rows (board 3b):** a filter mark, "No rows match this filter", "None of
  the 318 rows in thread_viewers has role = editor. The table itself is not
  empty.", "Values of role" with each real value and its count (click to filter
  by it), then primary `Clear filter` and ghost `Edit filter`; the footer reads
  `0 of 318 rows match`. An empty table says "No rows in <table> yet".
- **Record inspector (380 px tray, 4 px inset):** the id (muted
  `plugin/table:` prefix, ink key) and close; `Fields | Raw JSON` on a stage
  well with quiet `Copy ID` and `Copy JSON`; 28 px field lines (mono name,
  value, muted type hint). Refs are chips with an arrow and the record's name
  underneath (read lazily); times show `2026-12-14 09:41:07.412Z` and "2
  minutes ago"; arrays and objects fold (short plain arrays start open, entries
  as `0 "ci"`). Relations lists every table whose ref points at this table
  (`messages .threadId`, edge tables with the edge mark) with a lazily read count
  of matching rows; a click opens that table filtered to this record.
- **Schema & Indexes (board 2):** "Fields N" with the namespace, a table of
  Field, Type, Validator, Optional and Used by index chips; then References
  ("Points to" with host table / other plugin / optional notes, "Pointed to by"
  with row counts, the edge banner for edge tables). On the right, an Indexes
  card (`_creationTime` default order first, then each B-tree index with its
  fields, `›` between compound fields; the one the Data view reads is filled and
  says "in use · Data view"; a click switches the Data view to it), a Schema
  card with the single green check "Matches <plugin> <version>", Owner,
  Namespace and Size, and a lock note that the schema changes with the plugin's
  migrations.

Not drawn yet on the App 1:1 page: the schema view, the edge table view, the no
rows state and the inline filter builder (boards 2, 3 and 3b on the proposal
page show them), loading and a failed read.

**If you change X, check Y:** the frame's page header (`frame.tsx`) is skipped
only for `/settings/database`; the Settings menu entry and its owner gating live
in `settings-menu.tsx`.

### Connection recovery

After a lost connection, the shell shows Connecting while it looks up the
selected server's endpoint and retries for up to a minute. Remote and hosted
servers that reject the device's key go to Sign in. An access check already in
progress can finish after the retry window ends. In the desktop app, This Mac
uses the Runner's current endpoint and keeps reconnecting even if an old one
fails. If attempts run out, the Unreachable band offers Retry. The reason line
includes the last WebSocket close code and `wasClean` value only if a socket closed.

The open plugin page remounts on recovery. Scroll, focus, and in-memory state
are reset; device-kept state and state already saved on the server survive.
Account-kept edits made while disconnected are not saved, and pending saves
are not retried. The footer keeps showing the existing unsaved status for a
dropped edit until the view remounts.

### Plugin change notices

The shell mounts one `Toast.Region` beside its dialogs so notices are available on
every page, and plugins can use the same region through `@tokamaq/ui`. Up to
three stage panels stack at the bottom right, above the window edge. They use
the dialog radius and quiet edge, row text and ink tokens. Each panel has a
dismiss button. Announcements do not move focus; F6 reaches the notices.
Ordinary notices stay for six seconds, pausing while hovered or focused.

After the first catalog for a connection, each reload groups additions,
updates and removals by kind. One plugin is named in the title; several get a
count in the title and their names underneath. Settings shows its own results,
so changes confirmed as this window's edits do not get a second notice.

When a changed caller-action build does not match the desktop Runner's copy,
the notice stays until dismissed and offers **Open Plugins**. A reported
incompatible artifact format or host API says to update Tokamaq; a missing
or different build says "Install this server's build in Plugins settings."
The desktop app also makes this check once on connecting to another server,
because signing in installs nothing on the machine. There is one such notice
per kind of problem: a later one replaces it. The notice sits over the stage
or panel and does not change their layout.

The connected server's owner also sees one sticky notice per plugin with a
recorded build or load problem, including on first connect. It says
"<plugin name> did not build" or "<plugin name> did not load" (using the id
when the catalog has no name), with a short first line of the message below
and an **Open Plugins** action. A newer problem replaces the same plugin's
notice. Notices survive a dropped connection without duplicating on reconnect,
clear on the next catalog without that problem, and leave the screen when
switching servers. If the owner check fails or returns no role, the next catalog
update tries it again.

## Parts it offers

Plugins place content with regions from `@tokamaq/sdk/client`, inside a `view`:

| Region           | Where it shows                                                                                                | Filled by today                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `Region.Sidebar` | The column left of the stage (default 244 px, 200–420, resizable), under the server switcher, `density-dense` | chat's thread list                     |
| `Region.Header`  | The stage's 48 px header (`ps-4 pe-2`, gap 8); when empty the page title shows                                | chat's thread header, the connect page |
| `Region.Panel`   | A second stage right of the main one (default 600 px, min 320, resizable)                                     | code's review panel                    |

Also from the shell: the rail mark of each `view` (its `icon`, or its first
letter; `ai-profiles` adds the Profiles page with a person mark), tab titles (`usePageTitle`), shortcuts (`useShortcuts`), quit
blockers (`quitBlockers`).

Hold a rail icon for 350 ms to pick it up. The cursor changes to a grabbing
hand and the held icon uses the selected fill. Drag vertically to preview the
order, release to save it on this device, or press Escape to cancel. New views
follow the saved icons. Settings stays at the foot. A quick click opens the view.

On macOS, local installs add **Rebuild and Reinstall Tokamaq…** above Quit
in the native application menu. A native confirmation names the source checkout.
Terminal shows the build while the app remains usable. The normal quit checks
still apply before replacement. These controls live outside the app window.

The desktop app's browser sign-in command (`app/src-tauri/src/sign_in_return.rs`):
`sign_in_open_browser` takes an HTTPS `url` and opens it in the system
browser; the Windows opener is unverified. Every installed plugin's code in the
main window can use it to open an HTTPS sign-in page.

## What it adds to others

Nothing inside plugin parts. It frames them: the stage is `surface-stage`
with radius 12 on the window tone, 8 px from the window's right and bottom
edges (4 px when the panel is open), ringed with `inset-ring-edge-soft`.

### Tones and hairlines

The dark ladder (Paper `Flow · App contrast (proposal)`, version 3):
window `#000000`, stage `#131313`, tray `#1E1E1E`, card `#282828`, band
`#313131`, lifted `#3D3D3D` (chip `#2C2C2C`, between card and band). Each step
is 1.11 to 1.15 against the one below, so neighbouring tones read apart on
their own. Text: ink `#F5F5F5`, ink-2 `#CECECE`, ink-3 `#ABABAB` (5.6 on band).

Edges are one inset ring of translucent ink, so a token fits every tone:

| Token         | Ink | Used for                                                                                                   |
| ------------- | --- | ---------------------------------------------------------------------------------------------------------- |
| `edge-soft`   | 12% | a resting surface: stage, panel, tray, card, composer                                                      |
| `edge`        | 20% | a floating surface, an input, a divider between rows                                                       |
| `edge-strong` | 40% | active scrollbar/resize handles; outline buttons use `border-edge-strong/50` + `inset-ring-edge-strong/50` |

Floating surfaces (menu, select, dialog, toast, tooltip) add `shadow-float`
(0 12 32, black 50% in dark, 12% in light) under their `edge` ring.

## If you change X, check Y

- The subscription sign-in commands: ai-profiles' Profiles page and sign-in
  step use them, with each company's port and path from its `lib/companies.ts`;
  a new company's port goes into `allowed_port` too.
- Sidebar padding (`pt-1 pe-3 pb-3 ps-2`) or its density: chat's thread rows
  (`px-row`, 32 tall in dense) and ai's detail and helper rows.
- Stage header height or padding (`h-12 ps-4 pe-2`): chat's thread header
  (title, chips, menu) and code's review panel header, which matches it.
- Stage width or padding: chat's message column (`max-w-thread` 760, `px-8`)
  and composer; ai's work lines; code's change card.
- Panel default width (600) or the 1280 px rule (a panel hides the sidebar
  below it): code's review panel.
- The tone ladder or the edge tokens in `packages/ui/src/theme.css`: chat's
  composer (tray with `edge-soft`, its box a card with `edge-soft`), ai's agent
  picker (a floating card with the `edge` divider under its search), and every
  plugin that draws its own tray or card.
- `--tk-nav` / `w-nav`: the tabs start at the stage's left edge; resizing the
  sidebar moves them.
- Footer (`h-8`): hidden unless the active view fills `Region.Footer` (controls
  on the left) or there are unsaved window-state changes (status on the right).
  On a stage at least 1080 wide it floats over the page's bottom left, centred
  36 up, and the page runs to the bottom edge, so a centred composer shares its
  line. On a narrower stage, or while the unsaved status shows, it takes its own
  row. No host address strip is shown at the bottom of the stage. Check every
  page's bottom spacing, including chat's composer (`pb-4`), brainstorm's bottom
  tools, and the mcp and sandbox triggers with their popovers.
- `Unreachable` (a band, not a wall): Members, Devices and Plugins reuse it.
- The catalog fields the Plugins page reads (`pluginsFolder`, `folder`,
  `skipped`, `skippedFolders`, `problems`): `readInstalled` in `installed.ts` and
  `app/tests/plugins-page.test.ts`.
- Problem-only catalog notifications: check the owner notice in
  `plugin-notices.tsx` and the inline details in Plugins settings, including
  a catalog reload with the same asset revision.
- `NoPlugins` in `states.tsx`: its button opens the Plugins page;
  `e2e/browser/plugins-page.spec.ts` follows it.
- Device rows in `devices.tsx` (icon, name, label line, `LastSeen`): the plugin
  machines group uses the same row and the same `LastSeen`, so change both
  together.
- `/devices/machines/live` (its auth or its shape `{ id, name, owner: { plugin,
  name }, online, lastSeen, member? }`): the plugin machines group in
  `devices.tsx` and its tests in `app/tests/devices.test.tsx`.

## Primitives used

`Avatar`, `Button` (`quiet` on the unreachable band, `bare` for a tab's close
mark), `Dialog`, `Icon`, `icons`, `Kbd`, `Menu`, `Resizable`, `Row` (button
form: the tabs as `variant="tab"`, the welcome choices, recent servers),
`ScrollArea`, `StatusIcon`, `Toast`, `Tooltip`; its own `Control` (32 px ghost icon
button with a tooltip and keys) and `Notice`.

Connecting, loading a plugin view and installing a plugin use the running
`StatusIcon`: a round-ended quarter arc over a stationary 20% track, centered
at 12 or 16 px. Only the arc rotates, and it stays still with reduced motion.

## Open questions

- The three `Shell · plugins` artboards are copies of the browser test run
  (`plugins page screens` in `e2e/browser/plugins-page.spec.ts`), so their
  paths are the run's temporary folders, not `~/Library/Application Support/…`.
- The rows break the System · rules row rule "no status words in rows": the
  ticket asks for "Loaded" and "Failed" as words. The icon carries the state
  too, so the word could go later.
- "Reveal in Finder" is the macOS wording; the command also opens the folder on
  Linux and Windows.

- `Shell · devices` was not taken from the screens run (that needs a Rust
  build); it is `Shell · members` copied and edited to match `devices.tsx`,
  with sample names. Replace it with a screens-run copy when one is next made.
  Its tab keeps the "New thread" title that `Shell · members` shows, with the
  computer icon.
- A plugin machine reads "<plugin name> plugin" on its label line. If plugin
  ownership gets a shared mark elsewhere (a chip, the plugin's own icon), use
  it here too.
- In the browser test run the sign-in dialog sits at the window's top-left
  corner, not in the middle (`Dialog.Content` centres itself with `m-auto`);
  `Shell · sign-in` copies it as the app draws it. Check whether the desktop
  app centres it.
- The Members page's tab reads "New thread" (with the person icon) instead of
  "Members"; `Shell · members` copies that too.
- With the external `ai-profiles` plugin installed the rail has a
  second mark, Profiles, under chat's. `Shell · frame` was copied before it
  existed and shows the rail without it; `App 1:1 · AI profiles plugin` shows
  it.
- The test app's rail also shows test-only views (F, P, T, W, O); the Paper
  copy leaves them out.
- The sign-in opener takes any HTTPS page: should it be limited to the
  companies' sign-in hosts?
- The top strip keeps 76 px (a 64 px spacer and 12 px) for the macOS window
  buttons only in the desktop app; the screenshots come from a browser, so the Paper copy has no gap there.
- The Windows app has no system title bar or menu bar (`decorations: false` in
  `tauri.windows.conf.json`). The top strip is the title bar: no spacer on the
  left, and Minimize, Maximize and Close ghost buttons after the settings
  button. They exist only in the Windows desktop app, so the Paper copy does
  not draw them. Change the window in `tauri.conf.json` and the Windows file
  together: the Windows file replaces the whole window entry.
