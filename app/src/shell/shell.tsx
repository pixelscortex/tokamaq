import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Outlet, type AnyRouter } from "@tanstack/solid-router";
import { RegionProvider, ShortcutContext, usePageTitleValue, useRegionFilled } from "@tokamaq/sdk/client";
import { Button, Toast, icons } from "@tokamaq/ui";
import { registerShellInspector } from "../devtools/bridge";
import { nameFromHost } from "../host/invite";
import { checkAccess, reach } from "../host/reach";
import { createServers, defaultServers, type Servers } from "../host/servers";
import type { PluginRouting } from "../plugins/views";
import type { ServerEndpoint } from "../plugins/adapter";
import { ShellContext, keys, serverKey, type ShellState, type SignInTarget } from "./context";
import { Frame } from "./frame";
import { createNavigation } from "./navigation";
import { isShellPage, shellPageList, shellPages } from "./pages";
import { createSession, type Session } from "./session";
import { createShortcuts, shortcutName } from "./shortcuts";
import { PluginNotices } from "./plugin-notices";
import { QuitDialog } from "./quit";
import { SignInDialog } from "./sign-in";
import { createTheme } from "./theme";

export interface ShellProps {
  routing: PluginRouting;
  getEndpoint?: () => ServerEndpoint | Promise<ServerEndpoint>;
}

export function Shell(props: ShellProps): JSX.Element {
  return (
    <RegionProvider>
      <Body {...props} />
    </RegionProvider>
  );
}

function Body(props: ShellProps): JSX.Element {
  const servers = createServers(defaultServers(props.getEndpoint));
  const session = createSession({
    routing: props.routing,
    server: () => servers.current().id,
    getEndpoint: () => servers.endpointOf(untrack(servers.current)),
    remote: () => untrack(servers.current).kind === "remote",
    displayName: () => {
      const server = untrack(servers.current);
      return server.kind === "local" ? undefined : server.displayName;
    },
    explain: async (endpoint) => {
      if (untrack(servers.current).kind !== "local") {
        const answer = await reach(endpoint.http, { timeout: 5_000 });
        if (!answer.ok)
          return answer.kind === "no-answer"
            ? { reason: "Not answering." }
            : { reason: "Something answered, but it isn't a Tokamaq server." };
      }
      if ((await checkAccess(endpoint.http, endpoint.token ?? "", { timeout: 5_000 })) === "rejected")
        return { reason: "The server no longer accepts this device’s key.", needs: "token" };
      return undefined;
    },
  });
  const shell = createShellState(props.routing.router, session, servers);
  const navigation = shell.navigation;
  inspectShell(shell);
  return (
    <ShellContext value={shell}>
      <ShortcutContext value={shell.shortcuts}>
        <Show when={navigation.pathname() === "/kit"} fallback={<Frame />}>
          <Button
            class="fixed end-4 top-4 z-10"
            variant="ghost"
            icon={icons.close}
            label="Close UI kit"
            onClick={() => (navigation.canBack() ? navigation.back() : navigation.go("/"))}
          />
          <Outlet />
        </Show>
        <SignInDialog />
        <QuitDialog />
        <Toast.Region />
        <PluginNotices />
      </ShortcutContext>
    </ShellContext>
  );
}

function inspectShell(shell: ShellState) {
  const { servers, session, navigation } = shell;
  const headerFilled = useRegionFilled("header");
  const footerFilled = useRegionFilled("footer");
  const pageTitle = usePageTitleValue();
  registerShellInspector({
    context: () => ({
      pathname: navigation.pathname(),
      serverName: servers.current().name,
      serverKind: servers.current().kind,
      connectionState: session.connection().state,
    }),
    metadata() {
      const { id, kind, name } = servers.current();
      const connection = session.connection();
      return {
        pathname: navigation.pathname(),
        activeTab: navigation.active(),
        tabs: navigation.tabs().map(({ href, view }) => ({
          href,
          title: shell.tabTitle(href, view.title),
          plugin: view.plugin,
          id: view.id,
        })),
        server: { id, kind, name },
        connection: {
          state: connection.state,
          reason: connection.state === "failed" ? connection.reason : undefined,
        },
        regions: {
          headerFilled: headerFilled(),
          sidebarFilled: shell.sidebar.filled(),
          sidebarShown: shell.sidebar.shown(),
          panelFilled: shell.panelFilled(),
          footerFilled: footerFilled(),
        },
        pageTitle: pageTitle() ?? navigation.current()?.title ?? null,
      };
    },
    navigate: navigation.go,
    switchServer: shell.switchServer,
  });
  onCleanup(() => registerShellInspector(undefined));
}

