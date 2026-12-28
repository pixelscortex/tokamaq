import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Button, Input, Switch as Toggle } from "@tokamaq/ui";
import type { Endpoint } from "../host/endpoint";
import {
  type AvailablePlugin,
  type AvailableRelease,
  type BatchOutcome,
  availablePlugins,
  installPlugins,
  normalizeRepo,
} from "../host/plugin-releases";
import type { InstalledPlugin } from "./installed";
import { ownPluginEdit } from "./plugin-edits";
import { Outcome } from "./plugin-outcome";

/*
 * The owner's install and update parts of Settings → Plugins: install release builds
 * from a GitHub repository, and check a source repository for a newer release. The
 * routes and their answers are in packages/server/PLUGINS.md; the HTTP calls live in
 * app/src/host/plugin-releases.ts.
 */

/** Whether semver `a` is newer than `b`. Build metadata (`+desktop`) never counts. */
export function isNewer(a: string, b: string): boolean {
  const parse = (version: string) => {
    const [, core = "", pre] = /^([^-+]*)(?:-([^+]*))?/.exec(version) ?? [];
    return { core: core.split("."), pre: pre?.split(".") };
  };
  const compare = (x: string, y: string) => {
    const [xNumber, yNumber] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumber && yNumber) return Number(x) - Number(y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    const order = compare(left.core[i] ?? "0", right.core[i] ?? "0");
    if (order) return order > 0;
  }
  // A release is newer than its own pre-releases.
  if (!left.pre || !right.pre) return !left.pre && right.pre !== undefined;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const order = compare(left.pre[i]!, right.pre[i]!);
    if (order) return order > 0;
  }
  return left.pre.length > right.pre.length;
}

/** An offered build that is newer than the installed one. Older builds are never updates. */
export const isUpdate = (plugin: AvailablePlugin): boolean =>
  plugin.installed !== null && isNewer(plugin.version, plugin.installed.version);

/** How an offered build compares with what the server has. */
export function offerState(
  plugin: AvailablePlugin,
  release: string,
  repo: string,
): { label: string; current: boolean } {
  const installed = plugin.installed;
  if (!installed) return { label: "Not installed", current: false };
  const source = installed.source;
  const sameBuild =
    installed.version === plugin.version &&
    (!source || (source.repo.toLowerCase() === repo.toLowerCase() && source.release === release));
  if (sameBuild) return { label: "Installed", current: true };
  if (installed.version !== plugin.version)
    return { label: `Installed ${installed.version}`, current: false };
  return { label: source ? `Installed from ${source.release}` : "Installed by hand", current: false };
}

/**
 * The install form's state, shared by the form and "Check for updates" so an update
 * check is the same flow with the repository filled in.
 */
