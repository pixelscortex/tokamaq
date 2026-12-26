import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { isTauri } from "@tauri-apps/api/core";
import { Button, Dialog, Icon, icons, StatusIcon } from "@tokamaq/ui";
import { bearerHeaders } from "../host/auth";
import type { Endpoint } from "../host/endpoint";
import {
  availablePlugins,
  installPlugins,
  viewerRole,
  type AvailablePlugin,
  type AvailableRelease,
} from "../host/plugin-releases";
import { assetURL } from "../plugins/adapter";
import type { PluginShell } from "../plugins/views";
import { useShell } from "./context";
import { readInstalled, type InstalledPlugins, type LoadedPlugin } from "./installed";
import { ownPluginEdit } from "./plugin-edits";
import { createPluginSettings } from "./plugin-settings";
import { createInstaller, InstallSection, offerState } from "./plugin-install";
import { RemoveDialog } from "./plugin-outcome";
import { PluginMark, PluginRow, ProblemOnlyRow, type PendingUpdate, type RowProgress } from "./plugin-row";
import { Unreachable } from "./states";

export { type InstalledPlugin, type InstalledPlugins, readInstalled } from "./installed";

const DEFAULT_CATALOG_REPO =
  (import.meta.env.VITE_TOKAMAQ_PLUGINS_REPO as string | undefined)?.trim() || "pixelscortex/tokamaq-plugins";

interface BatchState {
  total: number;
  done: number;
  states: ReadonlyMap<string, RowProgress>;
  errors: ReadonlyMap<string, string>;
}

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
      {(connection) => {
        const settings = createPluginSettings(connection.client, connection.plugins.views);
        return (
          <PluginsList
            settings={settings}
            onOpenSettings={(href) => shell.navigation.openNew(href)}
            endpoint={connection.endpoint}
            plugins={connection.plugins}
            serverName={shell.servers.current().name}
            local={shell.servers.current().kind === "local"}
            canReveal={isTauri() && shell.servers.current().kind === "local"}
          />
        );
      }}
    </Show>
  );
}

function PluginsHeader(props: {
  workspace: string;
  local?: boolean;
  owner: boolean;
  checking: boolean;
  checkedAt?: Date;
  updateCount: number;
  busy: boolean;
  onCheck: () => void;
}): JSX.Element {
  const status = () => {
    if (props.checking) return "Checking…";
    if (!props.checkedAt) return "";
    if (props.updateCount > 0) return "";
    return "Up to date";
  };
  return (
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div class="min-w-0 flex-1">
        <h2 class="text-read font-semibold text-ink">Plugins</h2>
        <p class="mt-1 text-row text-ink-2">
          {props.local
            ? "Installed on this computer."
            : `Installed once for ${props.workspace}. Every computer that connects gets the same set.`}
        </p>
      </div>
      <Show when={props.owner}>
        <div class="flex shrink-0 items-center gap-3">
          <span class="text-label text-ink-3">{status()}</span>
          <Button variant="ghost" size="sm" disabled={props.checking || props.busy} onClick={props.onCheck}>
            Check for updates
          </Button>
        </div>
      </Show>
    </div>
  );
}

