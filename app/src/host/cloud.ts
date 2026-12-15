/**
 * Optional, vendor-neutral Tokamaq Platform discovery and desktop sign-in client.
 * Never hardcodes a single server: callers pass any platform URL (defaulting to
 * VITE_TOKAMAQ_CLOUD_URL only when configured at build time).
 */
import { invoke, isTauri } from "@tauri-apps/api/core";

export interface PlatformUser {
  id: string;
  email: string;
  name: string;
}

export interface PlatformAccount {
  platformUrl: string;
  token: string;
  user: PlatformUser;
}

export interface PlatformWorkspace {
  id: string;
  name: string;
  role: "owner" | "admin" | "member";
  status: "provisioning" | "ready" | "error";
  httpUrl: string;
  wsUrl: string;
  region: string | null;
  storageBytes: number;
  createdAt: string;
}

export interface PlatformWorkspaceSession {
  workspaceId: string;
  name: string;
  httpUrl: string;
  wsUrl: string;
  token: string;
  expiresIn: number;
}

export const ACCOUNT_STORAGE_KEY = "tokamaq.platform-account";

export class PlatformSessionExpired extends Error {
  constructor() {
    super("Platform session expired");
  }
}

export const defaultPlatformUrl = (): string =>
  (import.meta.env.VITE_TOKAMAQ_CLOUD_URL || "").trim().replace(/\/+$/, "");

export function loadPlatformAccount(storage: Storage = localStorage): PlatformAccount | null {
  try {
    const raw = storage.getItem(ACCOUNT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PlatformAccount>;
    if (
      typeof parsed?.platformUrl === "string" &&
      typeof parsed?.token === "string" &&
      parsed.user &&
      typeof parsed.user.id === "string" &&
      typeof parsed.user.email === "string"
    ) {
      return {
        platformUrl: parsed.platformUrl.replace(/\/+$/, ""),
        token: parsed.token,
        user: {
          id: parsed.user.id,
          email: parsed.user.email,
          name: typeof parsed.user.name === "string" ? parsed.user.name : parsed.user.email,
        },
      };
    }
  } catch {
    // Ignore corrupt local storage entry.
  }
  return null;
}

export function savePlatformAccount(account: PlatformAccount, storage: Storage = localStorage): void {
  storage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account));
}

export function clearPlatformAccount(storage: Storage = localStorage): void {
  storage.removeItem(ACCOUNT_STORAGE_KEY);
}

/**
 * Client-side check for whether a JWT is expired or within `skewSeconds` of expiring.
 * Returns false for non-JWT tokens (such as static device keys).
 */
export function jwtExpiresSoon(token: string, skewSeconds = 300): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof payload.exp !== "number") return false;
    return payload.exp <= Math.floor(Date.now() / 1000) + skewSeconds;
  } catch {
    return false;
  }
}

export function platformLoginUrl(platformUrl: string, desktopRedirect?: string): string {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const url = new URL(`${base}/auth/login`);
  if (desktopRedirect) url.searchParams.set("desktop_redirect", desktopRedirect);
  return url.toString();
}

export async function fetchPlatformMe(
  platformUrl: string,
  sessionToken: string,
  signal?: AbortSignal,
): Promise<PlatformUser> {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const res = await fetch(`${base}/me`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${sessionToken}`,
    },
    credentials: "omit",
    signal,
  });
  if (res.status === 401) throw new PlatformSessionExpired();
  if (!res.ok) throw new Error(`Platform profile failed (${res.status})`);
  const data = (await res.json()) as { user?: PlatformUser };
  if (!data.user?.id) throw new Error("Invalid platform profile response");
  return data.user;
}

export async function listPlatformWorkspaces(
  platformUrl: string,
  sessionToken?: string,
  signal?: AbortSignal,
): Promise<PlatformWorkspace[]> {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const res = await fetch(`${base}/me/workspaces`, {
    headers,
    credentials: sessionToken ? "omit" : "include",
    signal,
  });
  if (res.status === 401) throw new PlatformSessionExpired();
  if (!res.ok) throw new Error(`Platform workspaces failed (${res.status})`);
  const data = (await res.json()) as { workspaces?: PlatformWorkspace[] };
  return data.workspaces ?? [];
}

export async function createPlatformWorkspace(
  platformUrl: string,
  sessionToken: string,
  name: string,
  signal?: AbortSignal,
): Promise<PlatformWorkspace> {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const res = await fetch(`${base}/me/workspaces`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessionToken}`,
    },
    credentials: "omit",
    body: JSON.stringify({ name }),
    signal,
  });
  if (res.status === 401) throw new PlatformSessionExpired();
  if (!res.ok) throw new Error(`Create workspace failed (${res.status})`);
  const data = (await res.json()) as { workspace?: PlatformWorkspace };
  if (!data.workspace?.id) throw new Error("Invalid create workspace response");
  return data.workspace;
}

export async function renamePlatformWorkspace(
  platformUrl: string,
  sessionToken: string,
  workspaceId: string,
  name: string,
  signal?: AbortSignal,
): Promise<PlatformWorkspace> {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const res = await fetch(`${base}/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "PATCH",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessionToken}`,
    },
    credentials: "omit",
    body: JSON.stringify({ name }),
    signal,
  });
  if (res.status === 401) throw new PlatformSessionExpired();
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `Rename workspace failed (${res.status})`);
  }
  const data = (await res.json()) as { workspace?: PlatformWorkspace };
  if (!data.workspace?.id) throw new Error("Invalid rename workspace response");
  return data.workspace;
}

export async function openPlatformWorkspaceSession(
  platformUrl: string,
  workspaceId: string,
  sessionToken?: string,
  signal?: AbortSignal,
): Promise<PlatformWorkspaceSession> {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const res = await fetch(`${base}/workspaces/${encodeURIComponent(workspaceId)}/session`, {
    method: "POST",
    headers,
    credentials: sessionToken ? "omit" : "include",
    body: JSON.stringify({ deviceName: isTauri() ? "Tokamaq Desktop" : "Tokamaq App" }),
    signal,
  });
  if (res.status === 401) throw new PlatformSessionExpired();
  if (!res.ok) throw new Error(`Workspace session exchange failed (${res.status})`);
  const session = (await res.json()) as PlatformWorkspaceSession;
  if (session.workspaceId !== workspaceId || !session.httpUrl || !session.token)
    throw new Error("Invalid workspace session response");
  return session;
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function desktopSignIn(platformUrl: string, signal?: AbortSignal): Promise<PlatformAccount> {
  const cleanUrl = platformUrl.trim().replace(/\/+$/, "");
  if (!isTauri()) {
    throw new Error("Desktop sign-in is only available in the Tokamaq desktop app.");
  }
  const state = randomState();
  const token = await invoke<string>("platform_sign_in", { platformUrl: cleanUrl, state });
  const user = await fetchPlatformMe(cleanUrl, token, signal);
  return { platformUrl: cleanUrl, token, user };
}