export function createInstaller(endpoint: Endpoint, changed: () => void) {
  const [repo, setRepo] = createSignal("");
  const [tag, setTag] = createSignal("");
  const [offer, setOffer] = createSignal<{ repo: string; release: AvailableRelease }>();
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = createSignal(false);
  const [installing, setInstalling] = createSignal(false);
  const [problem, setProblem] = createSignal<string>();
  const [outcome, setOutcome] = createSignal<BatchOutcome>();
  const closed = new AbortController();
  onCleanup(() => closed.abort());

  // Solid applies signal writes on its next flush, so a caller that has just set the
  // fields passes them here instead of having them read back.
  async function load(options: { keepOutcome?: boolean; repo?: string; tag?: string } = {}) {
    const name = normalizeRepo(options.repo ?? repo());
    const wantedTag = (options.tag ?? tag()).trim();
    if (!name) {
      setProblem("Enter a GitHub repository as owner/repo.");
      return;
    }
    setLoading(true);
    setProblem(undefined);
    if (!options.keepOutcome) setOutcome(undefined);
    try {
      const found = await availablePlugins(
        endpoint,
        { repo: name, tag: wantedTag || undefined },
        closed.signal,
      );
      if (closed.signal.aborted) return;
      if (!found.ok) {
        setOffer(undefined);
        setProblem(found.error);
        return;
      }
      setOffer({ repo: name, release: found.value });
      setSelected(
        new Set(
          found.value.plugins.filter((plugin) => !plugin.installed || isUpdate(plugin)).map(({ id }) => id),
        ),
      );
    } catch {
      if (!closed.signal.aborted) setProblem("Couldn’t reach the server to read that repository.");
    } finally {
      if (!closed.signal.aborted) setLoading(false);
    }
  }

  async function install() {
    const current = offer();
    const ids = [...selected()];
    if (!current || ids.length === 0) return;
    setInstalling(true);
    setProblem(undefined);
    setOutcome(undefined);
    try {
      // Install the release that was shown, not whatever "latest" is by now.
      const source = { repo: current.repo, release: current.release.release };
      const result = await ownPluginEdit(endpoint, { source, ids }, () =>
        installPlugins(endpoint, { repo: source.repo, tag: source.release, plugins: ids }, closed.signal),
      );
      if (closed.signal.aborted) return;
      setOutcome(result);
      if (result.ok) {
        changed();
        await load({ keepOutcome: true, repo: current.repo, tag: current.release.release });
      }
    } catch {
      if (!closed.signal.aborted)
        setProblem("Couldn’t confirm the install. Check the installed list before trying again.");
    } finally {
      if (!closed.signal.aborted) setInstalling(false);
    }
  }

  return {
    repo,
    setRepo,
    tag,
    setTag,
    offer,
    selected,
    loading,
    installing,
    problem,
    outcome,
    load,
    install,
    toggle(id: string, on: boolean) {
      const next = new Set(selected());
      if (on) next.add(id);
      else next.delete(id);
      setSelected(next);
    },
    selectAll(on: boolean) {
      setSelected(new Set(on ? (offer()?.release.plugins.map(({ id }) => id) ?? []) : []));
    },
    /** "Check for updates": the source repository, its latest release. */
    check(source: string) {
      setRepo(source);
      setTag("");
      void load({ repo: source, tag: "" });
    },
  };
}

export type Installer = ReturnType<typeof createInstaller>;

