import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button, Icon, icons, Input, Row, Select } from "@tokamaq/ui";
import type { FieldSpec, FilterOp, PluginTableGroup, TableFilter } from "../host/database";
import { shellIcons } from "./icons";

const FILTER_OPS: { value: FilterOp; label: string }[] = [
  { value: "eq", label: "=" },
  { value: "neq", label: "≠" },
  { value: "contains", label: "contains" },
  { value: "gt", label: ">" },
  { value: "gte", label: "≥" },
  { value: "lt", label: "<" },
  { value: "lte", label: "≤" },
];

export function TableSidebar(props: {
  groups: PluginTableGroup[];
  loading: boolean;
  search: string;
  selected?: { plugin: string; table: string };
  onSearch: (value: string) => void;
  onSelect: (plugin: string, table: string) => void;
}): JSX.Element {
  return (
    <aside
      aria-label="Database tables"
      class="flex h-full w-(--container-menu) shrink-0 flex-col border-r border-edge bg-tray"
    >
      <div class="border-b border-edge p-3">
        <Input
          value={props.search}
          onInput={(event) => props.onSearch(event.currentTarget.value)}
          placeholder="Filter tables…"
          aria-label="Filter tables"
        />
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto p-2">
        <Show
          when={props.groups.length > 0}
          fallback={
            <p class="px-2 py-4 text-label text-ink-3">
              {props.loading ? "Loading tables…" : "No matching tables."}
            </p>
          }
        >
          <div class="flex flex-col gap-4">
            <For each={props.groups}>
              {(group) => (
                <div class="flex flex-col gap-1">
                  <div class="flex items-center justify-between px-2 py-1">
                    <span class="text-label text-ink-3">{group.title}</span>
                    <Show when={group.version}>
                      {(v) => <span class="font-mono text-data text-ink-3">{v()}</span>}
                    </Show>
                  </div>
                  <For each={group.tables}>
                    {(table) => (
                      <Row
                        as="button"
                        selected={props.selected?.plugin === group.id && props.selected?.table === table.table}
                        lead={<Icon path={shellIcons.table} size={14} />}
                        trail={<span class="tabular-nums">{table.rowCount}</span>}
                        onClick={() => props.onSelect(group.id, table.table)}
                      >
                        <span class="font-mono text-data">{table.table}</span>
                      </Row>
                    )}
                  </For>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </aside>
  );
}

export function QueryBar(props: {
  fields: FieldSpec[];
  indexes: { name: string; fields: string[] }[];
  indexName: string;
  order: "asc" | "desc";
  filter?: TableFilter;
  filterOpen: boolean;
  draftField: string;
  draftOp: FilterOp;
  draftValue: string;
  onIndexChange: (name: string) => void;
  onToggleOrder: () => void;
  onToggleFilterOpen: () => void;
  onDraftField: (field: string) => void;
  onDraftOp: (op: FilterOp) => void;
  onDraftValue: (value: string) => void;
  onSubmitFilter: (event: Event) => void;
  onClearFilter: () => void;
}): JSX.Element {
  const indexItems = () => [
    { value: "", label: "Order: _creationTime" },
    ...props.indexes.map((idx) => ({ value: idx.name, label: `Index: ${idx.name}` })),
  ];

  return (
    <div class="flex flex-col gap-2 border-b border-edge bg-stage px-4 py-2">
      <div class="flex flex-wrap items-center gap-2">
        <Select.Root
          value={props.indexName}
          items={indexItems()}
          onValueChange={(next) => props.onIndexChange(next ?? "")}
        >
          <Select.Trigger>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            <For each={indexItems()}>{(item) => <Select.Item value={item.value}>{item.label}</Select.Item>}</For>
          </Select.Content>
        </Select.Root>

        <Button
          variant="outline"
          size="sm"
          icon={props.order === "desc" ? shellIcons.sortDesc : icons.arrowUp}
          onClick={props.onToggleOrder}
        >
          {props.order === "desc" ? "Newest first" : "Oldest first"}
        </Button>

        <Button variant="outline" size="sm" icon={shellIcons.filter} onClick={props.onToggleFilterOpen}>
          Filter
        </Button>

        <Show when={props.filter}>
          {(active) => <ActiveFilterPill filter={active()} onClear={props.onClearFilter} />}
        </Show>
      </div>

      <Show when={props.filterOpen}>
        <FilterForm
          fields={props.fields}
          draftField={props.draftField}
          draftOp={props.draftOp}
          draftValue={props.draftValue}
          onDraftField={props.onDraftField}
          onDraftOp={props.onDraftOp}
          onDraftValue={props.onDraftValue}
          onSubmit={props.onSubmitFilter}
          onCancel={props.onToggleFilterOpen}
        />
      </Show>
    </div>
  );
}

function ActiveFilterPill(props: { filter: TableFilter; onClear: () => void }): JSX.Element {
  return (
    <div class="flex items-center gap-1 rounded-sm bg-chip px-2 py-1">
      <span class="font-mono text-data text-ink">
        {props.filter.field} {props.filter.op} {props.filter.value}
      </span>
      <Button variant="ghost" size="sm" icon={icons.close} label="Clear filter" onClick={props.onClear} />
    </div>
  );
}

function FilterForm(props: {
  fields: FieldSpec[];
  draftField: string;
  draftOp: FilterOp;
  draftValue: string;
  onDraftField: (field: string) => void;
  onDraftOp: (op: FilterOp) => void;
  onDraftValue: (value: string) => void;
  onSubmit: (event: Event) => void;
  onCancel: () => void;
}): JSX.Element {
  const fieldItems = () => props.fields.map((f) => ({ value: f.name, label: f.name }));

  return (
    <form onSubmit={props.onSubmit} class="flex flex-wrap items-center gap-2">
      <Select.Root
        value={props.draftField}
        items={fieldItems()}
        onValueChange={(next) => next && props.onDraftField(next)}
      >
        <Select.Trigger>
          <Select.Value />
        </Select.Trigger>
        <Select.Content>
          <For each={fieldItems()}>{(item) => <Select.Item value={item.value}>{item.label}</Select.Item>}</For>
        </Select.Content>
      </Select.Root>

      <Select.Root
        value={props.draftOp}
        items={FILTER_OPS}
        onValueChange={(next) => next && props.onDraftOp(next as FilterOp)}
      >
        <Select.Trigger>
          <Select.Value />
        </Select.Trigger>
        <Select.Content>
          <For each={FILTER_OPS}>{(item) => <Select.Item value={item.value}>{item.label}</Select.Item>}</For>
        </Select.Content>
      </Select.Root>

      <Input
        value={props.draftValue}
        onInput={(event) => props.onDraftValue(event.currentTarget.value)}
        placeholder="Value (string, number, true, false, null)"
        aria-label="Filter value"
        class="min-w-menu flex-1"
      />
      <Button type="submit" variant="primary" size="sm">
        Apply
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={props.onCancel}>
        Cancel
      </Button>
    </form>
  );
}
