# Shell

The app frame every plugin appears in (`app/src/shell`): top strip with tabs,
the rail, the sidebar, the stage with its header and footer, and the panel.
It also owns a few pages of its own: welcome, add a server, members, devices,
plugins, and the sign-in and quit dialogs.
Paper page: `App 1:1 · Shell`.

## Screens

| Screen                                                              | Source                                                               | Paper artboard                    |
| ------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------- |
| The frame with every region filled (sidebar, header, panel)         | `app/src/shell/frame.tsx`, `top-strip.tsx`, `rail.tsx`               | `Shell · frame`                   |
| Welcome: "This Mac is ready", open Chat, join a friend's server     | `welcome.tsx`                                                        | `Shell · welcome`                 |
| Add a server, step 1 of 4: the address                              | `connect/flow.tsx`, `connect/steps.tsx`, `connect/parts.tsx`         | `Shell · add a server`            |
| Sign-in dialog over the "needs you to sign in" band                 | `sign-in.tsx`, `credential-fields.tsx`, `states.tsx` (`Unreachable`) | `Shell · sign-in`                 |
| Members on a shared server                                          | `members.tsx`                                                        | `Shell · members`                 |
| Devices on a shared server: people's devices, then plugin machines  | `devices.tsx`                                                        | `Shell · devices`                 |
| Plugins (desktop): the plugins folder and one loaded plugin         | `plugins.tsx`                                                        | `Shell · plugins`                 |
| Plugins: one loaded, one failed with its reason                     | `plugins.tsx`                                                        | `Shell · plugins, one failed`     |
| Plugins, owner: local problems and truncated output                 | `plugins.tsx`, `plugin-notices.tsx`                                  | `Shell · plugins, local problems` |
| Plugins: an empty plugins folder                                    | `plugins.tsx`                                                        | `Shell · plugins, empty`          |
| Plugins, owner: Remove, Updates and Install from GitHub with a list | `plugins.tsx`, `plugin-install.tsx`, `plugin-outcome.tsx`            | `Shell · plugins, install`        |
| Plugins, desktop on another server: On this machine                 | `plugins.tsx`, `this-machine.tsx`                                    | `Shell · plugins, this machine`   |
| `/kit`: Input and Switch in every state (dark column)               | `packages/ui/src/kit/inputs.tsx`                                     | `Kit · Input, Switch`             |

The welcome copy names Tokamaq, and the add-a-server address field uses
`tokamaq.example.app` as its placeholder.

The kit artboard copies only the Input and Switch section of `/kit` (Controls
tab, dark column), the first primitives with a Paper copy; the rest of the kit is
not drawn. Focus rings are drawn as the same 2 px gap and 2 px ring in a shadow.

Settings lists connected plugin views with `placement: "settings"` below Plugins.
They open as tabs and remain searchable, without duplicating their icons in the
rail. See Shell · Plugin settings on the App 1:1 page.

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

`plugins.tsx`, at `/settings/plugins`, opened from the Settings menu ("Plugins",
shown on every server, under Members and Devices) and from the "No plugins
installed" notice's "Open Settings → Plugins" button or a build or load
notice's "Open Plugins" button. It belongs to the shell,
so it works when every plugin has failed. Everyone sees the list; only the
server's owner (`GET /account` role `owner`) sees Remove, Updates and Install
from GitHub. The page never names an install script or a repository of its
own: a repository is typed by the owner or comes from a plugin's recorded
`source`.

- It reads `GET /plugins` (`pluginsFolder`, each plugin's `folder` and
  `source`, `skipped`, `skippedFolders` and `problems`, see `packages/server/PLUGINS.md`)
  and reads it again whenever the window's plugin catalog changes (the
  plugin-changed event after a reload), and right after an install or remove.
- Layout: the Devices column (`max-w-read`, `px-6 py-8`), an intro line, then
  groups under `text-label text-ink-3` labels: **Plugins folder** (the path
  in `text-data`, ink), **Installed**, then for the owner **Updates** and
  **Install from GitHub**, then **On this machine** (below).
- "Reveal in Finder" (ghost button) sits after the path only in the desktop app
  on This Mac; it calls `reveal_plugins_folder`, which opens the Runner's
  plugins folder (it takes no path). In the browser build, or for another
  server, the path is plain text.
- Rows: no hairline, `py-3`, a 16 px lead (plug icon in `ink-3`; the failed
  icon in `removed` for a skipped folder), the name (`text-row` medium; the id
  when the plugin has no name), then id and version in `text-data ink-3`
  (the id only when the name differs), the reason (`text-row ink-2`) for a
  failed one, the folder (`text-data ink-3`), and "From <repo> <release>"
  (`text-data ink-3`) when it was installed from a release. The trailing status is a
  quiet `text-label`: "Loaded" in `ink-3`, "Failed" in `removed`; for the owner a
  small ghost "Remove" follows it on loaded rows. Loaded
  plugins come first in catalog order, then skipped ones by key.
