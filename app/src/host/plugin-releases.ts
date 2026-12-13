import { bearerHeaders } from "./auth";
import { endpointUrl, type Endpoint } from "./endpoint";

/**
 * The window's side of the server's release-build routes (packages/server/PLUGINS.md,
 * "Installing or removing release builds"). Every call goes to the server the
 * endpoint names, with that endpoint's bearer key: the connected server for the
 * page's own lists, or the desktop's own Runner for "On this machine".
 *
 * Every function resolves to a value the page can show, and throws only when the
 * request itself could not be made or read (offline, timed out, aborted).
 */

/** Where an installed plugin's build came from, as the catalog reports it. */
export interface PluginSource {
  repo: string;
  release: string;
}

export interface AvailablePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  depends: string[];
  size: number;
  installed: { version: string; source?: PluginSource } | null;
}

export interface AvailableRelease {
  release: string;
  plugins: AvailablePlugin[];
}

export interface InstallResult {
  id: string;
  version?: string;
  status: "installed" | "unchanged" | "removed" | "failed";
  reason?: string;
}

/** A finished request: per-plugin results, or one error from before there were any. */
export type BatchOutcome = { ok: boolean; release?: string; results: InstallResult[]; error?: string };

export type Lookup<T> = { ok: true; value: T } | { ok: false; error: string };

// A release download and reload can take a while on a slow link; a read should not.
const READ_TIMEOUT = 30_000;
const CHANGE_TIMEOUT = 5 * 60_000;

async function call(
  endpoint: Endpoint,
  path: string,
  signal: AbortSignal,
  body?: object,
): Promise<{ status: number; value: Record<string, unknown> }> {
  const response = await fetch(endpointUrl(endpoint.http, path), {
    method: body ? "POST" : "GET",
    headers: { ...bearerHeaders(endpoint.token), ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(body ? CHANGE_TIMEOUT : READ_TIMEOUT)]),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  const value = await response.json().catch(() => ({}));
  return { status: response.status, value: value && typeof value === "object" ? value : {} };
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The server's own words when it sent some, else a line for the status code. */
function errorText(status: number, value: Record<string, unknown>): string {
  const error = text(value.error);
  if (error) return error;
  if (status === 401) return "This device’s key was refused.";
  if (status === 403) return "Only the server’s owner can install or remove plugins.";
  if (status === 409) return "Another install or remove is running. Try again when it finishes.";
  return `The server answered ${status}.`;
}

export function readSource(value: unknown): PluginSource | undefined {
  if (!value || typeof value !== "object") return;
  const { repo, release } = value as Record<string, unknown>;
  return typeof repo === "string" && typeof release === "string" && repo ? { repo, release } : undefined;
}

function readAvailable(value: Record<string, unknown>): AvailableRelease {
  const plugins = (Array.isArray(value.plugins) ? value.plugins : []).flatMap((item): AvailablePlugin[] => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const id = text(entry.id);
    if (!id) return [];
    const installed = entry.installed as Record<string, unknown> | null | undefined;
    return [
      {
        id,
        name: text(entry.name) || id,
        version: text(entry.version),
        description: text(entry.description),
        depends: Array.isArray(entry.depends) ? entry.depends.filter((d) => typeof d === "string") : [],
        size: typeof entry.size === "number" ? entry.size : 0,
        installed: installed
          ? { version: text(installed.version), source: readSource(installed.source) }
          : null,
      },
    ];
  });
  return { release: text(value.release), plugins };
}

function readResults(value: Record<string, unknown>): InstallResult[] {
  return (Array.isArray(value.results) ? value.results : []).flatMap((item): InstallResult[] => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const id = text(entry.id);
    const status = text(entry.status);
    if (!id || !["installed", "unchanged", "removed", "failed"].includes(status)) return [];
    return [
      {
        id,
        version: text(entry.version) || undefined,
        status: status as InstallResult["status"],
        reason: text(entry.reason) || undefined,
      },
    ];
  });
}

/** `GET /plugins/available`: what a repository's release offers, with what is installed. */
export async function availablePlugins(
  endpoint: Endpoint,
  location: { repo: string; tag?: string },
  signal: AbortSignal,
): Promise<Lookup<AvailableRelease>> {
  const query = new URLSearchParams({ repo: location.repo });
  if (location.tag) query.set("tag", location.tag);
  const { status, value } = await call(endpoint, `/plugins/available?${query}`, signal);
  if (status !== 200) return { ok: false, error: errorText(status, value) };
  return { ok: true, value: readAvailable(value) };
}

/** `POST /plugins/install`. An empty `plugins` list installs the whole release. */
export async function installPlugins(
  endpoint: Endpoint,
  request: { repo: string; tag?: string; plugins: string[] },
  signal: AbortSignal,
): Promise<BatchOutcome> {
  const body = { repo: request.repo, plugins: request.plugins, ...(request.tag && { tag: request.tag }) };
  const { status, value } = await call(endpoint, "/plugins/install", signal, body);
  const results = readResults(value);
  return {
    ok: status === 200,
    release: text(value.release) || undefined,
    results,
    error: status === 200 || results.length > 0 ? undefined : errorText(status, value),
  };
}

/** `POST /plugins/remove`. A refusal (for example another plugin needs it) comes back per id. */
export async function removePlugins(
  endpoint: Endpoint,
  plugins: string[],
  signal: AbortSignal,
): Promise<BatchOutcome> {
  const { status, value } = await call(endpoint, "/plugins/remove", signal, { plugins });
  const results = readResults(value);
  return {
    ok: status === 200,
    results,
    error: status === 200 || results.length > 0 ? undefined : errorText(status, value),
  };
}

/** The viewer's role on this server (`GET /account`); undefined when it can't be read. */
export async function viewerRole(endpoint: Endpoint, signal: AbortSignal): Promise<string | undefined> {
  const { status, value } = await call(endpoint, "/account", signal);
  return status === 200 ? text(value.role) || undefined : undefined;
}

/** `owner/repo`, the shape the server accepts; GitHub's own URL is accepted and trimmed to it. */
export function normalizeRepo(input: string): string | undefined {
  const trimmed = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(trimmed) ? trimmed : undefined;
}
