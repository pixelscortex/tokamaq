# CI and unsigned release

All CI runs in GitHub Actions, on Depot's runners by default. To move a platform to
other runners without a code change, set the repository variable `RUNNER_LINUX`,
`RUNNER_LINUX_ARM`, `RUNNER_MAC` or `RUNNER_WINDOWS` to a runner label (for example
`ubuntu-24.04`); delete the variable to return to Depot. `.github/workflows/ci.yml` runs
two fast jobs on every PR, `lint` and `typescript`. The `rust` job is started by hand only for now
(Actions → CI → Run workflow). `.ci/check.sh` holds their commands:

- `lint`: formatting and lint for TypeScript and both Rust builds (Clippy, warnings denied),
  plus a privacy scan of repository text files.
- `typescript`: type checks, compiler and fixture tests, window component tests, and the web build.
- `rust`: Builds the Runner in `target` and the cloud Server in `target/cloud`.
  They share only Cargo's intermediate cache. CI checks that each forbidden
  symbol pattern finds a match in the Runner build and none in the cloud
  build, then runs the [test matrix](../packages/server/tests/README.md).

Playwright runs locally. To run the full Rust workspace, headless end-to-end tests,
or the browser suite:
`cargo test --workspace`, `proto run bun -- e2e/run.ts`, and
`proto run bun -- run e2e:browser` (see `e2e/README.md`).

Ready pull requests and pushes to `main` run lint and TypeScript checks on Linux.
Pushes to `dev` also build the Windows x64 installer and Apple silicon app,
and run the Windows Runner smoke tests. Once both builds, lint and TypeScript
pass, CI publishes both downloads together as an unsigned GitHub pre-release:
`desktop-v0.1.0-dev.N`, using the next free number. A newer dev push can
supersede an unfinished build. No other branch publishes a desktop release.

For manual builds use **Actions → CI → Run workflow**. Leave the number blank for
workflow artifacts, or choose an unused `desktop_dev_number` on `dev` to publish.
Select `windows_runtime_only` to run just the Windows build and tests.
The separate Windows live check against the team server stays manual.
Run `moon run workspace:ci-rust` locally before changing Rust code.

Run `bash .ci/release-macos.sh` on macOS arm64 for a manual local release, or
manually dispatch the **Unsigned macOS release** workflow. The Tauri hook builds
the Runner and plugin host before bundling. The script then builds the
cloud Server and actions-only host for the standalone archive. Outputs are
`.ci-results/macos-arm64/Tokamaq.app`, `Tokamaq-macos-arm64.zip`, the standalone
`server-macos-arm64.tar.gz`, and `SHA256SUMS.txt`. The zip preserves macOS bundle
metadata. Actions artifacts wrap the directory for download; use the inner zip
to distribute the app. This separate workflow does not publish a release.

`MACOS_SIGNING_IDENTITY` and `MACOS_NOTARIZATION_PROFILE` (also named workflow
inputs) reserve the future signing identity/keychain profile configuration.
Leave both empty; nonempty values currently fail instead of suggesting that the
artifact is signed. No secrets are required. Running the CI workflow by hand on `main` still
produces standalone server archives for x64 and arm64 as download artifacts.
The former nightly publishing helper remains available for existing server
release consumers, but these workflows do not invoke it.

## Windows desktop

`desktop-windows` builds an unsigned x64 NSIS installer on `RUNNER_WINDOWS`
(default `depot-windows-2025`). It bundles the Runner and plugin host, and verifies
that Windows stops the complete process tree on cancellation. The integration
test attaches a desktop Runner to a shared Server, checks and starts a fake
agent installed as an npm-style shim under a disposable `%APPDATA%\npm`, checks
argument forwarding through a plain batch file, copies and updates a Git
checkout, and cancels a caller action with a live descendant. The job uploads
the installer. It uses the runner's logical CPU
count for `CARGO_BUILD_JOBS` and `RAYON_NUM_THREADS`. Depot documents this runner
as 2 CPUs and 8 GB of memory.

On Windows, install agents with their usual installers or with `npm install -g`.
The Runner combines its inherited PATH with current machine and user PATH
entries from the registry and checks `%APPDATA%\npm` as a fallback. The same
lookup finds agents for the picker and for turns, and runs npm installs in place.

Tool and dependency downloads use Actions caches. A separate Windows-only
Actions cache stores `target/release`, excluding installer bundles and incremental
files. This reuses compiled dependencies, build scripts, proc macros and linking
outputs; Cargo still checks whether inputs changed. The key includes the x64
MSVC target, architecture, pinned toolchain files, Cargo lockfile/manifests and
Cargo configuration, with a commit suffix. A matching prefix restores the latest
compatible build after a source change. CI saves the compiled output before
the integration test, even if a binary fails to build. Exact hits do not upload
again. Depot backs these Actions caches
and controls their retention and storage limits at the organization level.

The cache also records hashes and timestamps for tracked inputs. Before building,
`.ci/windows-cache-inputs.mjs` restores a timestamp only if the file's SHA-256
matches the saved input, so Cargo can reuse unchanged workspace crates after a
fresh checkout. Changed or new files get fresh timestamps to invalidate stale
outputs. Generated plugin/frontend resources are rebuilt normally.

