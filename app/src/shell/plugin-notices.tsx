import { isTauri } from "@tauri-apps/api/core";
import { Toast } from "@tokamaq/ui";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { PluginCatalog, PluginManifest } from "../../../packages/runtime/js/plugins";
import { bearerHeaders } from "../host/auth";
import { endpoint as localEndpoint, type Endpoint } from "../host/endpoint";
import { viewerRole } from "../host/plugin-releases";
import { adaptCatalog, type PluginProblem } from "../plugins/adapter";
import { useShell } from "./context";
import { shellPages } from "./pages";
import { isOwnPluginChange } from "./plugin-edits";
import { formatProblemText } from "./plugin-problem-text";

type PluginChange = { id: string; next?: PluginManifest; name: string };
type Changes = Record<"added" | "updated" | "removed", PluginChange[]>;
type RunnerProblem = "update-app" | "matching-build";

function byId(catalog: PluginCatalog) {
  return new Map(catalog.plugins.map((manifest) => [manifest.plugin.id, manifest]));
}

function build(manifest: PluginManifest) {
  // The catalog revision also appears in each asset URL; it is not a plugin's build identity.
  return JSON.stringify([manifest.plugin, manifest.hashes, manifest.source]);
}

function diff(before: PluginCatalog, after: PluginCatalog): Changes {
  const previous = byId(before);
  const current = byId(after);
  const reported = new Set(after.changedPlugins);
  const changes: Changes = { added: [], updated: [], removed: [] };
  for (const [id, next] of current) {
    const old = previous.get(id);
    const change = { id, next, name: next.plugin.name || id };
    if (!old) changes.added.push(change);
    else if (reported.has(id) || build(old) !== build(next)) changes.updated.push(change);
  }
  for (const [id, old] of previous)
    if (!current.has(id)) changes.removed.push({ id, name: old.plugin.name || id });
  return changes;
}

function skipProblem(reason: string | undefined): RunnerProblem | undefined {
  if (!reason) return;
  if (/Unsupported plugin artifact version|Incompatible host API/.test(reason)) return "update-app";
  if (/Artifact hash mismatch/.test(reason)) return "matching-build";
}

function callerHashes(manifest: PluginManifest | undefined) {
  const entry = manifest?.entries.local;
  return entry && [manifest.hashes[entry.entry], manifest.hashes[entry.code]];
}

async function readRunner(signal: AbortSignal): Promise<PluginCatalog | undefined> {
  try {
    const endpoint = await localEndpoint();
    const response = await fetch(new URL("/plugins", endpoint.http), {
      headers: bearerHeaders(endpoint.token),
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      cache: "no-store",
    });
    if (response.ok) return adaptCatalog(await response.json());
  } catch {
    // An unreachable Runner doesn't establish a build mismatch.
  }
}

function describe(names: readonly string[], verb: string) {
  return names.length === 1
    ? { title: `${names[0]} was ${verb}` }
    : { title: `${names.length} plugins were ${verb}`, description: names.join(", ") };
}

type Notice = NonNullable<Parameters<typeof Toast.toast>[1]>;
type Problem = { name: string; problem: RunnerProblem };

function newSkips(before: PluginCatalog, after: PluginCatalog) {
  const known = byId(before);
  const problems = new Map<string, Problem>();
  for (const [id, reason] of Object.entries(after.skipped ?? {})) {
    const problem = skipProblem(reason);
    if (problem && reason !== before.skipped?.[id])
      problems.set(id, { name: known.get(id)?.plugin.name || id, problem });
  }
  return problems;
}

function mismatches(candidates: PluginChange[], local: PluginCatalog) {
  const installed = byId(local);
  const problems = new Map<string, Problem>();
  for (const { id, name, next } of candidates) {
    const want = callerHashes(next);
    const have = callerHashes(installed.get(id));
    if (want?.[0] && want[1] && want[0] === have?.[0] && want[1] === have[1]) continue;
    problems.set(id, { name, problem: skipProblem(local.skipped?.[id]) ?? "matching-build" });
  }
  return problems;
}

function runnerNotices(problems: Map<string, Problem>, openPlugins: () => void): Notice[] {
  return (["matching-build", "update-app"] as const).flatMap((problem) => {
    const names = [...problems.values()].filter((item) => item.problem === problem).map(({ name }) => name);
    if (!names.length) return [];
    const one = names.length === 1;
    const title = one
      ? `${names[0]} can’t run on this machine`
      : `${names.length} plugins can’t run on this machine`;
    const help =
      problem === "update-app"
        ? `Update Tokamaq to use ${one ? "it" : "them"}.`
        : `Install this server’s ${one ? "build" : "builds"} in Plugins settings.`;
    return [
      {
        // One notice per kind of problem: a later change replaces it instead of stacking a copy.
        id: `plugin-runner:${problem}`,
        title,
        description: one ? help : `${names.join(", ")}. ${help}`,
        type: "warning",
        duration: Infinity,
        action: { label: "Open Plugins", onAction: openPlugins },
      },
    ];
  });
}

type NoticeOptions = {
  catalog: () => PluginCatalog;
  endpoint: Endpoint;
  toast: typeof Toast.toast;
  openPlugins(): void;
  ownRunner?: boolean;
  remoteRunner?: typeof readRunner;
  syncProblems?: (catalog: PluginCatalog | undefined) => void;
};

