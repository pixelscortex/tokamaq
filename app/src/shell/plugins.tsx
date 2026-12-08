import { createEffect, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button, Icon, icons } from "@tokamaq/ui";
import { bearerHeaders } from "../host/auth";
import { type Endpoint, endpoint as localEndpoint } from "../host/endpoint";
import { viewerRole } from "../host/plugin-releases";
import { assetURL, type PluginProblem } from "../plugins/adapter";
import type { PluginShell } from "../plugins/views";
import { useShell } from "./context";
import { type InstalledPlugin, type InstalledPlugins, type LoadedPlugin, readInstalled } from "./installed";
import { createInstaller, InstallSection, SourcesSection } from "./plugin-install";
import { RemoveDialog } from "./plugin-outcome";
import { formatProblemText } from "./plugin-problem-text";
import { ThisMachineSection } from "./this-machine";
import { shellIcons } from "./icons";
import { Unreachable } from "./states";

export { type InstalledPlugin, type InstalledPlugins, readInstalled } from "./installed";

export function Plugins(): JSX.Element {
  const shell = useShell();
  const connected = () => {
    const connection = shell.session.connection();
    return connection.state === "connected" ? connection : undefined;
  };
  const failure = () => {
    const connection = shell.session.connection();
    return connection.state === "failed" ? connection : undefined;
  };
  return (
    <Show
      when={connected()}
      keyed
      fallback={
        <Show when={failure()} fallback={<p class="px-6 py-8 text-row text-ink-2">Connecting…</p>}>
          {(failed) => <Unreachable reason={failed().reason} needs={failed().needs} />}
        </Show>
      }
    >
      {(connection) => (
        <PluginsList
          endpoint={connection.endpoint}
          plugins={connection.plugins}
          local={shell.servers.current().kind === "local"}
          canReveal={isTauri() && shell.servers.current().kind === "local"}
          // The desktop app on another server also shows this machine's own Runner.
          thisMachine={isTauri() && shell.servers.current().kind !== "local" ? localEndpoint : undefined}
        />
      )}
    </Show>
  );
}

/**
 * The list itself. It reads the catalog on open and again whenever the window's plugin
 * catalog changes (the server's plugin-changed event after a reload), so an install
 * shows up without a restart. The server's owner also gets install, update and remove
 * (plugin-releases.tsx); everyone else sees the same list read-only.
 */
export function PluginsList(props: {
  endpoint: Endpoint;
  plugins: PluginShell;
  /** The connected server is this machine's own Runner. */
  local?: boolean;
  /** Shows "Reveal in Finder" after the folder path. */
  canReveal?: boolean;
  /** This machine's own Runner, when the window is connected to another server. */
  thisMachine?: () => Promise<Endpoint>;
}): JSX.Element {
  const [installed, setInstalled] = createSignal<InstalledPlugins>();
  const [problem, setProblem] = createSignal<string>();
  const [owner, setOwner] = createSignal(false);
  const [removing, setRemoving] = createSignal<LoadedPlugin>();
  const closed = new AbortController();
  onCleanup(() => closed.abort());
  let reads = 0;

  async function read() {
    const current = ++reads;
    try {
      const response = await fetch(assetURL(props.endpoint, "/plugins"), {
        headers: bearerHeaders(props.endpoint.token),
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(10_000)]),
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const next = readInstalled(await response.json());
      if (current !== reads) return;
      setInstalled(next);
      setProblem(undefined);
    } catch {
      if (!closed.signal.aborted && current === reads) setProblem("Couldn’t read the plugin list.");
    }
  }
  // Every plugin-changed event replaces the loader's catalog, so this runs once per reload.
  createEffect(
    () => props.plugins.loader.metadata(),
    () => void read(),
  );
  // Only the owner may install or remove; the server checks again on every request.
  void viewerRole(props.endpoint, closed.signal)
    .then((role) => !closed.signal.aborted && setOwner(role === "owner"))
    .catch(() => undefined);
  // An install or remove reloads the server, which also sends plugin-changed; read now
  // as well so the list never waits on the socket.
  const installer = createInstaller(props.endpoint, () => void read());

  const listLabel = createUniqueId();
  return (
    <section aria-label="Plugins" class="mx-auto w-full max-w-read px-6 py-8 sm:px-8">
      <p class="text-row text-ink-2">Every plugin the server found in its plugins folder.</p>
      <Show when={problem()}>
        {(message) => (
          <p role="alert" class="mt-3 text-row text-removed">
            {message()}
          </p>
        )}
      </Show>
      <Show when={installed()} fallback={<p class="mt-4 text-row text-ink-3">Loading plugins…</p>}>
        {(list) => (
          <>
            <FolderSection folder={list().folder} canReveal={!!props.canReveal} onProblem={setProblem} />
            <section aria-labelledby={listLabel} class="mt-6">
              <h3 id={listLabel} class="flex h-6 items-center text-label text-ink-3">
                Installed
              </h3>
              <Show
                when={list().plugins.length > 0 || (owner() && list().problems.size > 0)}
                fallback={
                  <p class="py-3 text-row text-ink-2">Plugin builds placed in this folder are loaded.</p>
                }
              >
                <ul class="mt-1" aria-label="Installed plugins">
                  <For each={list().plugins} keyed={(plugin) => plugin.key}>
                    {(plugin) => (
                      <PluginRow
                        plugin={plugin()}
                        problem={owner() ? list().problems.get(plugin().key) : undefined}
                        onRemove={owner() && plugin().state === "loaded" ? setRemoving : undefined}
                      />
                    )}
                  </For>
                  <Show when={owner()}>
                    <For
                      each={[...list().problems.keys()].filter(
                        (id) => !list().plugins.some((p) => p.key === id),
                      )}
                    >
                      {(id) => <ProblemOnlyRow id={id} problem={list().problems.get(id)!} />}
                    </For>
                  </Show>
                </ul>
              </Show>
            </section>
            <Show when={owner()}>
              <SourcesSection plugins={list().plugins} installer={installer} />
              <InstallSection installer={installer} />
            </Show>
            <Show when={!props.local && props.thisMachine}>
              {(local) => <ThisMachineSection serverPlugins={list().plugins} local={local()} />}
            </Show>
          </>
        )}
      </Show>
      <Show when={removing()} keyed>
        {(plugin) => (
          <RemoveDialog
            endpoint={props.endpoint}
            plugin={plugin}
            close={() => setRemoving(undefined)}
            removed={() => void read()}
          />
        )}
      </Show>
    </section>
  );
}

