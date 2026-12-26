import { createSignal, createUniqueId, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Button, Collapsible, Icon, icons, StatusIcon, Tooltip } from "@tokamaq/ui";
import type { AvailablePlugin } from "../host/plugin-releases";
import type { PluginProblem } from "../plugins/adapter";
import { shellIcons } from "./icons";
import type { InstalledPlugin, LoadedPlugin } from "./installed";
import { formatProblemText } from "./plugin-problem-text";

export type RowProgress = "queued" | "installing" | "done" | "failed";

export interface PendingUpdate {
  plugin: AvailablePlugin;
  repo: string;
  release: string;
}

const problemTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function markFor(id: string): string {
  switch (id) {
    case "chat":
      return shellIcons.chatNew;
    case "code":
    case "code-sync":
      return shellIcons.view;
    case "ai":
    case "claude":
    case "codex":
    case "antigravity":
      return shellIcons.apps;
    case "mcp":
      return shellIcons.plug;
    default:
      return shellIcons.plug;
  }
}

function CopyButton(props: { text: string; label: string }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }
  return (
    <Button variant="ghost" size="sm" onClick={() => void copy()}>
      {copied() ? "Copied" : props.label}
    </Button>
  );
}

export function PluginMark(props: { id: string; failed?: boolean }): JSX.Element {
  return (
    <span
      class={
        props.failed
          ? "flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-removed-tint text-removed"
          : "flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-card text-ink-3"
      }
    >
      <Icon path={props.failed ? icons.failed : markFor(props.id)} size={16} />
    </span>
  );
}

export function ProblemDetails(props: { problem: PluginProblem }): JSX.Element {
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

export function ProblemOnlyRow(props: { id: string; problem: PluginProblem }): JSX.Element {
  const nameId = createUniqueId();
  return (
    <li aria-labelledby={nameId} class="px-4 py-3">
      <div class="flex items-start gap-3">
        <PluginMark id={props.id} failed />
        <div class="min-w-0 flex-1">
          <p id={nameId} class="text-row font-medium text-ink">
            {props.id}
          </p>
          <ProblemDetails problem={props.problem} />
        </div>
      </div>
    </li>
  );
}

function RowActions(props: {
  progress?: RowProgress;
  expanded: boolean;
  loaded?: LoadedPlugin;
  update?: PendingUpdate;
  busy: boolean;
  onUpdate?: (update: PendingUpdate) => void;
  onRemove?: (plugin: LoadedPlugin) => void;
}): JSX.Element {
  return (
    <div class="flex min-w-16 shrink-0 items-center justify-end">
      <Show
        when={props.progress === "installing"}
        fallback={
          <Show
            when={props.progress === "done"}
            fallback={
              <Show
                when={props.expanded && props.onRemove ? props.loaded : undefined}
                fallback={
                  <Show when={props.onUpdate ? props.update : undefined}>
                    {(u) => (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={props.busy}
                        onClick={() => props.onUpdate?.(u())}
                      >
                        Update
                      </Button>
                    )}
                  </Show>
                }
              >
                {(plugin) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={props.busy}
                    onClick={() => props.onRemove?.(plugin())}
                  >
                    Remove
                  </Button>
                )}
              </Show>
            }
          >
            <Icon path={icons.check} class="text-ink-3" />
          </Show>
        }
      >
        <StatusIcon status="running" label="Installing" />
      </Show>
    </div>
  );
}