/** Everything the frame reads, with the window's keys bound. Call inside a RegionProvider. */
export function createShellState(
  router: AnyRouter,
  session: Session,
  servers: Servers = createServers(defaultServers()),
): ShellState {
  const views = () => {
    const connection = session.connection();
    return [...shellPageList, ...(connection.state === "connected" ? connection.plugins.views() : [])];
  };
  const navigation = createNavigation(router, views, () => session.connection().state === "connected");
  const shortcuts = createShortcuts();
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [serverMenuOpen, setServerMenuOpen] = createSignal(false);
  let invite: string | undefined;
  const [signIn, setSignIn] = createSignal<SignInTarget | undefined>(undefined, { ownedWrite: true });
  let previousServer = untrack(servers.current);
  createEffect(servers.current, (next) => {
    if (
      previousServer.kind === "remote" &&
      previousServer.platform &&
      previousServer.id !== next.id &&
      !untrack(servers.list).some((item) => item.id === previousServer.id)
    ) {
      setSignIn(undefined);
      navigation.reset();
    }
    previousServer = next;
  });
  createEffect(session.connection, (connection) => {
    const server = untrack(servers.current);
    if (connection.state === "failed" && connection.needs === "token" && server.kind !== "local") {
      setSignIn({ origin: server.address, onInvite: () => shell.openConnect(server.address) });
    }
  });

  const sidebarFilled = useRegionFilled("sidebar");
  const panelFilled = useRegionFilled("panel");
  const wide = window.matchMedia("(min-width: 80rem)");
  const [isWide, setWide] = createSignal(wide.matches, { ownedWrite: true });
  const onWidth = (event: MediaQueryListEvent) => setWide(event.matches);
  wide.addEventListener("change", onWidth);
  onCleanup(() => wide.removeEventListener("change", onWidth));
  // Unset means automatic: below 1280 px a filled panel takes the sidebar's room.
  const [sidebarOpen, setSidebarOpen] = createSignal<boolean>();
  const sidebarShown = () => sidebarFilled() && (sidebarOpen() ?? (isWide() || !panelFilled()));

  // A tab keeps the name its page had while it was open; closed views are not mounted to ask.
  const pageTitle = usePageTitleValue();
  const [titles, setTitles] = createSignal<Readonly<Record<string, string>>>({}, { ownedWrite: true });
  // Record on title changes only: on a route change the old view is still mounted for a moment.
  createEffect(pageTitle, (title) => {
    const href = untrack(navigation.active);
    if (href && title && !isShellPage(href.split("?")[0]!)) {
      setTitles((previous) => ({ ...previous, [href]: title }));
    }
  });
  createEffect(
    () =>
      isShellPage(navigation.pathname())
        ? navigation.current()?.title
        : (pageTitle() ?? navigation.current()?.title),
    (name) => {
      document.title = name ? `${name} · Tokamaq` : "Tokamaq";
    },
  );

  const shell: ShellState = {
    router,
    session,
    navigation,
    theme: createTheme(),
    shortcuts,
    sidebar: {
      filled: sidebarFilled,
      shown: sidebarShown,
      toggle: () => setSidebarOpen(!sidebarShown()),
    },
    panelFilled,
    tabTitle: (href, fallback) =>
      isShellPage(href.split("?")[0]!) ? fallback : (titles()[href] ?? fallback),
    paletteOpen,
    setPaletteOpen,
    servers,
    switchServer(id) {
      if (id === servers.current().id) return;
      if (servers.select(id)) {
        setSignIn(undefined);
        navigation.reset();
      }
    },
    openConnect(text) {
      invite = text;
      setServerMenuOpen(false);
      navigation.openView(shellPages.connect);
    },
    signIn,
    openSignIn: setSignIn,
    closeSignIn() {
      setSignIn(undefined);
    },
    finishSignIn(key) {
      const target = untrack(signIn);
      if (!target) return;
      const saved = servers.save({
        address: target.origin,
        token: key,
        name: nameFromHost(new URL(target.origin).host),
        displayName: "",
      });
      setSignIn(undefined);
      if (saved.id === untrack(servers.current).id) session.retry();
      else shell.switchServer(saved.id);
      target.onSignedIn?.();
    },
    takeInvite() {
      const text = invite;
      invite = undefined;
      return text;
    },
    serverMenuOpen,
    setServerMenuOpen,
  };
  const bind = (key: string, run: () => void) =>
    onCleanup(shortcuts.registerShortcut(shortcutName(key), run));
  bind(keys.sidebar, shell.sidebar.toggle);
  bind(keys.search, () => {
    if (session.connection().state === "connected") setPaletteOpen((open) => !open);
  });
  bind(keys.back, navigation.back);
  bind(keys.forward, navigation.forward);
  bind(keys.nextTab, () => navigation.cycle(1));
  bind(keys.previousTab, () => navigation.cycle(-1));
  for (let index = 0; index < 9; index++)
    bind(serverKey(index)!, () => {
      const server = servers.list()[index];
      if (server) shell.switchServer(server.id);
    });
  return shell;
}
