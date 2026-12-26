# Tokamaq

Tokamaq is a Rust server with TypeScript plugins and a Solid 2 web client in
Tauri 2. Tokamaq draws the shell and loads installed plugin views through the
server. `/kit` holds the UI controls.

On a shared server, caller actions use the matching plugin builds already installed on
each member's computer. Milestone 1 does not download those builds from the server.
Only the creator can rename or delete a thread or run its agent. Other members can post text.

Agents use the sign-in on the member's computer. The client passes through
`SSH_AUTH_SOCK` and `SSH_AGENT_PID` when present, so the agent can use the member's
SSH agent for commands such as `git push`. The Mac app requires macOS 14 or later.

## Run

Install proto, rustup, and your platform's Tauri prerequisites. `.prototools`
pins Bun, Moon, and Rust. From this repository:

```sh
proto run bun -- install --frozen-lockfile
```

Launch the desktop app:

```sh
proto run bun -- run app
```

The app starts the Runner and connects automatically. It loads the builds in its
dev plugins folder. To install plugins, run `./install.sh --dev` from the separate
[tokamaq-plugins repository](https://github.com/pixelscortex/tokamaq-plugins).
See [app/README.md](app/README.md) for browser development and checks.

## Install and update the app

On macOS, double-click **Reinstall Tokamaq.command** in Finder to install
from a trusted checkout. After that, choose **Tokamaq → Rebuild and Reinstall
Tokamaq…** in the macOS menu bar. Confirm the checkout path and leave Terminal
open until the build finishes. It builds the files on disk, including local
edits. It does not pull updates. If you move the checkout, double-click the
launcher in its new location.

You can also run the installer from the repository:

```sh
./install.sh
```

It builds the release app first and stops if the build fails, leaving the
installed app as it was. If Tokamaq is running, it quits it and waits for it
to stop. Then it replaces `/Applications/Tokamaq.app`, moves the old copy to
the Trash, prints the commit it installed, and reopens Tokamaq if it was running. It only replaces the app: the
data folder (`~/Library/Application Support/com.pixelscortex.Tokamaq`) is never
touched, so threads, settings and installed plugins stay the same.

## Packages

`packages/database` shares storage and live queries between the workspace
and Runner. `packages/server` hosts plugin execution. `packages/engine` keeps
QuickJS for server plugins. `packages/runtime` keeps a server-only Rust facade,
server process tooling, and reusable TypeScript catalog/reload logic.
`packages/sdk` supplies the portable protocol and Solid 2 DOM integrations.
`packages/build` builds server plugin artifacts. `packages/ui` is a placeholder
for web primitives and tokens. `wiki` contains the docs and design rules.

The compiler emits DOM ESM plugin UI and the web host loads it through
revision-pinned server URLs.

## Checks

```sh
proto run bun -- run check
proto run bun -- run typecheck
proto run bun -- run test
proto run bun -- run e2e
moon run app:web-build
proto run bun -- run --cwd app tauri build --no-sign
```

The check pipeline runs Oxfmt, rustfmt, Oxlint, and advisory Clippy.
Type-checking covers the remaining packages, including the wiki.
Server/engine tests and SDK/build/app tests cover the runtime. Run
`proto run bun -- x playwright install --no-shell chromium webkit` once, then
`proto run bun -- run e2e:browser` for production browser tests against a real
disposable server. See [e2e/README.md](e2e/README.md) for adding tests.

Ready pull requests run the Linux TypeScript and lint checks. The manual Rust
job runs the local suites on the Runner and the server suites against the
actions-only cloud build. Both use QuickJS.
Desktop builds are manual. See [.ci/README.md](.ci/README.md) for how to publish a
desktop pre-release or build an unsigned macOS app and standalone Server archive.

## Install the dev build

Open the [releases page](https://github.com/pixelscortex/tokamaq/releases) and take
the newest `desktop-v0.1.0-dev.N` pre-release (the highest N; releases named
`v0.1.0-dev.N` without `desktop-` are the npm packages). On Windows use
`desktop-v0.1.0-dev.7` or later. The downloads are unsigned.

- **Windows (x64):** Download and run `Tokamaq_0.1.0_x64-setup.exe`. If SmartScreen
  appears, verify that the file came from the release above, then choose **More
  info → Run anyway**.
- **macOS (Apple silicon, macOS 14 or later):** Open `Tokamaq-macos-arm64.zip`
  and move `Tokamaq.app` to Applications. If Gatekeeper blocks it, open
  **System Settings → Privacy & Security → Open Anyway** after trying to open
  the app once. Confirm that you want to open it.

After joining a server on the desktop app, open **Settings → Plugins → On this
machine** and choose **Install on this machine**. Agents run a server's plugins
with this computer's own builds, and signing in does not install them. Do the
same again after the server's plugins are updated; the app shows a notice when
this computer's builds no longer match.

To join a server, open the server switcher at the top of the sidebar, choose
**Add server…**, and paste the invite link from your server operator. Follow the
prompts to name and join the server. See [Joining a server](wiki/content/docs/hosting.mdx#joining-a-server).

## Build for a machine or the cloud

Build the **Runner** for the desktop app, real machines and sandboxes. On macOS,
Linux and Windows, ship the full `tokamaq-plugin-host` beside it. Do not run
the Runner in Docker for deployment. The Windows desktop installer includes
both executables.

```sh
cargo build --locked --release -p tokamaq-runner -p tokamaq-plugin-host
```

Build the **Server** for cloud hosts such as Railway or Hetzner. Plugins have
no filesystem or program access on the Server. The Server itself starts only
one kind of plugin child: the action process. It keeps the process launcher
and containment needed to run, inspect, and supervise server actions. Build it in
`target/cloud` so it cannot replace the Runner's binaries. The
[Dockerfile](Dockerfile) ships this pair and keeps the existing entrypoint,
environment, ports and data directory.

```sh
cargo build --locked --release --no-default-features -p server -p tokamaq-plugin-host --target-dir target/cloud
```

Ship the host beside its matching executable, or set
`TOKAMAQ_PLUGIN_HOST` to that host's path. Check with
`tokamaq-plugin-host --capabilities`: the Runner host prints `actions local`
and the Server host prints `actions`. The Runner checks this at startup.
Bun is a developer tool for building plugins and running tests. Installed
artifacts run without it. Rebuild old artifacts that lack QuickJS companions.
See the [plugin process and action process guide](packages/sdk/README.md#plugin-process-and-action-process)
for supported modules, permissions and limits.

## Licence

Tokamaq's own code is under the [MIT licence](LICENSE): use it as you like and
keep the copyright notice. Its dependencies keep their own licences, including
SurrealDB's Business Source License. See
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