export function trackPluginProblems(toast: typeof Toast.toast, openPlugins: () => void) {
  const previous = new Map<string, PluginProblem>();
  const noticeId = (id: string) => `plugin-problem:${id}`;
  const sync = (catalog: PluginCatalog | undefined) => {
    const problems = new Map(Object.entries(catalog?.problems ?? {}));
    for (const id of previous.keys()) {
      if (problems.has(id)) continue;
      toast.dismiss(noticeId(id));
      previous.delete(id);
    }
    if (!catalog || !problems.size) return;
    const plugins = byId(catalog);
    for (const [id, problem] of problems) {
      const before = previous.get(id);
      if (before?.at === problem.at && before.phase === problem.phase && before.message === problem.message)
        continue;
      previous.set(id, problem);
      const name = plugins.get(id)?.plugin.name || id;
      const line = formatProblemText(problem.message).trimStart().split("\n", 1)[0]?.trimEnd() ?? "";
      toast({
        id: noticeId(id),
        title: `${name} did not ${problem.phase}`,
        description: line.length > 120 ? `${line.slice(0, 119)}…` : line,
        type: "warning",
        duration: Infinity,
        action: { label: "Open Plugins", onAction: openPlugins, dismiss: false },
      });
    }
  };
  onCleanup(() => sync(undefined));
  return sync;
}

async function readNotices(
  before: PluginCatalog,
  current: PluginCatalog,
  options: NoticeOptions,
  signal: AbortSignal,
): Promise<Notice[]> {
  const changes = diff(before, current);
  const groups = await Promise.all(
    (["added", "updated", "removed"] as const).map(async (verb) => {
      const batch = changes[verb];
      const own = await Promise.all(batch.map((change) => isOwnPluginChange(options.endpoint, change)));
      return { verb, batch: batch.filter((_, index) => !own[index]) };
    }),
  );
  if (signal.aborted) return [];

  const candidates = groups.flatMap(({ batch }) => batch.filter(({ next }) => next?.entries.local));
  const local = candidates.length ? await options.remoteRunner?.(signal) : undefined;
  const problems = local
    ? mismatches(candidates, local)
    : options.ownRunner
      ? newSkips(before, current)
      : new Map<string, Problem>();
  const regular = groups.flatMap(({ verb, batch }) => {
    const names = batch.filter(({ id }) => !problems.has(id)).map(({ name }) => name);
    return names.length ? [describe(names, verb)] : [];
  });
  return [...regular, ...runnerNotices(problems, options.openPlugins)];
}

export function observePluginNotices(options: NoticeOptions): void {
  const closed = new AbortController();
  const notices = new Set<string>();
  onCleanup(() => {
    closed.abort();
    for (const id of notices) options.toast.dismiss(id);
  });
  const syncProblems = options.syncProblems;
  if (syncProblems) {
    const [owner, setOwner] = createSignal<boolean>();
    let checking = false;
    createEffect(
      () => ({ catalog: options.catalog(), owner: owner() }),
      ({ catalog, owner }) => {
        if (!catalog.revision) return;
        if (!Object.keys(catalog.problems ?? {}).length || owner) {
          syncProblems(catalog);
        } else if (owner === undefined && !checking) {
          checking = true;
          void viewerRole(options.endpoint, closed.signal)
            .catch(() => undefined)
            .then((role) => {
              checking = false;
              if (closed.signal.aborted) return;
              if (role === "owner") setOwner(true);
              else {
                if (role === "admin" || role === "member") setOwner(false);
                syncProblems(undefined);
              }
            });
        }
      },
    );
  }
  const show = (message: Notice) => {
    const id = options.toast({
      ...message,
      onDismiss: () => {
        notices.delete(id);
      },
    });
    // A notice that stays until dismissed outlives a dropped connection: the
    // reconnect is a quiet first load, so nothing would show it again.
    if (message.duration !== Infinity) notices.add(id);
  };
  let previous: PluginCatalog | undefined;
  let queue = Promise.resolve();
  createEffect(options.catalog, (current) => {
    if (!current.revision || current === previous) return;
    const before = previous;
    previous = current;
    if (!before) {
      // Signing in installs nothing here, so say once which of the server's
      // plugins this machine's Runner cannot run yet.
      const read = options.remoteRunner;
      if (read)
        queue = queue.then(async () => {
          const local = await read(closed.signal);
          if (!local || closed.signal.aborted) return;
          const candidates = current.plugins
            .filter((next) => next.entries.local)
            .map((next) => ({ id: next.plugin.id, next, name: next.plugin.name || next.plugin.id }));
          runnerNotices(mismatches(candidates, local), options.openPlugins).forEach(show);
        });
      queue = queue.catch(() => {});
      return;
    }
    queue = queue.then(async () => {
      if (closed.signal.aborted) return;
      const batch = await readNotices(before, current, options, closed.signal);
      if (!closed.signal.aborted) batch.forEach(show);
    });
    // One failed read must not end every later notice on this connection.
    queue = queue.catch(() => {});
  });
}

export function PluginNotices() {
  const shell = useShell();
  const openPlugins = () => shell.navigation.openView(shellPages.plugins);
  const connection = () => {
    const current = shell.session.connection();
    return current.state === "connected" ? current : undefined;
  };
  return (
    <Show keyed when={shell.servers.current().id}>
      {(server) => {
        // Keep problems across reconnects, but never carry them into another server.
        const syncProblems = trackPluginProblems(Toast.toast, openPlugins);
        createEffect(shell.session.connection, (current) => {
          if (current.state === "failed" && current.needs === "token") syncProblems(undefined);
        });
        return (
          <Show keyed when={connection()}>
            {(current) => {
              const local = server === "local";
              observePluginNotices({
                catalog: current.plugins.loader.metadata,
                endpoint: current.endpoint,
                toast: Toast.toast,
                openPlugins,
                ownRunner: isTauri() && local,
                remoteRunner: isTauri() && !local ? readRunner : undefined,
                syncProblems,
              });
              return undefined;
            }}
          </Show>
        );
      }}
    </Show>
  );
}
