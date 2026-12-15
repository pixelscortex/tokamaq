#!/usr/bin/env bash
set -euo pipefail
# Fast checks plus offline host and runtime integration suites.
check_cloud_graph() {
  local graph
  graph=$(cargo tree --locked --no-default-features -p server -p tokamaq-plugin-host \
    -e normal,build --prefix none --format '{p} [{f}]')
  if grep -E '^(server|tokamaq-worker|tokamaq-plugin-host) .*\[.*local-runtime|^(tokamaq-runner|tokamaq-app|llrt_fetch) v' <<<"$graph"; then
    echo "The cloud binaries must build without the local runtime" >&2
    exit 1
  fi
  echo "Cloud dependency graph excludes the local runtime"
}

check_local_symbols() {
  local build=$1
  shift
  nm -C "$@" | awk -v build="$build" '
    BEGIN {
      count = split("fs modules programs protocol runtime timers", modules)
      for (i = 1; i <= count; i++) patterns[i] = "tokamaq_plugin_host::" modules[i] "::"
      patterns[++count] = "tokamaq_worker::runner::"
      # Match method definitions in v0 and legacy mangling, not their closures.
      patterns[++count] = "tokamaq_worker::Process>?::launch_plugin$"
      patterns[++count] = "tokamaq_plugin_host::local_plugin::run"
      patterns[++count] = "tokamaq_runner::local::quickjs::Host>?::peer$"
      patterns[++count] = "tokamaq_runner::local::quickjs::Host>?::stop_programs$"
      patterns[++count] = "tokamaq_plugin_host::protocol::native_control$"
      patterns[++count] = "tokamaq_worker::Process>?::launch_runner$"
    }
    /tokamaq_plugin_host::action_process::run/ { action_host = 1 }
    /server::host::action_process::/ { action_launcher = 1 }
    {
      for (i = 1; i <= count; i++) if ($0 ~ patterns[i]) seen[i] = 1
    }
    END {
      for (i = 1; i <= count; i++) {
        if (build == "cloud" && seen[i]) {
          print "Local runtime symbol in cloud build: " patterns[i]
          failed = 1
        }
        if (build == "runner" && !seen[i]) {
          print "Missing Runner control symbol: " patterns[i]
          failed = 1
        }
      }
      if (build == "cloud" && (!action_host || !action_launcher)) {
        print "Cloud symbol check requires both unstripped action binaries"
        failed = 1
      }
      exit failed
    }
  '
}

check_channel_bundle() {
  local build=$1 binary=$2
  # The channel is JavaScript inside the host, so nm cannot see it.
  LC_ALL=C strings "$binary" | awk -v build="$build" '
    /local\.contract\.peer/ { found = 1 }
    END {
      if (build == "runner" && !found) {
        print "Missing Runner control for the embedded local contract channel"
        exit 1
      }
      if (build == "cloud" && found) {
        print "Embedded local contract channel in cloud plugin host"
        exit 1
      }
    }
  '
}

case "$1" in
  lint)
    # Every tracked text file: no login, home folder or TOKAMAQ_PRIVATE_WORDS.
    proto run bun -- .ci/privacy-scan.mjs
    moon run workspace:format-check workspace:lint-ts workspace:lint-rust workspace:lint-cloud-rust
    ;;
  ts)
    proto run bun -- run typecheck
    moon run sdk:test build:test runtime:test ui:test app:test app:web-build
    proto run bun -- test ./.ci/*.test.ts
    ;;
  rust)
    runner_target=${CARGO_TARGET_DIR:-$PWD/target}
    [[ "$runner_target" = /* ]] || runner_target="$PWD/$runner_target"
    cloud_target="$runner_target/cloud"
    # Share fingerprinted dependencies, never the runnable binaries.
    export CARGO_BUILD_BUILD_DIR="${CARGO_BUILD_BUILD_DIR:-$runner_target/build-cache}"
    cargo build --locked -p server -p tokamaq-runner -p tokamaq-plugin-host
    runner_debug="$runner_target/debug"
    export TOKAMAQ_TEST_RUNNER_BIN="$runner_debug/tokamaq-runner"
    TOKAMAQ_LOCAL_LOAD_TEST_BIN_DIR="$runner_debug" moon run build:test-local-load
    # Test executables link in the shared cache, away from either real host.
    export TOKAMAQ_PLUGIN_HOST="$runner_debug/tokamaq-plugin-host"
    test "$("$TOKAMAQ_PLUGIN_HOST" --capabilities)" = "actions local"
    check_channel_bundle runner "$TOKAMAQ_PLUGIN_HOST"
    proto run bun -- packages/runner/tests/database.mjs "$runner_debug/tokamaq-runner"
    proto run bun -- packages/runtime/tests/runner-db.mjs "$runner_debug/tokamaq-server" "$runner_debug/tokamaq-runner"

    # Server and host suites are split below; no Tauri bundle is built here.
    cargo test --locked --workspace --lib --exclude tokamaq-worker --exclude server
    cargo test --locked -p tokamaq-db -p tokamaq-worker -p tokamaq-runner
    cargo test --locked -p tokamaq-plugin-host --test protocol --test programs
    cargo test --locked -p tokamaq-plugin-host --bin tokamaq-plugin-host protocol::tests::

    # Exercise Runner routing and artifact reads with the local runtime enabled.
    # Run the shared action suites and cloud routing against the cloud build below.
    cargo test --locked -p server --lib runner_assets_follow_the_build
    echo "Timing Rust integration: Runner"
    time CI=1 cargo test --locked -p server \
      --test caller_actions --test runner_routing --test action_placement --test storage_local \
      --test connected_runner --test desktop_runner --test plugin_machines --test http_actions

    # The lifecycle executable exercises launch_runner; the Runner itself
    # launches plugins, not other Runners.
    lifecycle=$(cargo test --locked -p tokamaq-runner --test lifecycle --no-run --message-format=json |
      proto run bun -- -e '
        for await (const line of console) {
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.reason === "compiler-artifact" && message.target.name === "lifecycle" && message.executable) {
            console.log(message.executable);
          }
        }
      ')
    test -n "$lifecycle"
    check_local_symbols runner "$runner_debug/tokamaq-server" "$runner_debug/tokamaq-runner" \
      "$runner_debug/tokamaq-plugin-host" "$lifecycle"
    echo "Runner provides a positive control for every local runtime symbol pattern"

    check_cloud_graph
    cloud=(--locked --no-default-features --target-dir "$cloud_target")
    cargo build "${cloud[@]}" -p server -p tokamaq-plugin-host
    cloud_debug="$cloud_target/debug"
    test "$("$cloud_debug/tokamaq-plugin-host" --capabilities)" = "actions"
    check_local_symbols cloud "$cloud_debug/tokamaq-server" "$cloud_debug/tokamaq-plugin-host"
    echo "Cloud binaries exclude local runtime symbols"
    check_channel_bundle cloud "$cloud_debug/tokamaq-plugin-host"
    echo "Cloud host excludes the embedded local contract channel"
    cargo test "${cloud[@]}" -p tokamaq-plugin-host --all-targets
    echo "Timing Rust integration: actions-only cloud server"
    time CI=1 TOKAMAQ_TEST_RUNNER_HOST="$TOKAMAQ_PLUGIN_HOST" \
      TOKAMAQ_PLUGIN_HOST="$cloud_debug/tokamaq-plugin-host" \
      cargo test "${cloud[@]}" -p server --lib --bins --tests
    ;;
  cloud-graph) check_cloud_graph ;;
  *) exit 2 ;;
esac
