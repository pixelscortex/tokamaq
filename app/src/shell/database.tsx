import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import { Button, Chip, Tabs } from "@tokamaq/ui";
import type { Endpoint } from "../host/endpoint";
import type { FilterOp, PluginTableGroup, TableRowsResponse, TableSummary } from "../host/database";
import { useShell } from "./context";
import { QueryBar, TableSidebar } from "./database-controls";
import { DatabaseGrid } from "./database-grid";
import { RecordInspector, SchemaView } from "./database-inspector";
import { type DatabaseState, useDatabaseState } from "./database-state";
import { shellIcons } from "./icons";
import { Unreachable } from "./states";

export function Database(): JSX.Element {
  const shell = useShell();
  const endpoint = () => {
    const current = shell.session.connection();
    return current.state === "connected" ? current.endpoint : undefined;
  };
  const failure = () => {
    const current = shell.session.connection();
    return current.state === "failed" ? current : undefined;
  };
  return (
    <Show
      when={endpoint()}
      keyed
      fallback={
        <Show when={failure()} fallback={<p class="px-6 py-8 text-row text-ink-2">Connecting…</p>}>
          {(failed) => <Unreachable reason={failed().reason} needs={failed().needs} />}
        </Show>
      }
    >
      {(server) => <DatabaseExplorer endpoint={server} />}
    </Show>
  );
}

function DatabaseExplorer(props: { endpoint: Endpoint }): JSX.Element {
  const db = useDatabaseState(props.endpoint);
  const [tableSearch, setTableSearch] = createSignal("");
  const [mode, setMode] = createSignal<"data" | "schema">("data");

  const activeSummary = createMemo((): { group: PluginTableGroup; table: TableSummary } | undefined => {
    const sel = db.selected();
    if (!sel) return undefined;
    const group = db.groups().find((g) => g.id === sel.plugin);
    const table = group?.tables.find((t) => t.table === sel.table);
    return group && table ? { group, table } : undefined;
  });

  const filteredGroups = createMemo(() => {
    const q = tableSearch().trim().toLowerCase();
    if (!q) return db.groups();
    return db
      .groups()
      .map((group) => ({
        ...group,
        tables: group.tables.filter(
          (t) => t.table.toLowerCase().includes(q) || group.title.toLowerCase().includes(q),
        ),
      }))
      .filter((group) => group.tables.length > 0);
  });

  return (
    <section aria-label="Database" class="flex h-full min-h-0 w-full overflow-hidden">
      <TableSidebar
        groups={filteredGroups()}
        loading={db.tablesLoading()}
        search={tableSearch()}
        selected={db.selected()}
        onSearch={setTableSearch}
        onSelect={(plugin, table) => {
          db.setSelected({ plugin, table });
          db.setIndexName("");
          db.setFilter(undefined);
          db.setInspector(undefined);
        }}
      />
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Show
          when={!db.error()}
          fallback={
            <div class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p class="text-row font-medium text-ink">{db.error()}</p>
              <Button variant="outline" size="sm" onClick={() => void db.loadTables()}>
                Try again
              </Button>
            </div>
          }
        >
          <Show
            when={activeSummary()}
            fallback={
              <div class="flex flex-1 items-center justify-center px-6 text-row text-ink-2">
                {db.tablesLoading() ? "Loading database schema…" : "Select a table from the sidebar."}
              </div>
            }
          >
            {(current) => (
              <TableStage
                db={db}
                group={current().group}
                table={current().table}
                mode={mode()}
                onMode={setMode}
              />
            )}
          </Show>
        </Show>
      </div>
    </section>
  );
}

function TableHeader(props: {
  group: PluginTableGroup;
  table: TableSummary;
  rowsData?: TableRowsResponse;
  mode: "data" | "schema";
  onMode: (mode: "data" | "schema") => void;
  onRefresh: () => void;
}): JSX.Element {
  return (
    <header class="flex flex-wrap items-center justify-between gap-2 border-b border-edge px-4 py-3">
      <div class="flex min-w-0 items-center gap-2">
        <h1 class="truncate text-row font-semibold text-ink">
          <span class="text-ink-2">{props.group.title}</span>
          <span class="px-1 text-ink-3">/</span>
          <span class="font-mono">{props.table.table}</span>
        </h1>
        <Chip size="sm">Read-only</Chip>
        <Show when={props.rowsData}>
          {(data) => (
            <span class="font-mono text-data text-ink-3 tabular-nums">
              {data().matchedCount === data().totalCount
                ? `${data().totalCount} rows`
                : `${data().matchedCount} of ${data().totalCount} match`}{" "}
              · {data().durationMs.toFixed(1)} ms
            </span>
          )}
        </Show>
      </div>
      <div class="flex items-center gap-2">
        <Tabs.Root value={props.mode} onValueChange={(next) => props.onMode(next as "data" | "schema")}>
          <Tabs.List aria-label="Table view">
            <Tabs.Tab value="data">Data</Tabs.Tab>
            <Tabs.Tab value="schema">Schema &amp; Indexes</Tabs.Tab>
          </Tabs.List>
        </Tabs.Root>
        <Button variant="ghost" size="sm" icon={shellIcons.reload} label="Refresh" onClick={props.onRefresh} />
      </div>
    </header>
  );
}