Windows does not use sccache. The earlier validation explicitly enabled its GHA
backend (`SCCACHE_GHA_ENABLED=true`), which reported `ReadOnly`, zero cache writes
and 263 write errors. This was not the WebDAV backend described in Depot's
sccache documentation. A diagnostic reproduced its startup failure:
`ghac returns invalid signed url that sas is missing`. sccache's GHA client
expects an Azure SAS upload URL, which Depot's cache proxy did not return;
sccache therefore disabled writes. The pinned Actions cache client successfully
saves/restores archives through that proxy. Caching Cargo's release directory also covers the Rust
binaries and proc macros that sccache reported as non-cacheable. Linux/macOS
retain their existing sccache configuration.

Runner and cache documentation: [Windows runner sizes](https://depot.dev/docs/github-actions/runner-types#windows-runners),
[Depot Actions cache](https://depot.dev/docs/cache/integrations/github-actions),
[Depot sccache configuration](https://depot.dev/docs/cache/integrations/sccache).

Download **desktop-windows-x64** from the CI run's Artifacts section (or use
`gh run download <run-id> -n desktop-windows-x64`). Extract the artifact and run
`Tokamaq_0.1.0_x64-setup.exe` on Windows x64. The artifact expires after seven days.
The installer is unsigned; Windows may require accepting its unknown-publisher
prompt. No signing secrets are required.

The `desktop-windows` job exercises the Windows binaries directly. It does not
install the app or open the desktop UI.

**Windows install check** (Actions → Windows install check → Run workflow) does
that for a published pre-release. Enter its tag, for example
`desktop-v0.1.0-dev.4`, or the number of a CI run in `run_id` to install that
run's `desktop-windows-x64` artifact before it is released.
`.ci/windows-install-check.ps1` installs the app
silently, opens it, and checks that the window appears, the app starts its
Runner without a console window, and the Runner publishes `runner.json`. It
presses Maximize, Minimize and Close in the top strip and checks the window
follows and Close quits. It then opens the app again, ends only the app, checks
that the Runner stops with it, and uninstalls. A
screenshot of the desktop is uploaded as `windows-install-evidence`. The check
is manual only and takes a few minutes; it builds nothing. The `runner` input
takes any Windows runner label.

On a Windows PC, install and open the bundle, then switch servers. No terminal
should appear. Check local server authentication, persistence and upgrade
behavior. The app contains its Runner in a Job Object. The host uses graceful
HTTP server shutdown; its Unix SIGTERM fallback is not available on Windows.
Token files rely on inherited Windows profile ACLs rather than Unix mode bits.

## npm development releases

In Actions, run **Publish npm development packages**. It packs `sdk`, `ui`,
`build` and `runtime` at one shared version, one more than the version npm
serves under the `dev` tag (`0.1.0-dev.1` at first), and checks each tarball
with publint. With **dry_run** on, it stops there and uploads the tarballs.
With it off, it publishes them under the `dev` tag and creates a GitHub
prerelease `v<version>`.

If a release stops halfway, run it again. The next run publishes a complete
new version, and the half-published one stays unused.

The owner must publish each package once by hand. Enable two-factor sign-in on
your npm account and run `npm login`. From a dry-run download, run
`npm publish <tarball> --tag dev --access public` for sdk, ui, build, then runtime.

On npmjs.com, set up a trusted publisher on each package. Select GitHub Actions,
organisation `pixelscortex`, repository `tokamaq`, workflow file
`publish-dev.yml`, and allow `npm publish`. Publish the next development
version from Actions within two days, or the trusted publisher expires.

## Windows live check

Dispatch **Windows live check** with the Windows runner
label and a desktop release tag (default `desktop-v0.1.0-dev.4`). It uses the
published Runner and plugin host. To test a Windows fix before a release, enter
the run ID of a manual **CI** run with `windows_runtime_only` selected. That
run supplies the Windows installer. The workflow installs the team server's
matching plugin builds on the local Runner, runs Codex through member A's ChatGPT
subscription profile, and verifies the edited file and the reply.

Set `TOKAMAQ_LIVE_ORIGIN`, `TOKAMAQ_LIVE_MEMBER_A`, `TOKAMAQ_LIVE_MEMBER_B`,
and `TOKAMAQ_LIVE_PASSWORD` as repository secrets. Both test members use the
same password. Member A must already have an enabled ChatGPT subscription
profile selected. If the stored `TOKAMAQ_LIVE_MEMBER_B` secret is the
profile holder, select `swap_member_secrets` to run that member on Windows.
The check signs in once, deletes its thread and revokes its test
device on exit when the server is available.

The Git remote only supplies the starting commit. A separate job pushes an
orphan commit with one fixture file to `live-check/<run>-<attempt>` using the
short-lived Actions token. The live job needs no Git write access, and an exit
job deletes the starting ref. If a
run is force-cancelled, check for leftover items named for its run. Start a
fresh dispatch for another attempt so it gets a new fixture and test device.

The published Windows installer from `desktop-v0.1.0-dev.4` rejects
`basic-auth` because its built-in declaration was hashed with CRLF line endings.
That tag requires a CI installer run with the LF fix. A later Windows release
can run without the CI artifact.