function ErrorDetailsBanner(props: {
  errText: string;
  update?: PendingUpdate;
  busy: boolean;
  onUpdate?: (update: PendingUpdate) => void;
}): JSX.Element {
  const [techOpen, setTechOpen] = createSignal(false);
  return (
    <div class="mb-3 rounded-sm bg-removed-tint px-3 py-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-row text-ink">This plugin failed to load cleanly.</p>
        <div class="flex items-center gap-2">
          <Show when={props.onUpdate ? props.update : undefined}>
            {(u) => (
              <Button variant="outline" size="sm" disabled={props.busy} onClick={() => props.onUpdate?.(u())}>
                Try again
              </Button>
            )}
          </Show>
          <CopyButton text={props.errText} label="Copy" />
        </div>
      </div>
      <Collapsible.Root open={techOpen()} onOpenChange={setTechOpen} class="mt-2">
        <Collapsible.Trigger variant="quiet">Technical details</Collapsible.Trigger>
        <Collapsible.Panel>
          <pre class="mt-2 max-h-16 overflow-auto rounded-sm bg-stage p-2 text-data whitespace-pre-wrap wrap-anywhere text-ink select-text">
            {props.errText}
          </pre>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}

function RowMetadata(props: {
  plugin: InstalledPlugin;
  loaded?: LoadedPlugin;
  local?: boolean;
}): JSX.Element {
  return (
    <dl class="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <Show when={props.loaded?.source}>
        {(source) => (
          <div>
            <dt class="text-ink-3">Source</dt>
            <dd class="mt-1 flex flex-wrap items-center gap-2 text-data text-ink">
              <span>
                {source().repo} · {source().release}
              </span>
              <a
                href={`https://github.com/${source().repo}/releases/tag/${encodeURIComponent(source().release)}`}
                target="_blank"
                rel="noreferrer"
                class="link"
              >
                Open on GitHub
              </a>
            </dd>
          </div>
        )}
      </Show>
      <div>
        <dt class="text-ink-3">{props.local ? "Folder" : "Bundle"}</dt>
        <dd class="mt-1 flex flex-wrap items-center gap-2 text-data text-ink">
          <Show
            when={!props.local && props.loaded?.bundleHash}
            fallback={<span class="wrap-anywhere">{props.plugin.folder}</span>}
          >
            {(hash) => (
              <>
                <span>{hash().slice(0, 12)} · in workspace storage</span>
                <CopyButton text={hash()} label="Copy hash" />
              </>
            )}
          </Show>
          <Show when={props.local}>
            <CopyButton text={props.plugin.folder} label="Copy path" />
          </Show>
        </dd>
      </div>
      <Show when={(props.loaded?.depends.length ?? 0) > 0}>
        <div>
          <dt class="text-ink-3">Needs</dt>
          <dd class="mt-1 text-data text-ink">{props.loaded!.depends.join(", ")}</dd>
        </div>
      </Show>
    </dl>
  );
}

function rowSubtitle(plugin: InstalledPlugin, progress?: RowProgress, batchError?: string): string {
  if (progress === "installing") return "Installing…";
  if (progress === "queued") return "Up next";
  if (batchError) return "Couldn’t update — open for details";
  if (plugin.state === "failed") return "Didn’t load — open for details";
  return plugin.description || plugin.key;
}

function RowTitle(props: {
  nameId: string;
  plugin: InstalledPlugin;
  loaded?: LoadedPlugin;
  showLaptopBadge: boolean;
  hasProblem: boolean;
}): JSX.Element {
  return (
    <div class="flex items-center gap-2">
      <span id={props.nameId} class="truncate text-row font-medium text-ink">
        {props.loaded?.name ?? props.plugin.key}
      </span>
      <Show when={props.showLaptopBadge}>
        <Tooltip.Root>
          <Tooltip.Trigger aria-label="Runs on your computer" class="inline-flex items-center">
            <Icon path={shellIcons.computer} size={14} />
          </Tooltip.Trigger>
          <Tooltip.Content>Runs on your computer — open Tokamaq Desktop to use</Tooltip.Content>
        </Tooltip.Root>
      </Show>
      <Show when={props.loaded && props.hasProblem}>
        <span class="text-label text-ink-3">Loaded</span>
      </Show>
    </div>
  );
}

export function PluginRow(props: {
  plugin: InstalledPlugin;
  problem?: PluginProblem;
  update?: PendingUpdate;
  progress?: RowProgress;
  batchError?: string;
  expanded: boolean;
  local?: boolean;
  showLaptopBadge: boolean;
  busy: boolean;
  onToggle: () => void;
  onSettings?: () => void;
  onUpdate?: (update: PendingUpdate) => void;
  onRemove?: (plugin: LoadedPlugin) => void;
}): JSX.Element {
  const nameId = createUniqueId();
  const loaded = () => (props.plugin.state === "loaded" ? props.plugin : undefined);
  const rawError = () =>
    props.batchError ?? (props.plugin.state === "failed" ? props.plugin.reason : undefined);
  const hasError = () => Boolean(rawError() || props.problem);

  return (
    <li aria-labelledby={nameId} class={props.expanded ? "bg-tray" : undefined}>
      <div class="flex min-h-12 items-center gap-3 px-4 py-3">
        <PluginMark id={props.plugin.key} failed={hasError()} />
        <div class="min-w-0 flex-1">
          <RowTitle
            nameId={nameId}
            plugin={props.plugin}
            loaded={loaded()}
            showLaptopBadge={props.showLaptopBadge}
            hasProblem={Boolean(props.problem)}
          />
          <p class={hasError() ? "truncate text-label text-removed" : "truncate text-label text-ink-3"}>
            {rowSubtitle(props.plugin, props.progress, props.batchError)}
          </p>
        </div>
        <Show when={loaded()}>
          {(plugin) => (
            <span class="shrink-0 text-data text-ink-3">
              <Show when={props.update} fallback={plugin().version}>
                {(u) => (
                  <>
                    {plugin().version} <span class="text-ink-2">→ {u().plugin.version}</span>
                  </>
                )}
              </Show>
            </span>
          )}
        </Show>
        <Show when={loaded() && props.onSettings}>
          <Button variant="ghost" size="sm" onClick={() => props.onSettings?.()}>
            <span aria-hidden="true">Settings</span>
            <span class="sr-only">{`${loaded()?.name ?? props.plugin.key} settings`}</span>
          </Button>
        </Show>
        <RowActions
          progress={props.progress}
          expanded={props.expanded}
          loaded={loaded()}
          update={props.update}
          busy={props.busy}
          onUpdate={props.onUpdate}
          onRemove={props.onRemove}
        />
        <Button
          variant="ghost"
          size="sm"
          icon={icons.chevronDown}
          label={props.expanded ? "Hide details" : "Show details"}
          class={props.expanded ? "rotate-180" : undefined}
          onClick={props.onToggle}
        />
      </div>
      <Show when={props.problem}>
        {(problem) => (
          <div class="px-4 pb-3">
            <ProblemDetails problem={problem()} />
          </div>
        )}
      </Show>
      <Show when={props.expanded}>
        <div class="border-t border-edge-soft px-4 py-3 text-label">
          <Show when={rawError()}>
            {(errText) => (
              <ErrorDetailsBanner
                errText={errText()}
                update={props.update}
                busy={props.busy}
                onUpdate={props.onUpdate}
              />
            )}
          </Show>
          <RowMetadata plugin={props.plugin} loaded={loaded()} local={props.local} />
        </div>
      </Show>
    </li>
  );
}