/** The plugins folder's path, with "Reveal in Finder" for the Runner on this Mac in the desktop app. */
function FolderSection(props: {
  folder: string;
  canReveal: boolean;
  onProblem: (message: string) => void;
}): JSX.Element {
  const label = createUniqueId();
  async function reveal() {
    try {
      await invoke("reveal_plugins_folder");
    } catch {
      props.onProblem("Couldn’t open the plugins folder.");
    }
  }
  return (
    <section aria-labelledby={label} class="mt-6">
      <h3 id={label} class="flex h-6 items-center text-label text-ink-3">
        Plugins folder
      </h3>
      <div class="flex flex-wrap items-center gap-3 py-1">
        <p class="min-w-0 flex-1 text-data wrap-anywhere text-ink" aria-label="Plugins folder path">
          {props.folder}
        </p>
        <Show when={props.canReveal}>
          <Button variant="ghost" onClick={() => void reveal()}>
            Reveal in Finder
          </Button>
        </Show>
      </div>
    </section>
  );
}

function PluginRow(props: {
  plugin: InstalledPlugin;
  problem?: PluginProblem;
  onRemove?: (plugin: LoadedPlugin) => void;
}): JSX.Element {
  const nameId = createUniqueId();
  const loaded = () => (props.plugin.state === "loaded" ? props.plugin : undefined);
  const failed = () => (props.plugin.state === "failed" ? props.plugin : undefined);
  return (
    <li aria-labelledby={nameId} class="flex items-start gap-3 py-3">
      <Icon
        path={failed() ? icons.failed : shellIcons.plug}
        class={failed() ? "mt-1 shrink-0 text-removed" : "mt-1 shrink-0 text-ink-3"}
      />
      <div class="min-w-0 flex-1">
        <p class="flex flex-wrap items-baseline gap-x-2 text-row">
          <span id={nameId} class="wrap-break-word font-medium text-ink">
            {loaded()?.name ?? props.plugin.key}
          </span>
          <Show when={loaded()}>
            {(plugin) => (
              <span class="text-data text-ink-3">
                {/* The id is the title when the plugin has no name; say it once. */}
                <Show when={plugin().name !== plugin().id}>{plugin().id} </Show>
                {plugin().version}
              </span>
            )}
          </Show>
        </p>
        <Show when={failed()}>
          {(plugin) => <p class="mt-1 text-row wrap-break-word text-ink-2">{plugin().reason}</p>}
        </Show>
        <p class="mt-1 text-data wrap-anywhere text-ink-3">{props.plugin.folder}</p>
        <Show when={loaded()?.source}>
          {(source) => (
            <p class="mt-1 text-data wrap-anywhere text-ink-3">
              From {source().repo} {source().release}
            </p>
          )}
        </Show>
        <Show when={props.problem}>{(problem) => <ProblemDetails problem={problem()} />}</Show>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <span class={failed() ? "text-label text-removed" : "text-label text-ink-3"}>
          {failed() ? "Failed" : "Loaded"}
        </span>
        <Show when={props.onRemove && loaded()}>
          {(plugin) => (
            <Button variant="ghost" size="sm" onClick={() => props.onRemove?.(plugin())}>
              Remove
            </Button>
          )}
        </Show>
      </div>
    </li>
  );
}

function ProblemOnlyRow(props: { id: string; problem: PluginProblem }): JSX.Element {
  const nameId = createUniqueId();
  return (
    <li aria-labelledby={nameId} class="flex items-start gap-3 py-3">
      <Icon path={shellIcons.plug} class="mt-1 shrink-0 text-ink-3" />
      <div class="min-w-0 flex-1">
        <p id={nameId} class="text-row wrap-break-word font-medium text-ink">
          {props.id}
        </p>
        <ProblemDetails problem={props.problem} />
      </div>
    </li>
  );
}

const problemTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function ProblemDetails(props: { problem: PluginProblem }): JSX.Element {
  const label = createUniqueId();
  const date = () => new Date(props.problem.at);
  return (
    <>
      <p id={label} class="mt-2 text-label text-ink-2">
        {props.problem.phase === "build" ? "Last build failed" : "Last load failed"} ·{" "}
        <time datetime={date().toISOString()}>{problemTime.format(date())}</time>
      </p>
      <pre
        role="region"
        aria-labelledby={label}
        tabindex={0}
        class="mt-1 max-h-16 overflow-auto rounded-sm bg-hover p-2 text-data whitespace-pre-wrap wrap-anywhere text-ink select-text focus-ring"
      >
        {formatProblemText(props.problem.message)}
      </pre>
      <Show when={props.problem.truncated}>
        <p class="mt-1 text-label text-ink-3">
          Output was cut. The full text is in the terminal where the command ran.
        </p>
      </Show>
    </>
  );
}
