import { createSignal, type Accessor } from "solid-js";
import {
  jwtExpiresSoon,
  openPlatformWorkspaceSession,
  PlatformSessionExpired,
  type PlatformAccount,
} from "./cloud";
import { createPlatformSession } from "./platform-session";
import { endpoint as configuredEndpoint, hosted, hostedTokenKey, type Endpoint } from "./endpoint";
import { nameFromHost } from "./invite";
import { loadServers, storeServers, type SavedServer, type SavedState } from "./saved-servers";

/**
 * The servers this window can show. "This Mac" is the server the desktop app starts
 * (in a development browser, the configured one stands in for it). A page served by a
 * hosted server has only that server, its origin.
 */
export type Server =
  | { id: "local"; kind: "local"; name: string }
  | (SavedServer & { kind: "remote" | "origin" });

export interface Servers {
  cloud: ReturnType<typeof createPlatformSession>;
  list: Accessor<readonly Server[]>;
  current: Accessor<Server>;
  /** Selects a server by id; false when there is no such server. */
  select(id: string): boolean;
  /** Saves a joined server, or updates the one already saved at that address. */
  save(entry: {
    address: string;
    token: string;
    name: string;
    displayName: string;
    platform?: SavedServer["platform"];
  }): Server;
  rename(id: string, name: string): void;
  remove(id: string): void;
  /** The name used last, offered as the default on the next server. */
  displayName: Accessor<string>;
  /** False on a page served by a hosted server: it can only talk to its own origin. */
  canAdd: boolean;
  endpointOf(server: Server): Promise<Endpoint>;
}

export interface ServersOptions {
  /** How to reach This Mac. Absent on a page served by a hosted server. */
  local?: () => Endpoint | Promise<Endpoint>;
  /** The hosted server's origin when the page came from one. */
  origin?: string;
  storage?: Storage;
}

export function hostedBaseOrigin(): string {
  const prefix = window.location.pathname.match(/^(\/w\/[A-Za-z0-9_-]+)(?:\/|$)/)?.[1] ?? "";
  return `${window.location.origin}${prefix}`;
}

export function defaultServers(local?: () => Endpoint | Promise<Endpoint>): ServersOptions {
  return hosted() ? { origin: hostedBaseOrigin() } : { local: local ?? configuredEndpoint };
}

export const thisMac: Server = { id: "local", kind: "local", name: "This Mac" };

function originEntryId(origin: string): string {
  const parsed = new URL(origin);
  return parsed.pathname && parsed.pathname !== "/" ? `origin:${origin}` : "origin";
}

function isPrefixedOrigin(origin: string): boolean {
  const parsed = new URL(origin);
  return Boolean(parsed.pathname && parsed.pathname !== "/");
}

function consumeHostedJwtFromLocation(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const path = window.location.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/join")) return undefined;
  const hash = window.location.hash;
  if (!hash || hash.length < 2) return undefined;
  const rawToken = decodeURIComponent(hash.slice(1)).trim();
  if (rawToken.split(".").length !== 3) return undefined;
  try {
    window.history.replaceState(window.history.state, "", window.location.pathname);
  } catch {
    // Ignore history restrictions in non-browser test environments.
  }
  return rawToken;
}

