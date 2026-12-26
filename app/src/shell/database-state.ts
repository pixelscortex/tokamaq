import { createEffect, createSignal, onCleanup } from "solid-js";
import type { Endpoint } from "../host/endpoint";
import {
  fetchDatabaseRecord,
  fetchDatabaseTables,
  fetchTableRows,
  type FieldSpec,
  type PluginTableGroup,
  type TableFilter,
  type TableRowsResponse,
} from "../host/database";
import { displayLabel } from "./database-format";

export interface InspectorState {
  record: Record<string, unknown>;
  plugin: string;
  table: string;
  fields: FieldSpec[];
}

export type DatabaseMode = "data" | "schema";

function pickInitialTable(groups: PluginTableGroup[]): { plugin: string; table: string } | undefined {
  const pick =
    groups.find((g) => g.id !== "host" && g.tables.length > 0) ?? groups.find((g) => g.tables.length > 0);
  return pick?.tables[0] ? { plugin: pick.id, table: pick.tables[0].table } : undefined;
}

function nextSignal(slot: { current?: AbortController }): AbortSignal {
  slot.current?.abort();
  const ctrl = new AbortController();
  slot.current = ctrl;
  return ctrl.signal;
}

function fieldsOf(groups: PluginTableGroup[], plugin: string, table: string): FieldSpec[] {
  return groups.find((g) => g.id === plugin)?.tables.find((t) => t.table === table)?.fields ?? [];
}

/** Reads that only fill in detail (a ref's name, a relation's count): cached per server. */
function createLookups(endpoint: Endpoint) {
  const labels = new Map<string, Promise<string | undefined>>();
  const counts = new Map<string, Promise<number | undefined>>();
  return {
    label(id: string): Promise<string | undefined> {
      let pending = labels.get(id);
      if (!pending) {
        pending = fetchDatabaseRecord(endpoint, id, new AbortController().signal).then((res) =>
          res.ok ? displayLabel(res.data.record ?? undefined) : undefined,
        );
        labels.set(id, pending);
      }
      return pending;
    },
    count(plugin: string, table: string, field: string, value: string): Promise<number | undefined> {
      const key = `${plugin}/${table}.${field}=${value}`;
      let pending = counts.get(key);
      if (!pending) {
        const filter: TableFilter = { field, op: "eq", value };
        pending = fetchTableRows(
          endpoint,
          { plugin, table, filter, limit: 1 },
          new AbortController().signal,
        ).then((res) => (res.ok ? res.data.matchedCount : undefined));
        counts.set(key, pending);
      }
      return pending;
    },
    clear() {
      labels.clear();
      counts.clear();
    },
  };
}

type Selection = { plugin: string; table: string };
type Slot = { current?: AbortController };

/** The selected table's rows: re-read whenever the table, index, order or filter changes. */
function useRows(
  endpoint: Endpoint,
  query: () => { sel?: Selection; index: string; order: "asc" | "desc"; filter?: TableFilter; tick: number },
  onError: (error: string | undefined) => void,
) {
  const [rowsData, setRowsData] = createSignal<TableRowsResponse | undefined>(undefined, {
    ownedWrite: true,
  });
  const [rowsLoading, setRowsLoading] = createSignal(false, { ownedWrite: true });
  const [loadingMore, setLoadingMore] = createSignal(false, { ownedWrite: true });
  const slot: Slot = {};
  createEffect(query, ({ sel, index, order, filter }) => {
    const signal = nextSignal(slot);
    setLoadingMore(false);
    setRowsData(undefined);
    if (!sel) return;
    setRowsLoading(true);
    const params = { ...sel, index: index || undefined, order, filter, limit: 50, offset: 0 };
    void fetchTableRows(endpoint, params, signal).then((res) => {
      if (signal.aborted) return;
      setRowsLoading(false);
      onError(res.ok ? undefined : res.error);
      if (res.ok) setRowsData(res.data);
    });
  });
  onCleanup(() => slot.current?.abort());
  async function loadMore() {
    const { sel, index, order, filter } = query();
    const current = rowsData();
    const signal = slot.current?.signal;
    if (!signal || signal.aborted || loadingMore() || rowsLoading()) return;
    if (!sel || !current?.hasMore || current.nextOffset === undefined) return;
    setLoadingMore(true);
    const params = {
      ...sel,
      index: index || undefined,
      order,
      filter,
      limit: 50,
      offset: current.nextOffset,
    };
    const res = await fetchTableRows(endpoint, params, signal);
    if (signal.aborted) return;
    setLoadingMore(false);
    if (res.ok) setRowsData({ ...res.data, rows: [...current.rows, ...res.data.rows] });
  }
  return { rowsData, rowsLoading, loadingMore, loadMore };
}

export function useDatabaseState(endpoint: Endpoint) {
  const [groups, setGroups] = createSignal<PluginTableGroup[]>([]);
  const [tablesLoading, setTablesLoading] = createSignal(true, { ownedWrite: true });
  const [error, setError] = createSignal<string>();
  const [selected, setSelected] = createSignal<Selection>();
  const [mode, setMode] = createSignal<DatabaseMode>("data");
  const [indexName, setIndexName] = createSignal("");
  const [order, setOrder] = createSignal<"desc" | "asc">("desc");
  const [filter, setFilter] = createSignal<TableFilter>();
  const [inspector, setInspector] = createSignal<InspectorState>();
  const [inspectorLoading, setInspectorLoading] = createSignal(false);
  const [reloadTick, setReloadTick] = createSignal(0);
  const lookups = createLookups(endpoint);
  const slots = { tables: {} as Slot, record: {} as Slot };
  const rows = useRows(
    endpoint,
    () => ({ sel: selected(), index: indexName(), order: order(), filter: filter(), tick: reloadTick() }),
    setError,
  );

  async function loadTables() {
    const signal = nextSignal(slots.tables);
    setTablesLoading(true);
    const res = await fetchDatabaseTables(endpoint, signal);
    if (signal.aborted) return;
    setTablesLoading(false);
    if (!res.ok) return setError(res.error);
    setError(undefined);
    setGroups(res.data.groups);
    if (!selected()) setSelected(pickInitialTable(res.data.groups));
  }

  onCleanup(() => {
    slots.tables.current?.abort();
    slots.record.current?.abort();
  });

  async function openRecord(id: string) {
    const signal = nextSignal(slots.record);
    setInspectorLoading(true);
    const res = await fetchDatabaseRecord(endpoint, id, signal);
    if (signal.aborted) return;
    setInspectorLoading(false);
    if (!res.ok || !res.data.record) return;
    const { plugin, table } = res.data;
    setInspector({ record: res.data.record, plugin, table, fields: fieldsOf(groups(), plugin, table) });
  }

  /** Shows another table, optionally filtered; the index and inspector start over. */
  function openTable(plugin: string, table: string, nextFilter?: TableFilter) {
    setSelected({ plugin, table });
    setIndexName("");
    setFilter(nextFilter);
    setInspector(undefined);
    setMode("data");
  }

  void loadTables();
  return {
    groups,
    tablesLoading,
    error,
    selected,
    mode,
    setMode,
    indexName,
    setIndexName,
    order,
    setOrder,
    filter,
    setFilter,
    ...rows,
    inspector,
    setInspector,
    inspectorLoading,
    loadTables,
    openRecord,
    openTable,
    lookups,
    refresh: () => {
      lookups.clear();
      void loadTables();
      setReloadTick((n) => n + 1);
    },
  };
}

export type DatabaseState = ReturnType<typeof useDatabaseState>;