function UpdateBar(props: {
  workspace: string;
  pending: PendingUpdate[];
  batch?: BatchState;
  busy: boolean;
  onUpdateAll: () => void;
}): JSX.Element {
  return (
    <div class="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-md surface-tray px-4 py-3 inset-ring inset-ring-edge-soft">
      <Show
        when={props.batch}
        fallback={
          <>
            <div class="min-w-0 flex-1">
              <p class="text-row font-medium text-ink">
                {props.pending.length} {props.pending.length === 1 ? "update ready" : "updates ready"}
              </p>
              <p class="text-label text-ink-3">
                In <span class="text-data">{props.pending[0]?.release}</span> · updating changes them for
                everyone in {props.workspace}
              </p>
            </div>
            <Button variant="primary" disabled={props.busy} onClick={props.onUpdateAll}>
              Update all
            </Button>
          </>
        }
      >
        {(active) => (
          <>
            <div class="min-w-0 flex-1">
              <p class="text-row font-medium text-ink">Updating {props.workspace}…</p>
              <p class="text-label text-ink-3">
                {active().done} of {active().total} complete
              </p>
            </div>
            <div class="flex min-w-16 items-center gap-1" aria-label="Update progress">
              <For each={Array.from({ length: active().total }, (_, i) => i)}>
                {(index) => (
                  <span
                    class={
                      index < active().done
                        ? "h-1 flex-1 rounded-full bg-ink transition-colors duration-200"
                        : index === active().done
                          ? "h-1 flex-1 rounded-full bg-ink-3 motion-safe:animate-pulse"
                          : "h-1 flex-1 rounded-full bg-band"
                    }
                  />
                )}
              </For>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

function InstalledSection(props: {
  list: InstalledPlugins;
  owner: boolean;
  local?: boolean;
  updatesById: ReadonlyMap<string, PendingUpdate>;
  batch?: BatchState;
  expanded?: string;
  busy: boolean;
  settings?: (plugin: string) => string | undefined;
  onOpenSettings?: (href: string) => void;
  onToggle: (key: string) => void;
  onUpdate: (update: PendingUpdate) => void;
  onRemove: (plugin: LoadedPlugin) => void;
}): JSX.Element {
  const heading = createUniqueId();
  const problemOnly = createMemo(() => {
    const keys = new Set(props.list.plugins.map((p) => p.key));
    return [...props.list.problems.entries()].filter(([id]) => !keys.has(id));
  });
  const localRunnerNames = createMemo(() =>
    props.list.plugins
      .filter((p): p is LoadedPlugin => p.state === "loaded" && p.localRunner)
      .map((p) => p.name),
  );
  return (
    <section aria-labelledby={heading} class="mt-6">
      <div class="flex h-6 items-center justify-between gap-2">
        <h3 id={heading} class="text-label text-ink-3">
          Installed
        </h3>
        <span class="text-data text-ink-3">{props.list.plugins.length}</span>
      </div>
      <Show
        when={props.list.plugins.length > 0 || (props.owner && problemOnly().length > 0)}
        fallback={
          <p class="mt-2 text-row text-ink-2">
            No plugins installed yet. Pick from the catalog below or install from GitHub.
          </p>
        }
      >
        <ul
          aria-label="Installed plugins"
          class="mt-2 divide-y divide-edge-soft overflow-hidden rounded-md inset-ring inset-ring-edge-soft"
        >
          <For each={props.list.plugins} keyed={(plugin) => plugin.key}>
            {(plugin) => (
              <PluginRow
                plugin={plugin()}
                problem={props.owner ? props.list.problems.get(plugin().key) : undefined}
                update={props.owner ? props.updatesById.get(plugin().key) : undefined}
                progress={props.batch?.states.get(plugin().key)}
                batchError={props.batch?.errors.get(plugin().key)}
                expanded={props.expanded === plugin().key}
                local={props.local}
                showLaptopBadge={
                  !isTauri() &&
                  (() => {
                    const p = plugin();
                    return p.state === "loaded" && p.localRunner;
                  })()
                }
                busy={props.busy}
                onSettings={(() => {
                  const href = props.settings?.(plugin().key);
                  return href ? () => props.onOpenSettings?.(href) : undefined;
                })()}
                onToggle={() => props.onToggle(plugin().key)}
                onUpdate={props.owner ? props.onUpdate : undefined}
                onRemove={props.owner ? props.onRemove : undefined}
              />
            )}
          </For>
          <Show when={props.owner}>
            <For each={problemOnly()} keyed={([id]) => id}>
              {(entry) => <ProblemOnlyRow id={entry()[0]} problem={entry()[1]} />}
            </For>
          </Show>
        </ul>
      </Show>
      <Show when={!isTauri() && localRunnerNames().length > 0}>
        <p class="mt-3 text-label text-ink-3">
          {localRunnerNames().join(", ")} run on your computer. Open Tokamaq Desktop to use them.
        </p>
      </Show>
    </section>
  );
}

function AvailableSection(props: {
  plugins: AvailablePlugin[];
  batch?: BatchState;
  busy: boolean;
  onInstall: (plugin: AvailablePlugin) => void;
  onOpenGithub: () => void;
}): JSX.Element {
  const heading = createUniqueId();
  return (
    <section aria-labelledby={heading} class="mt-8">
      <div class="flex h-6 items-center justify-between gap-2">
        <h3 id={heading} class="text-label text-ink-3">
          {props.plugins.length > 0 ? "Available · from Tokamaq" : "More plugins"}
        </h3>
        <Button variant="ghost" size="sm" onClick={props.onOpenGithub}>
          Install from GitHub
        </Button>
      </div>
      <Show when={props.plugins.length > 0}>
        <ul
          aria-label="Available plugins"
          class="mt-2 divide-y divide-edge-soft overflow-hidden rounded-md inset-ring inset-ring-edge-soft"
        >
          <For each={props.plugins} keyed={(plugin) => plugin.id}>
            {(plugin) => (
              <li class="flex min-h-12 items-center gap-3 px-4 py-3">
                <PluginMark id={plugin().id} />
                <div class="min-w-0 flex-1">
                  <p class="truncate text-row font-medium text-ink">{plugin().name}</p>
                  <p class="truncate text-label text-ink-3">{plugin().description || plugin().id}</p>
                </div>
                <span class="shrink-0 text-data text-ink-3">{plugin().version}</span>
                <div class="flex min-w-16 shrink-0 justify-end">
                  <Show
                    when={props.batch?.states.get(plugin().id) === "installing"}
                    fallback={
                      <Show
                        when={props.batch?.states.get(plugin().id) === "done"}
                        fallback={
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={props.busy}
                            onClick={() => props.onInstall(plugin())}
                          >
                            Install
                          </Button>
                        }
                      >
                        <Icon path={icons.check} class="text-ink-3" />
                      </Show>
                    }
                  >
                    <StatusIcon status="running" label="Installing" />
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function usePluginCatalog(endpoint: Endpoint, plugins: PluginShell) {
  const [installed, setInstalled] = createSignal<InstalledPlugins>();
  const [problem, setProblem] = createSignal<string>();
  const [owner, setOwner] = createSignal(false);
  const [catalog, setCatalog] = createSignal<{ repo: string; release: AvailableRelease }>();
  const [checking, setChecking] = createSignal(false);
  const [checkedAt, setCheckedAt] = createSignal<Date>();
  const closed = new AbortController();
  onCleanup(() => closed.abort());
  let reads = 0;

  async function read() {
    const current = ++reads;
    try {
      const response = await fetch(assetURL(endpoint, "/plugins"), {
        headers: bearerHeaders(endpoint.token),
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

  const catalogRepo = createMemo(() => {
    const loaded = (installed()?.plugins ?? []).find(
      (p): p is LoadedPlugin => p.state === "loaded" && Boolean(p.source?.repo),
    );
    return loaded?.source?.repo ?? DEFAULT_CATALOG_REPO;
  });

  let checkingNow = false;
  async function checkCatalog(targetRepo = catalogRepo()) {
    if (!targetRepo || checkingNow) return;
    checkingNow = true;
    setChecking(true);
    try {
      const found = await availablePlugins(endpoint, { repo: targetRepo }, closed.signal);
      if (closed.signal.aborted) return;
      if (found.ok) {
        setCatalog({ repo: targetRepo, release: found.value });
        setCheckedAt(new Date());
      }
    } catch {
      // Quiet when offline; manual GitHub install stays available.
    } finally {
      checkingNow = false;
      if (!closed.signal.aborted) setChecking(false);
    }
  }

  let initialChecked = false;
  createEffect(
    () => [owner(), installed(), catalogRepo()] as const,
    ([isOwner, list, repo]) => {
      if (isOwner && list && !initialChecked) {
        initialChecked = true;
        void checkCatalog(repo);
      }
    },
  );
  createEffect(
    () => plugins.loader.metadata(),
    () => void read(),
  );
  void viewerRole(endpoint, closed.signal)
    .then((role) => {
      if (!closed.signal.aborted) setOwner(role === "owner");
    })
    .catch(() => undefined);

  return { installed, problem, owner, catalog, checking, checkedAt, closed, read, checkCatalog };
}

function createBatchRunner(endpoint: Endpoint, signal: AbortSignal, onFinished: () => Promise<void>) {
  const [batch, setBatch] = createSignal<BatchState>();

  async function run(repo: string, release: string, pluginIds: string[]) {
    if (pluginIds.length === 0 || batch()) return;
    const states = new Map<string, RowProgress>(pluginIds.map((id) => [id, "queued"]));
    const errors = new Map<string, string>();
    let done = 0;
    const publish = () =>
      setBatch({ total: pluginIds.length, done, states: new Map(states), errors: new Map(errors) });
    publish();
    try {
      for (const id of pluginIds) {
        if (signal.aborted) return;
        states.set(id, "installing");
        publish();
        try {
          const outcome = await ownPluginEdit(endpoint, { source: { repo, release }, ids: [id] }, () =>
            installPlugins(endpoint, { repo, tag: release, plugins: [id] }, signal),
          );
          if (signal.aborted) return;
          const entry = outcome.results.find((r) => r.id === id);
          if (outcome.ok && (!entry || entry.status !== "failed")) {
            done++;
            states.set(id, "done");
          } else {
            states.set(id, "failed");
            errors.set(id, entry?.reason ?? outcome.error ?? "Install failed.");
          }
        } catch {
          if (signal.aborted) return;
          states.set(id, "failed");
          errors.set(id, "Couldn’t confirm the install.");
        }
        publish();
      }
      await onFinished();
    } finally {
      if (!signal.aborted) setBatch(undefined);
    }
  }

  return { batch, run };
}

/**
 * Single-list workspace plugins screen. Plugins install once on the workspace;
 * desktop Runners automatically download and cache the matching version.
 */
export function PluginsList(props: {
  endpoint: Endpoint;
  plugins: PluginShell;
  serverName?: string;
  local?: boolean;
  canReveal?: boolean;
  /** The page with one plugin's settings, if it has any. */
  settings?: (plugin: string) => string | undefined;
  onOpenSettings?: (href: string) => void;
  thisMachine?: () => Promise<Endpoint>;
}): JSX.Element {
  const state = usePluginCatalog(props.endpoint, props.plugins);
  const [removing, setRemoving] = createSignal<LoadedPlugin>();
  const [expanded, setExpanded] = createSignal<string | undefined>(undefined);
  const [githubOpen, setGithubOpen] = createSignal(false);

  const installer = createInstaller(props.endpoint, () => {
    void state.read();
    if (state.owner()) void state.checkCatalog();
  });
  const runner = createBatchRunner(props.endpoint, state.closed.signal, async () => {
    await state.read();
    await state.checkCatalog();
  });

  const updatesById = createMemo(() => {
    const map = new Map<string, PendingUpdate>();
    const current = state.catalog();
    if (!current) return map;
    for (const plugin of current.release.plugins) {
      if (plugin.installed && !offerState(plugin, current.release.release, current.repo).current) {
        map.set(plugin.id, { plugin, repo: current.repo, release: current.release.release });
      }
    }
    return map;
  });
  const pendingUpdates = createMemo(() => [...updatesById().values()]);
  const availableToInstall = createMemo(() => {
    const current = state.catalog();
    if (!current) return [];
    const have = new Set((state.installed()?.plugins ?? []).map((p) => p.key));
    return current.release.plugins.filter((p) => !have.has(p.id));
  });
  const busy = () => runner.batch() !== undefined || installer.installing();
  const workspace = () => props.serverName || (props.local ? "This Mac" : "this workspace");

  return (
    <section aria-label="Plugins" class="mx-auto w-full max-w-thread px-6 py-8 sm:px-8">
      <PluginsHeader
        workspace={workspace()}
        local={props.local}
        owner={state.owner()}
        checking={state.checking()}
        checkedAt={state.checkedAt()}
        updateCount={pendingUpdates().length}
        busy={busy()}
        onCheck={() => void state.checkCatalog()}
      />
      <Show when={state.problem()}>
        {(message) => (
          <p role="alert" class="mt-4 text-row text-removed">
            {message()}
          </p>
        )}
      </Show>
      <Show when={state.owner() && (runner.batch() || pendingUpdates().length > 0)}>
        <UpdateBar
          workspace={workspace()}
          pending={pendingUpdates()}
          batch={runner.batch()}
          busy={busy()}
          onUpdateAll={() => {
            const list = pendingUpdates();
            if (list.length)
              void runner.run(
                list[0]!.repo,
                list[0]!.release,
                list.map((u) => u.plugin.id),
              );
          }}
        />
      </Show>
      <Show when={state.installed()} fallback={<p class="mt-6 text-row text-ink-3">Loading plugins…</p>}>
        {(list) => (
          <>
            <InstalledSection
              list={list()}
              owner={state.owner()}
              local={props.local}
              updatesById={updatesById()}
              batch={runner.batch()}
              expanded={expanded()}
              busy={busy()}
              settings={props.settings}
              onOpenSettings={props.onOpenSettings}
              onToggle={(key) => setExpanded((cur) => (cur === key ? undefined : key))}
              onUpdate={(u) => void runner.run(u.repo, u.release, [u.plugin.id])}
              onRemove={(p) => setRemoving(p)}
            />
            <Show when={state.owner()}>
              <AvailableSection
                plugins={availableToInstall()}
                batch={runner.batch()}
                busy={busy()}
                onInstall={(plugin) => {
                  const current = state.catalog();
                  if (current) void runner.run(current.repo, current.release.release, [plugin.id]);
                }}
                onOpenGithub={() => setGithubOpen(true)}
              />
            </Show>
          </>
        )}
      </Show>
      <Dialog.Root open={githubOpen()} onOpenChange={setGithubOpen}>
        <Dialog.Backdrop />
        <Dialog.Content class="max-w-read">
          <Dialog.Title>Install from GitHub</Dialog.Title>
          <InstallSection installer={installer} />
          <div class="mt-4 flex justify-end">
            <Dialog.Close variant="ghost">Done</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Root>
      <Show when={removing()}>
        {(target) => (
          <RemoveDialog
            endpoint={props.endpoint}
            plugin={target()}
            close={() => setRemoving(undefined)}
            removed={() => {
              void state.read();
              if (state.owner()) void state.checkCatalog();
            }}
          />
        )}
      </Show>
    </section>
  );
}
