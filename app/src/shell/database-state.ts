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

export interface InspectorState {
  record: Record<string, unknown>;
  breadcrumb: string;
  fields: FieldSpec[];
}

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

function resolveRecordBreadcrumb(
  groups: PluginTableGroup[],
  plugin: string,
  table: string,
): { breadcrumb: string; fields: FieldSpec[] } {
  const matchGroup = groups.find((g) => g.id === plugin);
  const matchTable = matchGroup?.tables.find((t) => t.table === table);
  return {
    breadcrumb: `${matchGroup?.title ?? plugin} / ${table}`,
    fields: matchTable?.fields ?? [],
  };
}

export function useDatabaseState(endpoint: Endpoint) {
  const [groups, setGroups] = createSignal<PluginTableGroup[]>([]);
  const [tablesLoading, setTablesLoading] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [selected, setSelected] = createSignal<{ plugin: string; table: string }>();
  const [indexName, setIndexName] = createSignal("");
  const [order, setOrder] = createSignal<"desc" | "asc">("desc");
  const [filter, setFilter] = createSignal<TableFilter>();
  const [rowsData, setRowsData] = createSignal<TableRowsResponse>();
  const [rowsLoading, setRowsLoading] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [inspector, setInspector] = createSignal<InspectorState>();
  const [inspectorLoading, setInspectorLoading] = createSignal(false);
  const [reloadTick, setReloadTick] = createSignal(0);
  const slots = {
    tables: {} as { current?: AbortController },
    rows: {} as { current?: AbortController },
    record: {} as { current?: AbortController },
  };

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

  createEffect(
    () => [selected(), indexName(), order(), filter(), reloadTick()] as const,
    ([sel, idx, dir, activeFilter]) => {
      if (!sel) return;
      const signal = nextSignal(slots.rows);
      setRowsLoading(true);
      void fetchTableRows(
        endpoint,
        { plugin: sel.plugin, table: sel.table, index: idx || undefined, order: dir, filter: activeFilter, limit: 50, offset: 0 },
        signal,
      ).then((res) => {
        if (signal.aborted) return;
        setRowsLoading(false);
        if (!res.ok) return setError(res.error);
        setError(undefined);
        setRowsData(res.data);
      });
    },
  );

  onCleanup(() => {
    slots.tables.current?.abort();
    slots.rows.current?.abort();
    slots.record.current?.abort();
  });

  async function loadMore() {
    const sel = selected();
    const current = rowsData();
    if (!sel || !current?.hasMore || current.nextOffset === undefined) return;
    setLoadingMore(true);
    const res = await fetchTableRows(
      endpoint,
      { plugin: sel.plugin, table: sel.table, index: indexName() || undefined, order: order(), filter: filter(), limit: 50, offset: current.nextOffset },
      new AbortController().signal,
    );
    setLoadingMore(false);
    if (res.ok) setRowsData({ ...res.data, rows: [...current.rows, ...res.data.rows] });
  }

  async function openRecord(id: string) {
    const signal = nextSignal(slots.record);
    setInspectorLoading(true);
    const res = await fetchDatabaseRecord(endpoint, id, signal);
    if (signal.aborted) return;
    setInspectorLoading(false);
    if (!res.ok || !res.data.record) return;
    setInspector({ record: res.data.record, ...resolveRecordBreadcrumb(groups(), res.data.plugin, res.data.table) });
  }

  void loadTables();
  return {
    groups, tablesLoading, error, selected, setSelected, indexName, setIndexName,
    order, setOrder, filter, setFilter, rowsData, rowsLoading, loadingMore,
    inspector, setInspector, inspectorLoading, loadTables, loadMore, openRecord,
    refresh: () => (void loadTables(), setReloadTick((n) => n + 1)),
  };
}

export type DatabaseState = ReturnType<typeof useDatabaseState>;
