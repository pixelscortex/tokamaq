export interface UiEventPayload {
  kind: string;
  level?: "debug" | "info" | "warn" | "error";
  region?: string;
  opId?: string;
  name?: string;
  message?: string;
  status?: number;
  durationMs?: number;
  detail?: Record<string, unknown>;
  stack?: string;
  /** The plugin a failure belongs to, when known. */
  plugin?: string;
}

export interface UiContextSummary {
  pathname?: string;
  serverName?: string;
  serverKind?: string;
  connectionState?: string;
}

type Sink = (events: UiEventPayload[], context?: UiContextSummary) => void;

const MAX_LOCAL_EVENTS = 500;
const MAX_STACK = 16_000;
const queue: UiEventPayload[] = [];
const recent: Array<UiEventPayload & { timestampMs: number }> = [];
let sink: Sink | undefined;
let contextGetter: (() => UiContextSummary) | undefined;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let opCounter = 0;

export function setDevtoolsSink(next: Sink | undefined): void {
  sink = next;
  if (sink && queue.length > 0) flushNow();
}

export function setDevtoolsContextGetter(getter: (() => UiContextSummary) | undefined): void {
  contextGetter = getter;
}

export function recordUiEvent(event: UiEventPayload): void {
  const safe = sanitizeEvent(event);
  recent.push({ ...safe, timestampMs: Date.now() });
  while (recent.length > MAX_LOCAL_EVENTS) recent.shift();
  if (!sink) return;
  queue.push(safe);
  if (!flushTimer) {
    flushTimer = setTimeout(flushNow, 50);
  }
}

export function flushDevtoolsHeartbeat(): void {
  if (!sink) return;
  const batch = queue.splice(0, queue.length);
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  sink(batch, contextGetter?.());
}

function flushNow(): void {
  flushTimer = undefined;
  if (!sink) return;
  const batch = queue.splice(0, queue.length);
  if (batch.length === 0) return;
  sink(batch, contextGetter?.());
}

export interface OperationHandle {
  readonly opId: string;
  end(meta?: { status?: number; message?: string; detail?: Record<string, unknown> }): void;
  abort(reason: string, meta?: { status?: number; detail?: Record<string, unknown> }): void;
  fail(message: string, meta?: { status?: number; detail?: Record<string, unknown> }): void;
}

export function beginUiOperation(
  region: string,
  name: string,
  detail?: Record<string, unknown>,
): OperationHandle {
  const opId = `op_${++opCounter}_${Date.now().toString(36)}`;
  const started = performance.now();
  let settled = false;
  recordUiEvent({ kind: "op.start", level: "info", region, opId, name, detail });
  const elapsed = () => Math.round((performance.now() - started) * 100) / 100;
  return {
    opId,
    end(meta) {
      if (settled) return;
      settled = true;
      recordUiEvent({
        kind: "op.end",
        level: meta?.status && meta.status >= 400 ? "warn" : "info",
        region,
        opId,
        name,
        status: meta?.status,
        message: meta?.message,
        durationMs: elapsed(),
        detail: meta?.detail,
      });
    },
    abort(reason, meta) {
      if (settled) return;
      settled = true;
      recordUiEvent({
        kind: "op.abort",
        level: "warn",
        region,
        opId,
        name,
        message: reason || "aborted",
        status: meta?.status,
        durationMs: elapsed(),
        detail: meta?.detail,
      });
    },
    fail(message, meta) {
      if (settled) return;
      settled = true;
      recordUiEvent({
        kind: "op.error",
        level: "error",
        region,
        opId,
        name,
        status: meta?.status,
        message,
        durationMs: elapsed(),
        detail: meta?.detail,
      });
    },
  };
}

export function getRecentUiEvents(): ReadonlyArray<UiEventPayload & { timestampMs: number }> {
  return recent;
}

/** WebKit stacks omit the message; V8 stacks start with it. */
export function errorFields(cause: unknown): Pick<UiEventPayload, "name" | "message" | "stack"> {
  if (!(cause instanceof Error)) return { message: String(cause) };
  return { name: cause.name, message: cause.message, stack: cause.stack };
}

function redact(text: string | undefined, limit: number) {
  return text?.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, limit);
}

function sanitizeEvent(event: UiEventPayload): UiEventPayload {
  return {
    ...event,
    message: redact(event.message, 400),
    stack: redact(event.stack, MAX_STACK),
    detail: event.detail ? sanitizeRecord(event.detail) : undefined,
  };
}

function sanitizeRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "hasToken" && typeof v === "boolean") {
      out[k] = v;
    } else if (/token|secret|password|authorization|bearer|cookie/i.test(k)) {
      out[k] = "[redacted]";
    } else if (typeof v === "string") {
      out[k] = v.length > 300 ? `${v.slice(0, 300)}…` : v;
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 20);
    } else if (v && typeof v === "object") {
      out[k] = sanitizeRecord(v as Record<string, unknown>);
    }
  }
  return out;
}