function TableStage(props: {
  db: DatabaseState;
  group: PluginTableGroup;
  table: TableSummary;
  mode: "data" | "schema";
  onMode: (mode: "data" | "schema") => void;
}): JSX.Element {
  const [draftField, setDraftField] = createSignal("");
  const [draftOp, setDraftOp] = createSignal<FilterOp>("eq");
  const [draftValue, setDraftValue] = createSignal("");
  const [filterOpen, setFilterOpen] = createSignal(false);

  const fields = () => props.db.rowsData()?.fields ?? props.table.fields;
  const indexes = () => props.db.rowsData()?.indexes ?? props.table.indexes;

  function submitFilter(event: Event) {
    event.preventDefault();
    const field = draftField() || fields()[0]?.name || "";
    if (!field) return;
    props.db.setFilter({ field, op: draftOp(), value: draftValue() });
    setFilterOpen(false);
  }

  return (
    <>
      <TableHeader
        group={props.group}
        table={props.table}
        rowsData={props.db.rowsData()}
        mode={props.mode}
        onMode={props.onMode}
        onRefresh={props.db.refresh}
      />

      <Show when={props.mode === "data"}>
        <QueryBar
          fields={fields()}
          indexes={indexes()}
          indexName={props.db.indexName()}
          order={props.db.order()}
          filter={props.db.filter()}
          filterOpen={filterOpen()}
          draftField={draftField()}
          draftOp={draftOp()}
          draftValue={draftValue()}
          onIndexChange={props.db.setIndexName}
          onToggleOrder={() => props.db.setOrder((d) => (d === "desc" ? "asc" : "desc"))}
          onToggleFilterOpen={() => {
            if (!draftField() && fields().length > 0) setDraftField(fields()[0].name);
            setFilterOpen((v) => !v);
          }}
          onDraftField={setDraftField}
          onDraftOp={setDraftOp}
          onDraftValue={setDraftValue}
          onSubmitFilter={submitFilter}
          onClearFilter={() => props.db.setFilter(undefined)}
        />
      </Show>

      <TableBody db={props.db} group={props.group} table={props.table} mode={props.mode} onMode={props.onMode} />
    </>
  );
}

function TableBody(props: {
  db: DatabaseState;
  group: PluginTableGroup;
  table: TableSummary;
  mode: "data" | "schema";
  onMode: (mode: "data" | "schema") => void;
}): JSX.Element {
  const fields = () => props.db.rowsData()?.fields ?? props.table.fields;
  const indexes = () => props.db.rowsData()?.indexes ?? props.table.indexes;
  const selectedId = () => {
    const id = props.db.inspector()?.record._id;
    return typeof id === "string" ? id : undefined;
  };

  return (
    <div class="flex min-h-0 flex-1 overflow-hidden">
      <Show
        when={props.mode === "data"}
        fallback={
          <SchemaView
            pluginTitle={props.group.title}
            pluginVersion={props.group.version}
            table={props.table.table}
            fields={fields()}
            indexes={indexes()}
            activeIndex={props.db.indexName() || undefined}
            onUseIndex={(idx) => {
              props.db.setIndexName(idx);
              props.onMode("data");
            }}
          />
        }
      >
        <DatabaseGrid
          fields={fields()}
          rows={props.db.rowsData()?.rows ?? []}
          selectedId={selectedId()}
          loading={props.db.rowsLoading()}
          hasMore={props.db.rowsData()?.hasMore ?? false}
          loadingMore={props.db.loadingMore()}
          filter={props.db.filter()}
          distinctValues={props.db.rowsData()?.distinctValues ?? []}
          onSelectRow={(row) =>
            props.db.setInspector({
              record: row,
              breadcrumb: `${props.group.title} / ${props.table.table}`,
              fields: fields(),
            })
          }
          onOpenRecord={(id) => void props.db.openRecord(id)}
          onLoadMore={() => void props.db.loadMore()}
          onClearFilter={() => props.db.setFilter(undefined)}
          onApplyDistinct={(field, value) =>
            props.db.setFilter({ field, op: "eq", value: value === null ? "null" : String(value) })
          }
        />
      </Show>

      <Show when={props.db.inspector()}>
        {(item) => (
          <RecordInspector
            record={item().record}
            fields={item().fields}
            breadcrumb={item().breadcrumb}
            loading={props.db.inspectorLoading()}
            onClose={() => props.db.setInspector(undefined)}
            onOpenRecord={(id) => void props.db.openRecord(id)}
          />
        )}
      </Show>
    </div>
  );
}
