import { For, Show, createEffect, createSignal, flush, onCleanup, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { MenuTrigger } from "@ui-sdk/solid/menu";
import { Button, Dialog, Icon, Menu, Toast, cn, icons } from "@tokamaq/ui";
import {
  createPlatformWorkspace,
  defaultPlatformUrl,
  desktopSignIn,
  listPlatformWorkspaces,
  openPlatformWorkspaceSession,
  renamePlatformWorkspace,
  type PlatformAccount,
  type PlatformWorkspace,
} from "../host/cloud";
import { reach } from "../host/reach";
import type { Server } from "../host/servers";
import { serverKey, useShell } from "./context";
import { Field } from "./field";
import { shellIcons } from "./icons";

/** What the switcher knows about a server: the live connection for the current one, a probe for the rest. */
type Status = "connected" | "connecting" | "failed" | "reachable" | "checking" | "silent";

const words: Record<Status, string> = {
  connected: "connected",
  connecting: "connecting",
  failed: "not connected",
  reachable: "answering",
  checking: "checking",
  silent: "not answering",
};

export const kindIcon = (server: Server) =>
  server.kind === "local" ? shellIcons.computer : shellIcons.cloud;

/** A 16 px lead: the state when there is one worth showing, else what kind of server it is. */
function Mark(props: { server: Server; status?: Status; quiet?: boolean }): JSX.Element {
  return (
    <span class="flex w-4 shrink-0 justify-center">
      <Show
        when={props.status === "connecting" || props.status === "checking"}
        fallback={
          <Show
            when={props.status === "failed" || props.status === "silent"}
            fallback={
              <Icon
                path={
                  !props.quiet && (props.status === "connected" || props.status === "reachable")
                    ? icons.done
                    : kindIcon(props.server)
                }
                class={props.quiet ? "text-ink" : "text-ink-3"}
              />
            }
          >
            <Icon path={icons.failed} class="text-removed" />
          </Show>
        }
      >
        <span class="flex motion-safe:animate-spin">
          <Icon path={icons.running} class="text-ink-3" />
        </span>
      </Show>
    </span>
  );
}

/**
 * The current server and the menu that switches it. It heads the sidebar column; with
 * the sidebar hidden it sits in the top strip as one icon button (`compact`).
 */
export function ServerSwitcher(props: { compact?: boolean }): JSX.Element {
  const shell = useShell();
  const servers = shell.servers;
  const current = servers.current;
  const live = (): Status => {
    const state = shell.session.connection().state;
    return state === "connected" ? "connected" : state === "connecting" ? "connecting" : "failed";
  };
  const [probes, setProbes] = createSignal<Readonly<Record<string, Status>>>({}, { ownedWrite: true });
  const status = (server: Server): Status | undefined =>
    server.id === current().id ? live() : probes()[server.id];

  // Opening the menu asks every other server whether it answers; closing it stops asking.
  createEffect(shell.serverMenuOpen, (open) => {
    if (!open) return;
    const controller = new AbortController();
    const others = untrack(servers.list).filter((server) => server.id !== untrack(current).id);
    setProbes(Object.fromEntries(others.map((server) => [server.id, "checking" as Status])));
    for (const server of others)
      void servers
        .endpointOf(server)
        .then((endpoint) => reach(endpoint.http, { signal: controller.signal, timeout: 5_000 }))
        .then((answer) => (answer.ok ? "reachable" : "silent"))
        .catch((): Status => "silent")
        .then((next) => {
          if (!controller.signal.aborted) setProbes((previous) => ({ ...previous, [server.id]: next }));
        });
    return () => controller.abort();
  });

  const [renaming, setRenaming] = createSignal(false, { ownedWrite: true });
  const cloud = servers.cloud;
  const account = cloud.account;
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const active = (owner: PlatformAccount | null) => !lifetime.signal.aborted && cloud.current(owner);
  const [cloudWorkspaces, setCloudWorkspaces] = createSignal<PlatformWorkspace[]>([], {
    ownedWrite: true,
  });
  const [signingIn, setSigningIn] = createSignal(false, { ownedWrite: true });
  const [platformDialog, setPlatformDialog] = createSignal(false, { ownedWrite: true });
  const [createDialog, setCreateDialog] = createSignal(false, { ownedWrite: true });
  const canCloudSignIn = () => servers.canAdd && isTauri();

  const refreshCloudWorkspaces = async (acc: PlatformAccount | null = untrack(account)) => {
    if (!acc) {
      setCloudWorkspaces([]);
      return [];
    }
    try {
      const list = await cloud.request(acc, (signal) =>
        listPlatformWorkspaces(acc.platformUrl, acc.token, signal),
      );
      if (!active(acc)) return [];
      setCloudWorkspaces(list);
      // Sync workspace names from the platform onto saved remote servers so renames show up immediately.
      for (const ws of list) {
        const match = untrack(servers.list).find(
          (s) =>
            s.kind === "remote" &&
            s.platform?.workspaceId === ws.id &&
            s.platform.userId === acc.user.id &&
            s.platform.url === acc.platformUrl,
        );
        if (match && match.name !== ws.name) {
          servers.rename(match.id, ws.name);
        }
      }
      return list;
    } catch {
      return [];
    }
  };

  // Load cloud workspaces on boot and whenever the switcher menu opens.
  createEffect(account, (acc) => {
    setCloudWorkspaces([]);
    setCreateDialog(false);
    setRenaming(false);
    if (acc && !untrack(signingIn)) void refreshCloudWorkspaces(acc);
  });
  createEffect(shell.serverMenuOpen, (open) => {
    if (open && untrack(account)) void refreshCloudWorkspaces();
  });

  const openCloudWorkspace = async (workspace: PlatformWorkspace) => {
    const acc = untrack(account);
    if (!acc) return;
    if (workspace.status !== "ready") {
      Toast.toast(`${workspace.name} is still ${workspace.status}`);
      return;
    }
    try {
      const session = await cloud.request(acc, (signal) =>
        openPlatformWorkspaceSession(acc.platformUrl, workspace.id, acc.token, signal),
      );
      if (!active(acc)) return;
      const saved = servers.save({
        address: session.httpUrl.replace(/\/+$/, ""),
        token: session.token,
        name: workspace.name,
        displayName: acc.user.name || servers.displayName(),
        platform: { url: acc.platformUrl, workspaceId: workspace.id, userId: acc.user.id },
      });
      flush();
      if (saved.id === untrack(servers.current).id) shell.session.retry();
      else shell.switchServer(saved.id);
    } catch (error) {
      if (!active(acc)) return;
      Toast.toast("Couldn't open workspace", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const runCloudSignIn = async (platformUrl: string) => {
    if (untrack(signingIn)) return;
    setSigningIn(true);
    try {
      const result = await desktopSignIn(platformUrl, lifetime.signal);
      if (!active(null)) return;
      cloud.replace(result);
      flush();
      const signedIn = untrack(account);
      if (!signedIn) return;
      const list = await refreshCloudWorkspaces(signedIn);
      if (!active(signedIn)) return;
      const firstReady = list.find((w) => w.status === "ready");
      if (firstReady) {
        await openCloudWorkspace(firstReady);
      } else {
        Toast.toast(`Signed in as ${signedIn.user.name}`, {
          description: "Your workspace is provisioning — open the switcher to connect.",
        });
      }
    } catch (error) {
      if (lifetime.signal.aborted) return;
      Toast.toast("Sign in cancelled or failed", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSigningIn(false);
    }
  };

  // Filter out manually saved duplicates of cloud workspaces so each cloud workspace appears once cleanly.
  const cloudUrls = () => new Set(cloudWorkspaces().map((w) => w.httpUrl.replace(/\/+$/, "")));
  const localAndManualServers = () =>
    servers.list().filter((server) => {
      if (server.kind === "local" || server.kind === "origin") return true;
      return !cloudUrls().has(server.address.replace(/\/+$/, ""));
    });

  const act = (value: string) => {
    if (value.startsWith("server:")) shell.switchServer(value.slice("server:".length));
    else if (value.startsWith("cloud:")) {
      const id = value.slice("cloud:".length);
      const ws = untrack(cloudWorkspaces).find((item) => item.id === id);
      if (ws) void openCloudWorkspace(ws);
    } else if (value === "cloud-sign-in") {
      const configured = defaultPlatformUrl();
      if (configured) void runCloudSignIn(configured);
      else setPlatformDialog(true);
    } else if (value === "cloud-new") {
      setCreateDialog(true);
    } else if (value === "cloud-manage") {
      const acc = untrack(account);
      if (acc) void invoke("sign_in_open_browser", { url: acc.platformUrl }).catch(() => {});
    } else if (value === "cloud-sign-out") {
      cloud.replace(null);
    } else if (value === "add") shell.openConnect();
    else if (value === "rename") setRenaming(true);
    else if (value === "remove") {
      const id = current().id;
      servers.remove(id);
      shell.navigation.reset();
    }
  };

  const triggerName = () => {
    const state = live();
    return `Server: ${current().name}${state === "connected" ? "" : `, ${words[state]}`}`;
  };
  const lead = () => {
    const state = live();
    return state === "connected" ? undefined : state;
  };

  return (
    <>
      <Menu.Root
        open={shell.serverMenuOpen()}
        onOpenChange={(open) => shell.setServerMenuOpen(open)}
        onAction={act}
      >
        <Show
          when={props.compact}
          fallback={
            <MenuTrigger
              aria-label={triggerName()}
              class="mb-2 flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-start text-row font-medium text-ink transition duration-200 hover:bg-hover data-open:bg-selected focus-ring"
            >
              <Mark server={current()} status={lead()} quiet />
              <span class="min-w-0 flex-1 truncate">{current().name}</span>
              <Icon path={shellIcons.expand} size={12} class="text-ink-3" />
            </MenuTrigger>
          }
        >
          <MenuTrigger
            aria-label={triggerName()}
            class="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-2 transition duration-200 hover:bg-hover hover:text-ink data-open:bg-selected focus-ring"
          >
            <Mark server={current()} status={lead()} quiet />
          </MenuTrigger>
        </Show>
        <Menu.Content side="bottom" align="start">
          <For each={localAndManualServers()}>
            {(server, index) => {
              const selected = () => server.id === current().id;
              const state = () => status(server);
              return (
                <Menu.Item
                  value={`server:${server.id}`}
                  shortcut={serverKey(index())}
                  aria-current={selected() ? "true" : undefined}
                  aria-label={state() ? `${server.name}, ${words[state()!]}` : server.name}
                >
                  <Mark server={server} status={state()} />
                  <span class={cn("min-w-0 flex-1 truncate", selected() ? "font-medium" : "text-ink-2")}>
                    {server.name}
                  </span>
                </Menu.Item>
              );
            }}
          </For>
          <Show when={account() && cloudWorkspaces().length > 0}>
            <Menu.Separator />
            <For each={cloudWorkspaces()}>
              {(ws) => {
                const selected = () => {
                  const cur = current();
                  return (
                    cur.kind === "remote" &&
                    cur.address.replace(/\/+$/, "") === ws.httpUrl.replace(/\/+$/, "")
                  );
                };
                return (
                  <Menu.Item
                    value={`cloud:${ws.id}`}
                    aria-current={selected() ? "true" : undefined}
                    aria-label={`${ws.name}, ${ws.status}`}
                  >
                    <span class="flex w-4 shrink-0 justify-center">
                      <Icon
                        path={selected() && live() === "connected" ? icons.done : shellIcons.cloud}
                        class={selected() ? "text-ink" : "text-ink-3"}
                      />
                    </span>
                    <span class={cn("min-w-0 flex-1 truncate", selected() ? "font-medium" : "text-ink-2")}>
                      {ws.name}
                    </span>
                  </Menu.Item>
                );
              }}
            </For>
          </Show>
          <Show when={canCloudSignIn() || servers.canAdd || current().kind === "remote"}>
            <Menu.Separator />
          </Show>
          <Show when={canCloudSignIn() && !account()}>
            <Menu.Item value="cloud-sign-in">
              <span class="flex w-4 shrink-0 justify-center">
                <Icon path={shellIcons.cloud} class="text-ink-3" />
              </span>
              <span class="min-w-0 flex-1 truncate text-ink">
                {signingIn() ? "Waiting for browser…" : "Sign in with Tokamaq"}
              </span>
            </Menu.Item>
          </Show>
          <Show when={canCloudSignIn() && account()}>
            {(acc) => (
              <>
                <Menu.Item value="cloud-new">
                  <span class="flex w-4 shrink-0 justify-center">
                    <Icon path={icons.add} class="text-ink-3" />
                  </span>
                  <span class="text-ink-2">New cloud workspace…</span>
                </Menu.Item>
                <Menu.Item value="cloud-manage">
                  <span class="flex w-4 shrink-0 justify-center">
                    <Icon path={shellIcons.members} class="text-ink-3" />
                  </span>
                  <span class="text-ink-2">Manage &amp; invite…</span>
                </Menu.Item>
                <Menu.Item value="cloud-sign-out">
                  <span class="w-4 shrink-0" />
                  <span class="min-w-0 flex-1 truncate text-ink-3">Sign out ({acc().user.email})</span>
                </Menu.Item>
              </>
            )}
          </Show>
          <Show when={servers.canAdd}>
            <Menu.Item value="add">
              <span class="flex w-4 shrink-0 justify-center">
                <Icon path={icons.add} class="text-ink-3" />
              </span>
              <span class="text-ink-2">Add server…</span>
            </Menu.Item>
          </Show>
          <Show when={current().kind === "remote"}>
            <Menu.Item value="rename">
              <span class="w-4 shrink-0" />
              <span class="min-w-0 flex-1 truncate text-ink-2">Rename this server…</span>
            </Menu.Item>
            <Menu.Item value="remove" destructive>
              <span class="w-4 shrink-0" />
              <span class="min-w-0 flex-1 truncate">Remove this server</span>
            </Menu.Item>
          </Show>
        </Menu.Content>
      </Menu.Root>
      <RenameDialog
        open={renaming()}
        onOpenChange={setRenaming}
        account={account()}
        onCloudRenamed={() => void refreshCloudWorkspaces()}
      />
      <PlatformSignInDialog
        open={platformDialog()}
        onOpenChange={setPlatformDialog}
        onSubmit={(url) => {
          setPlatformDialog(false);
          void runCloudSignIn(url);
        }}
      />
      <CreateWorkspaceDialog
        open={createDialog()}
        onOpenChange={setCreateDialog}
        onCreate={async (name) => {
          const acc = untrack(account);
          if (!acc) return;
          const created = await cloud.request(acc, (signal) =>
            createPlatformWorkspace(acc.platformUrl, acc.token, name, signal),
          );
          if (!active(acc)) return;
          await refreshCloudWorkspaces(acc);
          if (!active(acc)) return;
          setCreateDialog(false);
          if (created.status === "ready") {
            await openCloudWorkspace(created);
          }
        }}
      />
    </>
  );
}

function RenameDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: PlatformAccount | null;
  onCloudRenamed: () => void;
}): JSX.Element {
  const shell = useShell();
  const [name, setName] = createSignal("", { ownedWrite: true });
  const [saving, setSaving] = createSignal(false, { ownedWrite: true });
  const cloudBinding = () => {
    const cur = shell.servers.current();
    return cur.kind === "remote" &&
      cur.platform &&
      props.account &&
      cur.platform.url === props.account.platformUrl &&
      cur.platform.userId === props.account.user.id
      ? cur.platform
      : undefined;
  };
  createEffect(
    () => props.open,
    (open) => {
      if (open) setName(untrack(shell.servers.current).name);
    },
  );
  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed || saving()) return;
    const cur = shell.servers.current();
    const binding = cloudBinding();
    if (binding && props.account) {
      setSaving(true);
      try {
        const owner = props.account;
        await shell.servers.cloud.request(owner, (signal) =>
          renamePlatformWorkspace(binding.url, owner.token, binding.workspaceId, trimmed, signal),
        );
        if (!shell.servers.cloud.current(owner)) return;
        shell.servers.rename(cur.id, trimmed);
        props.onCloudRenamed();
        props.onOpenChange(false);
      } catch (error) {
        Toast.toast("Couldn't rename workspace", {
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setSaving(false);
      }
      return;
    }
    shell.servers.rename(cur.id, trimmed);
    props.onOpenChange(false);
  };
  return (
    <Dialog.Root open={props.open} onOpenChange={(open: boolean) => props.onOpenChange(open)}>
      <Dialog.Backdrop />
      <Dialog.Content>
        <form class="flex flex-col gap-6" onSubmit={(e) => void save(e)}>
          <div class="flex flex-col gap-2">
            <Dialog.Title>{cloudBinding() ? "Rename workspace" : "Rename server"}</Dialog.Title>
            <Dialog.Description>
              {cloudBinding()
                ? "Updates the workspace name for everyone."
                : "Only this device sees the name."}
            </Dialog.Description>
          </div>
          <Field
            label={cloudBinding() ? "Workspace name" : "Server name"}
            value={name()}
            onInput={setName}
            autofocus
          />
          <div class="flex justify-end gap-2">
            <Dialog.Close variant="ghost" disabled={saving()}>
              Cancel
            </Dialog.Close>
            <Button
              variant="brand"
              type="submit"
              disabled={saving()}
              aria-disabled={name().trim() ? undefined : "true"}
            >
              {saving() ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function PlatformSignInDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (platformUrl: string) => void;
}): JSX.Element {
  const [url, setUrl] = createSignal(defaultPlatformUrl() || "https://stage.tokamaq.app", {
    ownedWrite: true,
  });
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const cleaned = url().trim().replace(/\/+$/, "");
    if (!cleaned) return;
    props.onSubmit(cleaned);
  };
  return (
    <Dialog.Root open={props.open} onOpenChange={(open: boolean) => props.onOpenChange(open)}>
      <Dialog.Backdrop />
      <Dialog.Content>
        <form class="flex flex-col gap-6" onSubmit={submit}>
          <div class="flex flex-col gap-2">
            <Dialog.Title>Sign in with Tokamaq</Dialog.Title>
            <Dialog.Description>
              Opens your browser to sign in and connect your cloud workspaces automatically.
            </Dialog.Description>
          </div>
          <Field
            label="Platform URL"
            value={url()}
            onInput={setUrl}
            placeholder="https://tokamaq.app"
            mono
            autofocus
          />
          <div class="flex justify-end gap-2">
            <Dialog.Close variant="ghost">Cancel</Dialog.Close>
            <Button variant="brand" type="submit" aria-disabled={url().trim() ? undefined : "true"}>
              Continue in browser
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function CreateWorkspaceDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string) => Promise<void>;
}): JSX.Element {
  const [name, setName] = createSignal("", { ownedWrite: true });
  const [busy, setBusy] = createSignal(false, { ownedWrite: true });
  const [error, setError] = createSignal<string | undefined>(undefined, { ownedWrite: true });
  createEffect(
    () => props.open,
    (open) => {
      if (open) {
        setName("");
        setError(undefined);
        setBusy(false);
      }
    },
  );
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed || untrack(busy)) return;
    setBusy(true);
    setError(undefined);
    try {
      await props.onCreate(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={props.open} onOpenChange={(open: boolean) => props.onOpenChange(open)}>
      <Dialog.Backdrop />
      <Dialog.Content>
        <form class="flex flex-col gap-6" onSubmit={(e) => void submit(e)}>
          <div class="flex flex-col gap-2">
            <Dialog.Title>New cloud workspace</Dialog.Title>
            <Dialog.Description>Provisions an isolated workspace node automatically.</Dialog.Description>
          </div>
          <div class="flex flex-col gap-2">
            <Field label="Workspace name" value={name()} onInput={setName} placeholder="Personal" autofocus />
            <Show when={error()}>{(msg) => <p class="text-label text-removed">{msg()}</p>}</Show>
          </div>
          <div class="flex justify-end gap-2">
            <Dialog.Close variant="ghost">Cancel</Dialog.Close>
            <Button
              variant="brand"
              type="submit"
              aria-disabled={name().trim() && !busy() ? undefined : "true"}
            >
              {busy() ? "Provisioning…" : "Create workspace"}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
