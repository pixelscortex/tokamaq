import { beginUiOperation } from "../devtools/recorder";
import { bearerHeaders } from "./auth";
import { endpointUrl, type Endpoint } from "./endpoint";

export interface FieldSpec {
  name: string;
  typeLabel: string;
  validator: string;
  optional: boolean;
  refTarget?: string;
  indexedBy: string[];
}

export interface IndexSpec {
  name: string;
  fields: string[];
  unique: boolean;
}

export interface TableSummary {
  plugin: string;
  table: string;
  rowCount: number;
  fields: FieldSpec[];
  indexes: IndexSpec[];
}

export interface PluginTableGroup {
  id: string;
  title: string;
  version?: string;
  tables: TableSummary[];
}

export interface DistinctCount {
  value: unknown;
  count: number;
}

export type FilterOp = "eq" | "neq" | "contains" | "gt" | "gte" | "lt" | "lte";

export interface TableFilter {
  field: string;
  op: FilterOp;
  value: string;
}

export interface TableRowsResponse {
  plugin: string;
  pluginTitle: string;
  pluginVersion?: string;
  table: string;
  rows: Record<string, unknown>[];
  totalCount: number;
  matchedCount: number;
  hasMore: boolean;
  nextOffset?: number;
  durationMs: number;
  fields: FieldSpec[];
  indexes: IndexSpec[];
  distinctValues: DistinctCount[];
}

export interface RecordLookupResponse {
  id: string;
  plugin: string;
  table: string;
  record: Record<string, unknown> | null;
}

export type DatabaseResult<T> = { ok: true; data: T } | { ok: false; forbidden?: boolean; error: string };

function withTimeout(signal: AbortSignal, ms: number) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal.aborted) {
    ctrl.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timeout = new Error("Request timed out");
  const timer = setTimeout(() => ctrl.abort(timeout), ms);
  return {
    signal: ctrl.signal,
    timedOut: () => ctrl.signal.reason === timeout,
    done: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

async function readJson<T>(endpoint: Endpoint, url: URL, signal: AbortSignal): Promise<DatabaseResult<T>> {
  const op = beginUiOperation("shell.database", "GET", {
    path: url.pathname,
    origin: url.origin,
    hasToken: Boolean(endpoint.token),
  });
  const req = withTimeout(signal, 15_000);
  let status: number | undefined;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: bearerHeaders(endpoint.token),
      signal: req.signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    status = response.status;
    if (status === 401 || status === 403) {
      op.end({ status });
      return { ok: false, forbidden: true, error: "Only workspace owners can inspect the database." };
    }
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      req.signal.throwIfAborted();
      op.end({ status });
      const kind = typeof body?.kind === "string" ? body.kind : `Request failed (${response.status})`;
      return { ok: false, error: kind };
    }
    const data = (await response.json()) as T;
    op.end({ status });
    return { ok: true, data };
  } catch (err) {
    if (req.signal.aborted) {
      const message = req.timedOut() ? "Request timed out" : "Aborted by caller";
      op.abort(message, { status });
      return { ok: false, error: message };
    }
    const message = err instanceof Error && err.message ? err.message : "Could not reach the server.";
    op.fail(endpoint.token ? message.replaceAll(endpoint.token, "[redacted]") : message, { status });
    return { ok: false, error: message };
  } finally {
    req.done();
  }
}

export function fetchDatabaseTables(
  endpoint: Endpoint,
  signal: AbortSignal,
): Promise<DatabaseResult<{ groups: PluginTableGroup[] }>> {
  return readJson(endpoint, endpointUrl(endpoint.http, "/database/tables"), signal);
}

export function fetchTableRows(
  endpoint: Endpoint,
  params: {
    plugin: string;
    table: string;
    index?: string;
    order?: "asc" | "desc";
    filter?: TableFilter;
    limit?: number;
    offset?: number;
  },
  signal: AbortSignal,
): Promise<DatabaseResult<TableRowsResponse>> {
  const url = endpointUrl(
    endpoint.http,
    `/database/tables/${encodeURIComponent(params.plugin)}/${encodeURIComponent(params.table)}`,
  );
  if (params.index) url.searchParams.set("index", params.index);
  if (params.order) url.searchParams.set("order", params.order);
  if (params.filter?.field) {
    url.searchParams.set("filterField", params.filter.field);
    url.searchParams.set("filterOp", params.filter.op);
    url.searchParams.set("filterValue", params.filter.value);
  }
  if (params.limit !== undefined) url.searchParams.set("limit", String(params.limit));
  if (params.offset !== undefined) url.searchParams.set("offset", String(params.offset));
  return readJson(endpoint, url, signal);
}

export function fetchDatabaseRecord(
  endpoint: Endpoint,
  id: string,
  signal: AbortSignal,
): Promise<DatabaseResult<RecordLookupResponse>> {
  const encoded = id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return readJson(endpoint, endpointUrl(endpoint.http, `/database/record/${encoded}`), signal);
}
