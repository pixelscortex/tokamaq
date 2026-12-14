import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function discoveryFiles(): string[] {
  const { TOKAMAQ_DEVTOOLS_FILE, TOKAMAQ_SERVER_DIR, XDG_DATA_HOME, LOCALAPPDATA } = process.env;
  if (TOKAMAQ_DEVTOOLS_FILE) return [TOKAMAQ_DEVTOOLS_FILE];
  if (TOKAMAQ_SERVER_DIR) return [join(TOKAMAQ_SERVER_DIR, "devtools.json")];
  return ["Tokamaq.dev", "Tokamaq"].map((app) => {
    if (process.platform === "darwin") {
      return join(homedir(), "Library/Application Support", "com.pixelscortex." + app, "devtools.json");
    }
    if (process.platform === "win32") {
      return join(
        LOCALAPPDATA || join(homedir(), "AppData/Local"),
        "pixelscortex",
        app,
        "data",
        "devtools.json",
      );
    }
    return join(XDG_DATA_HOME || join(homedir(), ".local/share"), app.toLowerCase(), "devtools.json");
  });
}

function discover(): { url: string; token: string } {
  for (const file of discoveryFiles()) {
    if (!existsSync(file)) continue;
    let data;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error("Cannot read DevTools discovery file: " + file);
    }
    const { pid, url, token } = data ?? {};
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof token !== "string" ||
      !token ||
      typeof url !== "string" ||
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url)
    ) {
      throw new Error("Invalid DevTools discovery file: " + file);
    }
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
    }
    return { url, token };
  }
  throw new Error(
    "No running Tokamaq bridge found. Open the desktop app and enable Settings → DevTools bridge.",
  );
}

type Context = {
  pathname: string | null;
  serverName: string | null;
  serverKind: string | null;
  connectionState: string | null;
};
type Details = Record<string, unknown>;
type Event = {
  seq: number;
  timestampMs: number;
  kind: string;
  level: string;
  message?: string;
  durationMs?: number;
};
type UiEvent = Event & {
  source: "ui";
  region?: string;
  opId?: string;
  name?: string;
  status?: number;
  detail?: Details;
};
type RustEvent = Event & {
  service: string;
  target: string;
  name: string;
  traceId?: string;
  spanId?: string;
  fields?: Details;
};
type Health = {
  pid: number;
  version: string;
  enabled: boolean;
  webviewConnected: boolean;
  lastHeartbeatMs: number | null;
  heartbeatAgeMs: number | null;
  pendingOps: number;
  eventCount: number;
  context: Context;
};
type Explanation = Pick<Health, "webviewConnected" | "heartbeatAgeMs" | "context"> & {
  stale: boolean;
  pendingOperations: {
    opId: string;
    region: string | null;
    name: string;
    ageMs: number;
    detail: Details | null;
  }[];
  recentErrors: UiEvent[];
  recentEvents: UiEvent[];
};
type Events = {
  uiEvents: UiEvent[];
  uiDropped: number;
  uiLatestSeq: number;
  rust: { events: RustEvent[]; dropped: number; latestSeq: number } | null;
};
type Page = { shell: Details; dom: Details };
type Component = { ref: string; component: string; actions: string[] } & Details;
export type Step = { ref: string; action: string; args?: unknown[] };
export type EventOptions = { after?: number; limit?: number; source?: "ui" | "rust" | "all" };
export type Query = { text?: string; within?: string; kind?: string };

async function request(path: string, body?: Details) {
  const { url, token } = discover();
  const response = await fetch(new URL(path, url), {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const failure = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw new Error(`DevTools HTTP ${response.status}: ${failure?.error ?? response.statusText}`);
  }
  return response;
}

async function json<T>(path: string, body?: Details) {
  const response = await request(path, body);
  return (await response.json()) as ({ ok: true } & T) | { ok: false; error?: string; result?: Details };
}

export const client = {
  health: () => json<Health>("/health"),
  async export() {
    const response = await request("/export");
    return Buffer.from(await response.arrayBuffer());
  },
  explain(region?: string) {
    return json<Explanation>(region ? "/explain?region=" + encodeURIComponent(region) : "/explain");
  },
  events({ after, limit, source }: EventOptions = {}) {
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(after));
    if (limit !== undefined) params.set("limit", String(limit));
    if (source) params.set("source", source);
    return json<Events>("/events?" + params);
  },
  snapshot: () => json<Page & { components: Component[] }>("/ui/snapshot", {}),
  query: (query: Query = {}) => json<{ result: Component[] }>("/ui/query", query),
  act: (steps: Step[]) => json<Page & { result: Details }>("/ui/act", { steps }),
  navigate: (href: string, serverId?: string) => json<Page>("/ui/navigate", { href, serverId }),
  async capture() {
    const response = await request("/ui/capture");
    return Buffer.from(await response.arrayBuffer());
  },
};

function isStep(step: Step) {
  return (
    typeof step?.ref === "string" &&
    typeof step.action === "string" &&
    (step.args === undefined || Array.isArray(step.args))
  );
}

function eventOptions({ after, limit, source }: Details): EventOptions {
  if (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0))
    throw new Error("after must be a non-negative integer.");
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1))
    throw new Error("limit must be a positive integer.");
  if (source !== undefined && source !== "ui" && source !== "rust" && source !== "all")
    throw new Error("source must be ui, rust or all.");
  return { after, limit, source };
}

export function runTool(name: string, args: Details) {
  function string(key: string) {
    const value = args[key];
    if (value !== undefined && typeof value !== "string") throw new Error(key + " must be a string.");
    return value;
  }
  switch (name) {
    case "health":
      return client.health();
    case "explain":
      return client.explain(string("region"));
    case "events":
      return client.events(eventOptions(args));
    case "export":
      return client.export();
    case "snapshot":
      return client.snapshot();
    case "query":
      return client.query({ text: string("text"), within: string("within"), kind: string("kind") });
    case "act": {
      const { steps } = args;
      if (!Array.isArray(steps) || !steps.length || !steps.every(isStep))
        throw new Error("Expected an array of { ref, action, args? } steps.");
      return client.act(steps);
    }
    case "navigate": {
      const href = string("href");
      if (!href) throw new Error("Expected a navigation path.");
      return client.navigate(href, string("serverId"));
    }
    case "capture":
      return client.capture();
    default:
      throw new Error("Unknown tool: " + name);
  }
}
