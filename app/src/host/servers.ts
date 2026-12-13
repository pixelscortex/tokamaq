import { createSignal, type Accessor } from "solid-js";
import { jwtExpiresSoon, loadPlatformAccount, openPlatformWorkspaceSession } from "./cloud";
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
    platform?: { url: string; workspaceId: string };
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

function consumeHostedJwtFromLocation(origin: string): string | undefined {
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
    const bootstrapJwt = consumeHostedJwtFromLocation(options.origin);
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

  const refreshing = new Map<string, Promise<{ address: string; token: string }>>();

  const refreshCloudSession = (server: SavedServer): Promise<{ address: string; token: string }> => {
    const existing = refreshing.get(server.id);
    if (existing) return existing;
    const task = (async () => {
      const account = loadPlatformAccount(storage);
      if (!account) return { address: server.address, token: server.token };
      const base = server.address.replace(/\/+$/, "");
      let workspaceId = server.platform?.url === account.platformUrl ? server.platform.workspaceId : undefined;
      if (!workspaceId) {
        try {
          const match = new URL(base).pathname.match(/^\/w\/([A-Za-z0-9_-]+)$/);
          workspaceId = match?.[1];
        } catch {
          workspaceId = undefined;
        }
      }
      if (!workspaceId) return { address: server.address, token: server.token };
      try {
        const refreshed = await openPlatformWorkspaceSession(account.platformUrl, workspaceId, account.token);
        const nextAddress = refreshed.httpUrl.replace(/\/+$/, "");
        const nextPlatform = { url: account.platformUrl, workspaceId };
        update((previous) => ({
          ...previous,
          servers: previous.servers.map((item) =>
            item.id === server.id
              ? { ...item, address: nextAddress, token: refreshed.token, platform: nextPlatform }
              : item,
          ),
        }));
        return { address: nextAddress, token: refreshed.token };
      } catch {
        return { address: server.address, token: server.token };
      }
    })().finally(() => {
      refreshing.delete(server.id);
    });
    refreshing.set(server.id, task);
    return task;
  };

  return {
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
      const existing = latest.servers.find((server) => server.address === entry.address);
      const id = existing?.id ?? (options.origin ? originEntryId(options.origin) : crypto.randomUUID());
      const platform = entry.platform ?? existing?.platform;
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
      const isLegacyPathPrefix = /\/w\/[A-Za-z0-9_-]+\/?$/.test(server.address);
      const resolved =
        server.kind === "remote" && (isLegacyPathPrefix || jwtExpiresSoon(server.token, 300))
          ? await refreshCloudSession(server)
          : { address: server.address, token: server.token };
      const base = resolved.address.replace(/\/+$/, "");
      const http = new URL(base);
      const wsProtocol = http.protocol === "https:" ? "wss:" : "ws:";
      const ws = `${wsProtocol}//${http.host}${http.pathname.replace(/\/+$/, "")}/ws`;
      return { http: base, ws, token: resolved.token };
    },
  };
}