export function createServers(options: ServersOptions): Servers {
  const storage = options.storage ?? localStorage;
  // Signal writes apply at the next flush; `latest` lets a save be selected right away.
  let latest = loadServers(storage);
  if (options.origin) {
    const bootstrapJwt = consumeHostedJwtFromLocation();
    if (bootstrapJwt) {
      const origin = options.origin;
      const existing = latest.servers.find((server) => server.address === origin);
      const id = existing?.id ?? originEntryId(origin);
      const saved: SavedServer = {
        id,
        name: existing?.name ?? nameFromHost(new URL(origin).host),
        address: origin,
        token: bootstrapJwt,
        displayName: existing?.displayName ?? latest.displayName ?? "",
        lastUsed: Date.now(),
      };
      latest = {
        ...latest,
        servers: existing
          ? latest.servers.map((server) => (server.id === id ? saved : server))
          : [...latest.servers, saved],
      };
      storeServers(latest, storage);
      if (!isPrefixedOrigin(origin)) {
        storage.setItem(hostedTokenKey, bootstrapJwt);
      }
    }
  }
  const [state, setState] = createSignal<SavedState>(latest, { ownedWrite: true });
  const update = (change: (previous: SavedState) => SavedState) => {
    latest = change(latest);
    setState(latest);
    storeServers(latest, storage);
  };

  const listOf = (saved: readonly SavedServer[]): readonly Server[] => {
    if (options.origin) {
      const origin = options.origin;
      const prefixed = isPrefixedOrigin(origin);
      const id = originEntryId(origin);
      const entry = saved.find((server) => server.address === origin);
      const legacy = prefixed ? "" : (storage.getItem(hostedTokenKey) ?? "");
      return [
        {
          id,
          name: nameFromHost(new URL(origin).host),
          address: origin,
          token: legacy,
          ...entry,
          kind: "origin",
        },
      ];
    }
    return [thisMac, ...saved.map((server) => ({ ...server, kind: "remote" as const }))];
  };
  const list = () => listOf(state().servers);

  const current = () => {
    const all = list();
    return all.find((server) => server.id === state().selected) ?? all[0]!;
  };

  const refreshing = new Map<string, Promise<SavedServer>>();
  const owned = (binding: SavedServer["platform"], account: PlatformAccount | null) =>
    !!binding && !!account && binding.url === account.platformUrl && binding.userId === account.user.id;
  const forgetOtherAccounts = (account: PlatformAccount | null) => {
    refreshing.clear();
    // Only platform-issued credentials belong to a cloud login. A manual server can
    // have a /w/... path too. Old platform entries without an owner must be reopened.
    const keep = (item: SavedServer) => !item.platform || owned(item.platform, account);
    // Another window may have added a manual server since this window last
    // saved its list. Purge the latest persisted list, not an older snapshot.
    const stored = loadServers(storage);
    const servers = stored.servers.filter(keep);
    const dropped = servers.length !== stored.servers.length;
    if (!dropped && latest.servers.every(keep)) return;
    const selection = (id?: string) => (servers.some((item) => item.id === id) ? id : thisMac.id);
    const displayName = stored.servers.some((item) => !keep(item) && item.displayName === stored.displayName)
      ? servers.find((item) => item.id === latest.selected)?.displayName
      : stored.displayName;
    latest = { servers, displayName, selected: selection(latest.selected) };
    setState(latest);
    if (dropped) storeServers({ servers, displayName, selected: selection(stored.selected) }, storage);
  };
  const cloud = createPlatformSession(storage, !options.origin, forgetOtherAccounts);
  if (!options.origin) forgetOtherAccounts(cloud.account());

  const resolveCloud = async (server: SavedServer): Promise<SavedServer> => {
    const account = cloud.account();
    const binding = server.platform!;
    if (!account || !cloud.current(account) || !owned(binding, account)) throw new PlatformSessionExpired();
    const saved = latest.servers.find((item) => item.id === server.id);
    if (!saved || !owned(saved.platform, account) || saved.platform?.workspaceId !== binding.workspaceId)
      throw new PlatformSessionExpired();
    if (saved.token && !jwtExpiresSoon(saved.token, 300) && !/\/w\/[A-Za-z0-9_-]+\/?$/.test(saved.address))
      return saved;
    const existing = refreshing.get(server.id);
    if (existing) return existing;
    const task = cloud
      .request(account, (signal) =>
        openPlatformWorkspaceSession(account.platformUrl, binding.workspaceId, account.token, signal),
      )
      .then((session) => {
        if (refreshing.get(server.id) !== task || !cloud.current(account)) throw new PlatformSessionExpired();
        const next = { ...saved, address: session.httpUrl.replace(/\/+$/, ""), token: session.token };
        update((previous) => ({
          ...previous,
          servers: previous.servers.map((item) =>
            item.id === server.id ? { ...item, address: next.address, token: next.token } : item,
          ),
        }));
        return next;
      })
      .finally(() => {
        if (refreshing.get(server.id) === task) refreshing.delete(server.id);
      });
    refreshing.set(server.id, task);
    return task;
  };

  return {
    cloud,
    list,
    current,
    select(id) {
      if (!listOf(latest.servers).some((server) => server.id === id)) return false;
      update((previous) => ({
        ...previous,
        selected: id,
        servers: previous.servers.map((server) =>
          server.id === id ? { ...server, lastUsed: Date.now() } : server,
        ),
      }));
      return true;
    },
    save(entry) {
      const platform = entry.platform;
      const owner = cloud.account();
      if (platform && (!owned(platform, owner) || !cloud.current(owner))) throw new PlatformSessionExpired();
      const existing = latest.servers.find((server) =>
        platform
          ? owned(server.platform, owner) && server.platform?.workspaceId === platform.workspaceId
          : !server.platform && server.address === entry.address,
      );
      const id = existing?.id ?? (options.origin ? originEntryId(options.origin) : crypto.randomUUID());
      refreshing.delete(id);
      const saved: SavedServer = {
        id,
        name: existing?.name ?? entry.name,
        address: entry.address,
        token: entry.token,
        displayName: entry.displayName,
        lastUsed: Date.now(),
        ...(platform ? { platform } : {}),
      };
      update((previous) => ({
        ...previous,
        displayName: entry.displayName,
        servers: existing
          ? previous.servers.map((server) => (server.id === id ? saved : server))
          : [...previous.servers, saved],
      }));
      if (options.origin && !isPrefixedOrigin(options.origin)) {
        storage.setItem(hostedTokenKey, entry.token);
      }
      return listOf(latest.servers).find((server) => server.id === id)!;
    },
    rename(id, name) {
      const trimmed = name.trim();
      if (!trimmed) return;
      update((previous) => ({
        ...previous,
        servers: previous.servers.map((server) => (server.id === id ? { ...server, name: trimmed } : server)),
      }));
    },
    remove(id) {
      if (options.origin) return;
      refreshing.delete(id);
      update((previous) => ({
        ...previous,
        servers: previous.servers.filter((server) => server.id !== id),
        selected: previous.selected === id ? thisMac.id : previous.selected,
      }));
    },
    displayName: () => state().displayName ?? "",
    canAdd: !options.origin,
    async endpointOf(server) {
      if (server.kind === "local") {
        if (!options.local) throw new Error("This window has no local server.");
        return options.local();
      }
      const resolved = server.kind === "remote" && server.platform ? await resolveCloud(server) : server;
      if (
        server.kind === "remote" &&
        server.platform &&
        !latest.servers.some((item) => item.id === server.id && item.token === resolved.token)
      )
        throw new PlatformSessionExpired();
      const base = resolved.address.replace(/\/+$/, "");
      const http = new URL(base);
      const wsProtocol = http.protocol === "https:" ? "wss:" : "ws:";
      const ws = `${wsProtocol}//${http.host}${http.pathname.replace(/\/+$/, "")}/ws`;
      return { http: base, ws, token: resolved.token };
    },
  };
}
