import { invoke, isTauri } from "@tauri-apps/api/core";

export type Endpoint = { http: string; ws: string; token: string | null };

/**
 * Resolve an absolute or server-root path against an endpoint base URL while
 * preserving any path prefix (such as `/w/<workspaceId>` on a shared edge origin).
 */
export function endpointUrl(base: string, path: string): URL {
  if (/^https?:\/\//i.test(path)) return new URL(path);
  const cleanBase = base.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return new URL(`${cleanBase}${cleanPath}`);
}

export const hosted = () => !isTauri() && !import.meta.env.DEV && !import.meta.env.VITE_TOKAMAQ_HTTP;
export const hostedTokenKey = "tokamaq.access-token";

type RemoteRunner = { origin: string; key: string };
let settingRemote: Promise<number | null> = Promise.resolve(null);

/** Keep switches and disconnects in order while the native side registers the Runner. */
export function setRemoteRunner(remote: RemoteRunner | null) {
  settingRemote = settingRemote
    .catch(() => null)
    .then(() => invoke<number | null>("tokamaq_set_remote_runner", { remote }));
  return settingRemote;
}

export function waitRemoteRunner(revision: number) {
  return invoke<"registered" | "pending" | "superseded">("tokamaq_wait_remote_runner", { revision });
}

export async function endpoint(): Promise<Endpoint> {
  if (isTauri()) return invoke<Endpoint>("tokamaq_endpoint");
  const http = new URL(
    import.meta.env.VITE_TOKAMAQ_HTTP || (hosted() ? window.location.origin : "http://127.0.0.1:43123"),
  );
  const ws = new URL("/ws", http);
  ws.protocol = http.protocol === "https:" ? "wss:" : "ws:";
  return {
    http: http.toString().replace(/\/$/, ""),
    ws: ws.toString(),
    token: hosted() ? localStorage.getItem(hostedTokenKey) : import.meta.env.VITE_TOKAMAQ_TOKEN || null,
  };
}
