// The query bar (Paper "Query bar"): one 28 px line under the header with the index picker,
// the sort toggle, a hairline, the active filter chip or the inline filter builder, "+ Filter",
// and the match count at the end.
import type { JSX } from "@solidjs/web";
import { createSignal, For, Show, untrack } from "solid-js";
import { Button as BaseButton } from "@ui-sdk/solid/button";
import { MenuTrigger } from "@ui-sdk/solid/menu";
import { Button, Icon, icons, Menu } from "@tokamaq/ui";
import type { FieldSpec, FilterOp, IndexSpec, TableFilter } from "../host/database";
import { opLabel } from "./database-format";
import { shellIcons } from "./icons";

const FILTER_OPS: FilterOp[] = ["eq", "neq", "contains", "gt", "gte", "lt", "lte"];

const control =
  "flex h-compact shrink-0 cursor-pointer items-center gap-1 rounded-sm px-2 text-label font-normal whitespace-nowrap transition duration-200 focus-ring";

export function QueryBar(props: {
  fields: FieldSpec[];
  indexes: IndexSpec[];
  indexName: string;
  order: "asc" | "desc";
  filter?: TableFilter;
  editing: boolean;
  matched?: number;
  total?: number;
  onIndexChange: (name: string) => void;
  onToggleOrder: () => void;
  onEdit: (open: boolean) => void;
  onFilter: (filter: TableFilter | undefined) => void;
}): JSX.Element {
  return (
    <div class="flex shrink-0 items-center gap-2 px-4 pb-2">
      <IndexPicker indexes={props.indexes} value={props.indexName} onChange={props.onIndexChange} />
      <BaseButton
        class={`${control} bg-tray text-ink-2 hover:bg-card hover:text-ink`}
        onClick={props.onToggleOrder}
      >
        <Icon path={props.order === "desc" ? shellIcons.sortDesc : icons.arrowUp} size={12} />
        {props.order === "desc" ? "Newest first" : "Oldest first"}
      </BaseButton>
      <span aria-hidden="true" class="h-4 w-px shrink-0 bg-edge" />
      <Show
        when={props.editing}
        fallback={
          <>
            <Show when={props.filter}>
              {(active) => (
                <FilterChip
                  filter={active()}
                  onEdit={() => props.onEdit(true)}
                  onClear={() => props.onFilter(undefined)}
                />
              )}
            </Show>
            <BaseButton
              class={`${control} text-ink-3 hover:bg-tray hover:text-ink`}
              onClick={() => props.onEdit(true)}
            >
              <Icon path={icons.add} size={12} />
              Filter
            </BaseButton>
          </>
        }
      >
        <FilterBuilder
          fields={props.fields}
          initial={props.filter}
          onApply={(next) => {
            props.onFilter(next);
            props.onEdit(false);
          }}
          onCancel={() => props.onEdit(false)}
        />
      </Show>
      <span class="min-w-0 flex-1" />
      <Show when={props.filter && props.total !== undefined}>
        <span class="shrink-0 font-mono text-data text-ink-3 tabular-nums">
          {props.matched} of {props.total} match
        </span>
      </Show>
    </div>
  );
}

function IndexPicker(props: {
  indexes: IndexSpec[];
  value: string;
  onChange: (name: string) => void;
}): JSX.Element {
  const options = () => [
    { value: "", name: "_creationTime", fields: ["_creationTime"] },
    ...props.indexes.map((idx) => ({ value: idx.name, name: idx.name, fields: idx.fields })),
  ];
  const current = () => options().find((o) => o.value === props.value) ?? options()[0];
  return (
    <Menu.Root>
      <MenuTrigger class={`${control} bg-tray text-ink-3 hover:bg-card data-open:bg-card`}>
        Index
        <span class="font-mono text-data font-medium text-ink">{current().name}</span>
        <Icon path={icons.chevronDown} size={12} />
      </MenuTrigger>
      <Menu.Content side="bottom" align="start">
        <Menu.GroupLabel>Read rows in the order of an index</Menu.GroupLabel>
        <Menu.RadioGroup value={props.value} onValueChange={(next: string) => props.onChange(next)}>
          <For each={options()}>
            {(option) => (
              <Menu.RadioItem value={option.value}>
                <span class="flex min-w-0 flex-1 items-center justify-between gap-4 font-mono text-data">
                  <span class="text-ink">{option.name}</span>
                  <span class="text-ink-3">[{option.fields.join(", ")}]</span>
                </span>
              </Menu.RadioItem>
            )}
          </For>
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Root>
  );
}

function FilterChip(props: { filter: TableFilter; onEdit: () => void; onClear: () => void }): JSX.Element {
  return (
    <span class="flex h-compact shrink-0 items-center rounded-sm bg-card">
      <BaseButton
        title="Edit filter"
        class="flex h-full cursor-pointer items-center gap-1 rounded-s-sm ps-2 pe-1 font-mono text-data whitespace-nowrap focus-ring"
        onClick={props.onEdit}
      >
        <span class="text-ink-2">{props.filter.field}</span>
        <span class="text-ink-3">{opLabel(props.filter.op)}</span>
        <span class="font-medium text-ink">{props.filter.value}</span>
      </BaseButton>
      <BaseButton
        aria-label="Clear filter"
        class="flex h-full cursor-pointer items-center rounded-e-sm pe-2 ps-1 text-ink-3 hover:text-ink focus-ring"
        onClick={props.onClear}
      >
        <Icon path={icons.close} size={12} />
      </BaseButton>
    </span>
  );
}

const field =
  "h-compact min-w-0 rounded-sm bg-tray px-2 font-mono text-data text-ink outline-hidden focus-visible:inset-ring focus-visible:inset-ring-edge-strong";

function FilterBuilder(props: {
  fields: FieldSpec[];
  initial?: TableFilter;
  onApply: (filter: TableFilter) => void;
  onCancel: () => void;
}): JSX.Element {
  // The builder starts from the active filter (Edit filter) or the first real field.
  const start = untrack(
    () =>
      props.initial ?? {
        field: props.fields.find((f) => f.name !== "_id")?.name ?? "",
        op: "eq" as FilterOp,
        value: "",
      },
  );
  const [name, setName] = createSignal(start.field);
  const [op, setOp] = createSignal<FilterOp>(start.op);
  const [value, setValue] = createSignal(start.value);
  return (
    <form
      aria-label="Filter rows"
      class="flex min-w-0 items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (name()) props.onApply({ field: name(), op: op(), value: value() });
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onCancel();
      }}
    >
      <select
        aria-label="Field"
        class={field}
        value={name()}
        onChange={(event) => setName(event.currentTarget.value)}
      >
        <For each={props.fields}>{(f) => <option value={f.name}>{f.name}</option>}</For>
      </select>
      <select
        aria-label="Operator"
        class={field}
        value={op()}
        onChange={(event) => setOp(event.currentTarget.value as FilterOp)}
      >
        <For each={FILTER_OPS}>{(o) => <option value={o}>{opLabel(o)}</option>}</For>
      </select>
      <input
        aria-label="Value"
        autofocus
        placeholder="value, true, 3, null"
        class={`${field} w-db-tables placeholder:text-ink-3`}
        value={value()}
        onInput={(event) => setValue(event.currentTarget.value)}
      />
      <Button type="submit" variant="primary" size="sm">
        Apply
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon={icons.close}
        label="Cancel filter"
        onClick={props.onCancel}
      />
    </form>
  );
}
