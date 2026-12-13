/**
 * Optional, vendor-neutral Tokamaq Platform discovery client.
 * Never hardcodes a single server: callers pass any platform URL (defaulting to
 * VITE_TOKAMAQ_CLOUD_URL only when configured at build time).
 */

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

export const defaultPlatformUrl = (): string =>
  (import.meta.env.VITE_TOKAMAQ_CLOUD_URL || "").trim().replace(/\/+$/, "");

export function platformLoginUrl(platformUrl: string, desktopRedirect?: string): string {
  const base = platformUrl.trim().replace(/\/+$/, "");
  const url = new URL(`${base}/auth/login`);
  if (desktopRedirect) url.searchParams.set("desktop_redirect", desktopRedirect);
  return url.toString();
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
  if (!res.ok) throw new Error(`Platform workspaces failed (${res.status})`);
  const data = (await res.json()) as { workspaces?: PlatformWorkspace[] };
  return data.workspaces ?? [];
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
    body: JSON.stringify({ deviceName: "Tokamaq App" }),
    signal,
  });
  if (!res.ok) throw new Error(`Workspace session exchange failed (${res.status})`);
  return (await res.json()) as PlatformWorkspaceSession;
}
