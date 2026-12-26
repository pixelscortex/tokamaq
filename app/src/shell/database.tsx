// The read-only database viewer (Paper "Flow · Database viewer v2"): the tables list, then
// the table stage (header, query bar, grid or schema), then the record inspector when a
// record is open. It fills the stage; the frame draws no page header for it.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show, untrack } from "solid-js";
import { Button, Icon } from "@tokamaq/ui";
import type { Endpoint } from "../host/endpoint";
import type { PluginTableGroup, TableSummary } from "../host/database";
import { useShell } from "./context";
import { QueryBar } from "./database-controls";
import { edgeEnds, qualifyTarget } from "./database-format";
import { DataTable, EmptyGrid, GridFooter } from "./database-grid";
import { RecordInspector } from "./database-inspector";
import { Segmented } from "./database-parts";
import { EdgeBanner, SchemaView } from "./database-schema";
import { TableSidebar } from "./database-sidebar";
import { type DatabaseMode, type DatabaseState, useDatabaseState } from "./database-state";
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
  const shell = useShell();
  const db = useDatabaseState(untrack(() => props.endpoint));
  const [search, setSearch] = createSignal("");
  const active = createMemo((): { group: PluginTableGroup; table: TableSummary } | undefined => {
    const sel = db.selected();
    const group = sel && db.groups().find((g) => g.id === sel.plugin);
    const table = sel && group?.tables.find((t) => t.table === sel.table);
    return group && table ? { group, table } : undefined;
  });
  const shownGroups = createMemo(() => {
    const q = search().trim().toLowerCase();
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
  const tableCount = () => db.groups().reduce((sum, g) => sum + g.tables.length, 0);
  return (
    <section aria-label="Database" class="flex min-h-0 w-full flex-1 overflow-hidden">
      <TableSidebar
        groups={shownGroups()}
        tableCount={tableCount()}
        loading={db.tablesLoading()}
        search={search()}
        server={shell.servers.current().name}
        selected={db.selected()}
        onSearch={setSearch}
        onSelect={(plugin, table) => db.openTable(plugin, table)}
      />
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Show when={!db.error()} fallback={<Failure error={db.error()!} onRetry={db.refresh} />}>
          <Show
            when={active()}
            fallback={
              <p class="m-auto text-row text-ink-2">
                {db.tablesLoading() ? "Reading the database schema…" : "Pick a table on the left."}
              </p>
            }
          >
            {(current) => <TableStage db={db} group={current().group} table={current().table} />}
          </Show>
        </Show>
      </div>
      <Show when={db.inspector()}>
        {(item) => (
          <RecordInspector
            record={item().record}
            plugin={item().plugin}
            table={item().table}
            fields={item().fields}
            groups={db.groups()}
            loading={db.inspectorLoading()}
            lookups={db.lookups}
            onClose={() => db.setInspector(undefined)}
            onOpenRecord={(id) => void db.openRecord(id)}
            onOpenTable={db.openTable}
          />
        )}
      </Show>
    </section>
  );
}

function Failure(props: { error: string; onRetry: () => void }): JSX.Element {
  return (
    <div class="m-auto flex max-w-read flex-col items-center gap-3 px-6 text-center">
      <p role="alert" class="text-row font-medium text-ink">
        {props.error}
      </p>
      <Button size="sm" onClick={props.onRetry}>
        Try again
      </Button>
    </div>
  );
}

function StageHeader(props: {
  group: PluginTableGroup;
  table: TableSummary;
  stats: string;
  mode: DatabaseMode;
  onMode: (mode: DatabaseMode) => void;
  onRefresh: () => void;
}): JSX.Element {
  return (
    <header class="flex h-12 shrink-0 items-center justify-between gap-3 ps-4 pe-3">
      <div class="flex min-w-0 items-center gap-3">
        <h2 class="flex min-w-0 items-center gap-1 text-row">
          <span class="text-ink-3">{props.group.title}</span>
          <span class="text-ink-3 opacity-60">/</span>
          <span class="truncate font-medium text-ink">{props.table.table}</span>
        </h2>
        <span class="flex h-5 shrink-0 items-center gap-1 rounded-xs bg-tray px-1 text-label font-normal text-ink-2">
          <Icon path={shellIcons.lock} size={12} class="text-ink-3" />
          Read-only
        </span>
        <span class="truncate font-mono text-data text-ink-3 tabular-nums">{props.stats}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <Segmented
          label="Table view"
          value={props.mode}
          options={[
            { value: "data", label: "Data" },
            { value: "schema", label: "Schema & Indexes" },
          ]}
          onChange={props.onMode}
        />
        <Button variant="ghost" size="sm" icon={shellIcons.reload} onClick={props.onRefresh}>
          Refresh
        </Button>
      </div>
    </header>
  );
}

function TableStage(props: { db: DatabaseState; group: PluginTableGroup; table: TableSummary }): JSX.Element {
  const db = props.db;
  const fields = () => db.rowsData()?.fields ?? props.table.fields;
  const indexes = () => db.rowsData()?.indexes ?? props.table.indexes;
  const stats = () => {
    if (db.mode() === "schema") return `${fields().length} fields · ${indexes().length + 1} indexes`;
    const data = db.rowsData();
    const total = data?.totalCount ?? props.table.rowCount;
    return `${total} ${total === 1 ? "row" : "rows"}${data ? ` · ${data.durationMs.toFixed(1)} ms` : ""}`;
  };
  return (
    <>
      <StageHeader
        group={props.group}
        table={props.table}
        stats={stats()}
        mode={db.mode()}
        onMode={db.setMode}
        onRefresh={db.refresh}
      />
      <Show
        when={db.mode() === "data"}
        fallback={
          <SchemaView
            group={props.group}
            table={props.table}
            groups={db.groups()}
            fields={fields()}
            indexes={indexes()}
            activeIndex={db.indexName()}
            onUseIndex={(name) => {
              db.setIndexName(name);
              db.setMode("data");
            }}
            onOpenTable={(plugin, table) => db.openTable(plugin, table)}
          />
        }
      >
        <DataStage db={db} group={props.group} table={props.table} />
      </Show>
    </>
  );
}

function DataStage(props: { db: DatabaseState; group: PluginTableGroup; table: TableSummary }): JSX.Element {
  const db = props.db;
  const [editing, setEditing] = createSignal(false);
  const data = () => db.rowsData();
  const fields = () => data()?.fields ?? props.table.fields;
  const indexes = () => data()?.indexes ?? props.table.indexes;
  const edge = () => edgeEnds(props.table);
  const sortField = () => indexes().find((i) => i.name === db.indexName())?.fields[0] ?? "_creationTime";
  const rows = () => data()?.rows ?? [];
  const selectedId = () => {
    const id = db.inspector()?.record._id;
    return typeof id === "string" ? id : undefined;
  };
  return (
    <>
      <Show when={edge()}>
        {(ends) => (
          <div class="shrink-0 px-4 pb-2">
            <EdgeBanner
              from={qualifyTarget(ends().from.refTarget!, props.group.id)}
              to={qualifyTarget(ends().to.refTarget!, props.group.id)}
              current={props.group.id}
              note={`Edge table. Each row links one ${ends().from.name} to one ${ends().to.name}.`}
            />
          </div>
        )}
      </Show>
      <QueryBar
        fields={fields()}
        indexes={indexes()}
        indexName={db.indexName()}
        order={db.order()}
        filter={db.filter()}
        editing={editing()}
        matched={data()?.matchedCount}
        total={data()?.totalCount}
        onIndexChange={db.setIndexName}
        onToggleOrder={() => db.setOrder((d) => (d === "desc" ? "asc" : "desc"))}
        onEdit={setEditing}
        onFilter={db.setFilter}
      />
      <Show
        when={rows().length > 0 || (db.rowsLoading() && !data())}
        fallback={
          <EmptyGrid
            table={props.table.table}
            total={data()?.totalCount ?? props.table.rowCount}
            filter={db.filter()}
            distinctValues={data()?.distinctValues ?? []}
            onClearFilter={() => db.setFilter(undefined)}
            onEditFilter={() => setEditing(true)}
            onApplyValue={(field, value) =>
              db.setFilter({ field, op: "eq", value: value === null ? "null" : String(value) })
            }
          />
        }
      >
        <DataTable
          fields={fields()}
          rows={rows()}
          plugin={props.group.id}
          sortField={sortField()}
          order={db.order()}
          selectedId={selectedId()}
          onSelectRow={(row) =>
            db.setInspector({
              record: row,
              plugin: props.group.id,
              table: props.table.table,
              fields: fields(),
            })
          }
          onOpenRecord={(id) => void db.openRecord(id)}
        />
      </Show>
      <GridFooter
        shown={rows().length}
        matched={data()?.matchedCount ?? 0}
        total={data()?.totalCount ?? props.table.rowCount}
        hasMore={data()?.hasMore ?? false}
        loadingMore={db.loadingMore()}
        onLoadMore={() => void db.loadMore()}
      />
    </>
  );
}