- Only the owner sees the Runner's latest problem under its plugin.
  "Last build failed" or "Last load failed" appears with the local date and
  time, followed by the message in a selectable monospace block capped
  at 64 px with scroll. Rows keep their focus and selection when an unrelated
  plugin changes. The block and notice preview both display plain text: they
  strip terminal color and other CSI and OSC sequences, normalize line endings,
  and show hidden controls such as a direction override as `\u202E`.
  When the Runner cuts the message at 64 KiB and sends
  `truncated: true`, a quiet `text-label text-ink-3` line below the block says
  "Output was cut. The full text is in the terminal where the command ran."
  A loaded row keeps "Loaded" while its previous build runs. If there is no
  catalog row yet, show the plugin id and the problem after the other rows,
  without a trailing status. Good local loads, successful manual reloads,
  release installs, and removals clear the affected details. The Runner keeps
  problems for up to 64 plugin IDs; skipped folders remain separate.
- Remove opens the standard dialog: "Remove <name>", the line "<name> stops
  loading and its build leaves the plugins folder. Its table data stays on this
  server; its window state, stored files and plugin machines are cleared.",
  ghost Cancel and a destructive Remove. A refusal (another plugin needs it)
  shows the server's reason in red inside the dialog.
- **Updates**: one row per source repository, the repository and its
  release(s) in `text-data`, the plugin names in `text-row ink-3`, and a ghost
  "Check for updates", which loads that repository's latest release into the
  install list below.
- **Install from GitHub**: two `Input`s in a row (mono; "owner/repo", and
  "Latest release" for the optional tag) and an outline "Load". The release
  then shows as "<repo> <tag>" with ghost sm "Select all" / "Select none", and
  one row per plugin: a `Switch` ("Select <name>") as the lead, name, id and
  version, description (`ink-2`), "Needs …" (`text-data ink-3`), and the state
  as a trailing label: "Not installed", "Installed", "Installed <version>" or
  "Installed from <release>". Not installed and changed plugins start
  selected. Under the list: "Plugins they need are installed with them." and
  the primary "Install N plugins". Results follow as compact rows: name,
  version, the server's reason (`ink-2`) and a trailing "Installed",
  "Unchanged" or "Failed" (in `removed`).
- **On this machine** (desktop app on another server only): a line saying
  agents run plugin actions with this machine's builds, one row per server
  plugin with a source (name, "<repo> <release>", and "Same build", "Not
  installed" or "Other build"), an outline "Install on this machine" that
  installs the missing or different ones on the desktop's own Runner from the
  same repository and release, and a count of plugins placed on the server
  by hand.
- Empty: the folder, then "Plugin builds placed in this folder are loaded."
- States: "Connecting…", "Loading plugins…", "Loading…" / "Installing…" /
  "Removing…" on the busy button, "Reading this machine…", the `Unreachable`
  band, and a red line for any failed read, install, remove or reveal,
  in the server's words when it sent some.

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
letter; `ai-profiles` adds the Profiles page with a person mark under chat's), tab titles (`usePageTitle`), shortcuts (`useShortcuts`), quit
blockers (`quitBlockers`).

The desktop app's browser sign-in command (`app/src-tauri/src/sign_in_return.rs`):
`sign_in_open_browser` takes an HTTPS `url` and opens it in the system
browser; the Windows opener is unverified. Every installed plugin's code in the
main window can use it to open an HTTPS sign-in page.

## What it adds to others

Nothing inside plugin parts. It frames them: the stage is `surface-stage`
with radius 12 on the window tone, 8 px from the window's right and bottom
edges (4 px when the panel is open), ringed with `inset-ring-edge-soft`.

### Tones and hairlines

The dark ladder (Paper `Flow · Contrast + agent picker (proposal)`, Tokens):
window `#070707`, stage `#131313`, tray `#1A1A1A`, card `#222222`, band
`#2A2A2A`, lifted `#353535` (chip `#262626`, between card and band). Each step
is 1.07 to 1.11 against the one below, so neighbouring tones read apart on
their own. Text: ink `#EDEDED`, ink-2 `#B8B8B8`, ink-3 `#969696` (4.85 on band).

Edges are one inset ring of translucent ink, so a token fits every tone:

| Token         | Ink | Used for                                              |
| ------------- | --- | ----------------------------------------------------- |
| `edge-soft`   | 7%  | a resting surface: stage, panel, tray, card, composer |
| `edge`        | 12% | a floating surface, an input, a divider between rows  |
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
- Footer (`h-8`): the active view's `Region.Footer` controls sit on the left.
  Unsaved changes and connection status stay on the right, even with no controls.
  Check every page's bottom spacing,
  including chat's composer (`pb-4`).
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