/** "Install from GitHub": a repository, an optional tag, then what that release offers. */
export function InstallSection(props: { installer: Installer }): JSX.Element {
  const installer = props.installer;
  const label = createUniqueId();
  const busy = () => installer.loading() || installer.installing();
  const names = createMemo(
    () => new Map(installer.offer()?.release.plugins.map((plugin) => [plugin.id, plugin.name]) ?? []),
  );
  return (
    <section aria-labelledby={label} class="mt-6">
      <h3 id={label} class="flex h-6 items-center text-label text-ink-3">
        Install from GitHub
      </h3>
      <form
        class="mt-1 flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy()) void installer.load();
        }}
      >
        <div class="min-w-0 flex-2">
          <Input
            aria-label="GitHub repository"
            mono
            placeholder="owner/repo"
            value={installer.repo()}
            onInput={(event) => installer.setRepo(event.currentTarget.value)}
            autocomplete="off"
            spellcheck={false}
          />
        </div>
        <div class="min-w-0 flex-1">
          <Input
            aria-label="Release tag"
            mono
            placeholder="Latest release"
            value={installer.tag()}
            onInput={(event) => installer.setTag(event.currentTarget.value)}
            autocomplete="off"
            spellcheck={false}
          />
        </div>
        <Button type="submit" disabled={busy() || !installer.repo().trim()}>
          {installer.loading() ? "Loading…" : "Load"}
        </Button>
      </form>
      <Show when={installer.problem()}>
        {(message) => (
          <p role="alert" class="mt-2 text-row wrap-break-word text-removed">
            {message()}
          </p>
        )}
      </Show>
      <Show when={installer.offer()}>
        {(offer) => (
          <div class="mt-3">
            <div class="flex flex-wrap items-center gap-2">
              <p class="min-w-0 flex-1 text-data wrap-anywhere text-ink-3">
                {offer().repo} {offer().release.release}
              </p>
              <Show when={offer().release.plugins.length > 0}>
                <Button variant="ghost" size="sm" disabled={busy()} onClick={() => installer.selectAll(true)}>
                  Select all
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy()}
                  onClick={() => installer.selectAll(false)}
                >
                  Select none
                </Button>
              </Show>
            </div>
            <Show
              when={offer().release.plugins.length > 0}
              fallback={<p class="py-3 text-row text-ink-2">This release offers no plugins.</p>}
            >
              <ul class="mt-1" aria-label="Plugins in this release">
                <For each={offer().release.plugins}>
                  {(plugin) => {
                    const state = () => offerState(plugin, offer().release.release, offer().repo);
                    const nameId = createUniqueId();
                    return (
                      <li aria-labelledby={nameId} class="flex items-start gap-3 py-3">
                        <Toggle
                          class="mt-1"
                          aria-label={`Select ${plugin.name}`}
                          checked={installer.selected().has(plugin.id)}
                          disabled={busy()}
                          onCheckedChange={(on: boolean) => installer.toggle(plugin.id, on)}
                        />
                        <div class="min-w-0 flex-1">
                          <p class="flex flex-wrap items-baseline gap-x-2 text-row">
                            <span id={nameId} class="wrap-break-word font-medium text-ink">
                              {plugin.name}
                            </span>
                            <span class="text-data text-ink-3">
                              <Show when={plugin.name !== plugin.id}>{plugin.id} </Show>
                              {plugin.version}
                            </span>
                          </p>
                          <Show when={plugin.description}>
                            {(description) => (
                              <p class="mt-1 text-row wrap-break-word text-ink-2">{description()}</p>
                            )}
                          </Show>
                          <Show when={plugin.depends.length > 0}>
                            <p class="mt-1 text-data wrap-anywhere text-ink-3">
                              Needs {plugin.depends.join(", ")}
                            </p>
                          </Show>
                        </div>
                        <span class="shrink-0 text-label text-ink-3">{state().label}</span>
                      </li>
                    );
                  }}
                </For>
              </ul>
              <div class="mt-2 flex flex-wrap items-center justify-end gap-2">
                <p class="text-label text-ink-3">Plugins they need are installed with them.</p>
                <Button
                  variant="primary"
                  disabled={busy() || installer.selected().size === 0}
                  onClick={() => void installer.install()}
                >
                  {installer.installing()
                    ? "Installing…"
                    : `Install ${installer.selected().size} ${installer.selected().size === 1 ? "plugin" : "plugins"}`}
                </Button>
              </div>
            </Show>
          </div>
        )}
      </Show>
      <Show when={installer.outcome()}>
        {(outcome) => <Outcome outcome={outcome()} names={names()} label="Install results" />}
      </Show>
    </section>
  );
}

/** "Updates": one "Check for updates" per repository installed plugins came from. */
export function SourcesSection(props: { plugins: InstalledPlugin[]; installer: Installer }): JSX.Element {
  const label = createUniqueId();
  const sources = createMemo(() => {
    const byRepo = new Map<string, { repo: string; releases: Set<string>; names: string[] }>();
    for (const plugin of props.plugins) {
      if (plugin.state !== "loaded" || !plugin.source) continue;
      const key = plugin.source.repo.toLowerCase();
      const entry = byRepo.get(key) ?? { repo: plugin.source.repo, releases: new Set(), names: [] };
      entry.releases.add(plugin.source.release);
      entry.names.push(plugin.name);
      byRepo.set(key, entry);
    }
    return [...byRepo.values()];
  });
  return (
    <Show when={sources().length > 0}>
      <section aria-labelledby={label} class="mt-6">
        <h3 id={label} class="flex h-6 items-center text-label text-ink-3">
          Updates
        </h3>
        <ul class="mt-1" aria-label="Source repositories">
          <For each={sources()}>
            {(source) => (
              <li class="flex flex-wrap items-center gap-3 py-2">
                <div class="min-w-0 flex-1">
                  <p class="text-data wrap-anywhere text-ink">
                    {source.repo} {[...source.releases].join(", ")}
                  </p>
                  <p class="text-row wrap-break-word text-ink-3">{source.names.join(", ")}</p>
                </div>
                <Button
                  variant="ghost"
                  disabled={props.installer.loading() || props.installer.installing()}
                  onClick={() => props.installer.check(source.repo)}
                >
                  Check for updates
                </Button>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}
