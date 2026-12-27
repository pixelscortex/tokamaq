import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { createAgent, type AgentStep } from "@ui-sdk/solid/agent";
import { untrack } from "solid-js";
import {
  errorFields,
  flushDevtoolsHeartbeat,
  recordUiEvent,
  setDevtoolsContextGetter,
  setDevtoolsSink,
  type UiContextSummary,
  type UiEventPayload,
} from "./recorder";

export interface ShellInspector {
  context(): UiContextSummary;
  metadata(): Record<string, unknown>;
  navigate(href: string): void;
  switchServer?(id: string): void;
}

interface DevtoolsCommand {
  id: number;
  method: string;
  payload: Record<string, unknown>;
}

let installed = false;
let shellInspector: ShellInspector | undefined;

export function registerShellInspector(inspector: ShellInspector | undefined): void {
  shellInspector = inspector;
  setDevtoolsContextGetter(inspector ? () => inspector.context() : undefined);
  if (inspector) untrack(flushDevtoolsHeartbeat);
}

function collectDomSummary() {
  const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
    .map((el) => el.textContent?.trim())
    .filter((text): text is string => Boolean(text))
    .slice(0, 10);
  const headings = Array.from(document.querySelectorAll("h1, h2"))
    .map((el) => el.textContent?.trim())
    .filter((text): text is string => Boolean(text))
    .slice(0, 15);
  const busyNodes = document.querySelectorAll('[aria-busy="true"]').length;
  const links = Array.from(document.querySelectorAll("aside a, nav a"))
    .map((el) => ({
      text: el.textContent?.trim() ?? "",
      href: el.getAttribute("href") ?? "",
      current: el.getAttribute("aria-current") ?? undefined,
    }))
    .filter((item) => item.text.length > 0)
    .slice(0, 50);
  return {
    title: document.title,
    url: window.location.pathname + window.location.search,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    headings,
    alerts,
    busyNodes,
    links,
  };
}

function inspectPage() {
  return { shell: shellInspector?.metadata() ?? {}, dom: collectDomSummary() };
}

function navigate({ href, serverId }: Record<string, unknown>) {
  if (!shellInspector) throw new Error("The shell is not mounted.");
  if (typeof href !== "string" || !href.startsWith("/") || /^\/[\\/]/.test(href)) {
    throw new Error("Expected an app path.");
  }
  if (typeof serverId === "string" && serverId) shellInspector.switchServer?.(serverId);
  shellInspector.navigate(href);
  return { ok: true, ...inspectPage() };
}

async function handleCommand(agent: ReturnType<typeof createAgent>, cmd: DevtoolsCommand) {
  try {
    switch (cmd.method) {
      case "snapshot": {
        return { ok: true, ...inspectPage(), components: agent.snapshot() };
      }
      case "query": {
        const args = cmd.payload as { text?: string; within?: string; kind?: string };
        const result = await agent.query(args);
        return "error" in result ? { ok: false, error: result.error } : { ok: true, result };
      }
      case "act": {
        const { steps } = cmd.payload;
        if (!Array.isArray(steps) || !steps.length) throw new Error("Expected an array of action steps.");
        const result = await agent.act({ steps: steps as AgentStep[] });
        return { ok: result.ok, result, ...inspectPage() };
      }
      case "navigate":
        return navigate(cmd.payload);
      default:
        return { ok: false, error: `Unknown devtools method: ${cmd.method}` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

function installGlobalErrorProbes(): void {
  window.addEventListener("error", (event) => {
    recordUiEvent({
      kind: "window.error",
      level: "error",
      name: event.error instanceof Error ? event.error.name : "uncaught_error",
      message: event.message || "Uncaught error",
      stack: event.error instanceof Error ? event.error.stack : undefined,
      detail: {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      },
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = errorFields(event.reason);
    recordUiEvent({
      kind: "window.unhandledrejection",
      level: "error",
      name: reason.name ?? "unhandled_rejection",
      message: reason.message || "Unhandled promise rejection",
      stack: reason.stack,
    });
  });
  // Forward the original call unchanged. Never serialize arbitrary console objects.
  const report = window.console.error.bind(window.console);
  window.console.error = (...args: unknown[]) => {
    report(...args);
    const first = args[0];
    const message =
      first instanceof Error ? first.message : typeof first === "string" ? first : "Console error";
    const cause = args.find((arg) => arg instanceof Error);
    recordUiEvent({ kind: "console.error", level: "error", name: cause?.name, message, stack: cause?.stack });
  };
}

export function installDevtoolsBridge(): void {
  if (installed || typeof window === "undefined" || !isTauri()) return;
  installed = true;
  installGlobalErrorProbes();

  // The agent must observe components from the first render.
  const agent = createAgent();

  setDevtoolsSink((events: UiEventPayload[], context?: UiContextSummary) => {
    void invoke("devtools_push", { events, context }).catch(() => {});
  });

  const channel = new Channel<DevtoolsCommand>();
  channel.onmessage = (cmd) => {
    void handleCommand(agent, cmd).then((result) =>
      invoke("devtools_reply", { id: cmd.id, result }).catch(() => {}),
    );
  };

  void invoke("devtools_attach", { channel })
    .then(() => flushDevtoolsHeartbeat())
    .catch(() => {});

  setInterval(() => flushDevtoolsHeartbeat(), 2_000);
}

export interface NativeDevtoolsStatus {
  enabled: boolean;
  url: string | null;
  discoveryPath: string | null;
  webviewConnected: boolean;
}

export async function getDevtoolsStatus(): Promise<NativeDevtoolsStatus | undefined> {
  if (!isTauri()) return undefined;
  return invoke<NativeDevtoolsStatus>("devtools_status").catch(() => undefined);
}

export async function setDevtoolsEnabled(enabled: boolean): Promise<NativeDevtoolsStatus | undefined> {
  if (!isTauri()) return undefined;
  return invoke<NativeDevtoolsStatus>("devtools_set_enabled", { enabled }).catch(() => undefined);
}
