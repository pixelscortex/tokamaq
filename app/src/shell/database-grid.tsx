// The Data view's grid (Paper "1 · Data explorer", "3 · Edge table view"): 32 px rows in
// mono, a sticky header with each field's muted type hint, record-link chips, JSON pills,
// quiet nulls and relative times; then "Showing 1–50 of 118" and Load more.
import type { JSX } from "@solidjs/web";
import { createMemo, For, Match, Show, Switch } from "solid-js";
import { Button as BaseButton } from "@ui-sdk/solid/button";
import { Button, Icon, icons } from "@tokamaq/ui";
import type { DistinctCount, FieldSpec, TableFilter } from "../host/database";
import {
  formatFilterChipValue,
  formatShortTimestamp,
  opLabel,
  isRecordId,
  isTimestampField,
  splitRecordId,
  summarizeObject,
  typeHint,
} from "./database-format";
import { Missing, NullMark, Pill, RecordLink, TimeAgo } from "./database-parts";
import { shellIcons } from "./icons";

type Row = Record<string, unknown>;

function collectColumns(fields: FieldSpec[], rows: Row[]): FieldSpec[] {
  const known = new Set(fields.map((f) => f.name));
  const extras: FieldSpec[] = [];
  for (const row of rows.slice(0, 10)) {
    for (const key of Object.keys(row)) {
      if (!known.has(key)) {
        known.add(key);
        extras.push({ name: key, typeLabel: "any", validator: "v.any()", optional: true, indexedBy: [] });
      }
    }
  }
  // _creationTime trails: it is the default order, rarely what a person reads first.
  const all = [...fields, ...extras];
  const created = all.filter((f) => f.name === "_creationTime");
  return [...all.filter((f) => f.name !== "_creationTime"), ...created];
}

/** The column that takes the spare width: the first plain string after `_id`. */
function primaryColumn(columns: FieldSpec[]): string | undefined {
  return columns.find((c) => c.name !== "_id" && c.typeLabel.replace("?", "") === "string" && !c.refTarget)
    ?.name;
}

function alignsEnd(field: FieldSpec): boolean {
  return isTimestampField(field.name, field.typeLabel) || field.typeLabel.startsWith("number");
}

function GridCell(props: {
  field: FieldSpec;
  value: unknown;
  plugin: string;
  primary: boolean;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const value = () => props.value;
  const time = () =>
    isTimestampField(props.field.name, props.field.typeLabel) ? formatShortTimestamp(value()) : null;
  return (
    <Switch
      fallback={
        <span class="block max-w-menu truncate text-label font-normal text-ink">{String(value())}</span>
      }
    >
      <Match when={value() === undefined}>
        <Missing />
      </Match>
      <Match when={value() === null}>
        <NullMark />
      </Match>
      <Match when={props.field.name === "_id" && typeof value() === "string"}>
        <span class="font-mono text-data text-ink-2 group-data-selected/row:font-medium group-data-selected/row:text-ink">
          {splitRecordId(value() as string).key}
        </span>
      </Match>
      <Match when={isRecordId(value())}>
        <RecordLink id={value() as string} plugin={props.plugin} onOpen={props.onOpenRecord} />
      </Match>
      <Match when={time()}>
        {(label) => (
          <span class="text-ink-2 group-data-selected/row:text-ink">
            <TimeAgo value={value()} label={label()} />
          </span>
        )}
      </Match>
      <Match when={typeof value() === "boolean"}>
        <span class={value() ? "font-mono text-data text-ink" : "font-mono text-data text-ink-3"}>
          {String(value())}
        </span>
      </Match>
      <Match when={Array.isArray(value()) && (value() as unknown[]).length === 0}>
        <Missing />
      </Match>
      <Match when={typeof value() === "object"}>
        <Pill>{summarizeObject(value())}</Pill>
      </Match>
      <Match when={typeof value() === "number"}>
        <span class="font-mono text-data text-ink tabular-nums">{String(value())}</span>
      </Match>
      <Match when={props.primary}>
        <span
          class="block min-w-menu truncate text-label font-normal text-ink group-data-selected/row:font-medium"
          title={String(value())}
        >
          {String(value())}
        </span>
      </Match>
    </Switch>
  );
}

function HeaderCell(props: { field: FieldSpec; sorted?: "asc" | "desc"; primary: boolean }): JSX.Element {
  return (
    <th
      class={
        props.primary
          ? "sticky top-0 z-10 h-8 w-full border-b border-edge-soft bg-stage px-2 text-start align-middle font-normal whitespace-nowrap"
          : "sticky top-0 z-10 h-8 w-0 border-b border-edge-soft bg-stage px-2 text-start align-middle font-normal whitespace-nowrap"
      }
    >
      <span
        class={alignsEnd(props.field) ? "flex items-baseline justify-end gap-1" : "flex items-baseline gap-1"}
      >
        <Show when={props.sorted}>
          {(dir) => (
            <Icon
              path={dir() === "desc" ? shellIcons.sortDesc : icons.arrowUp}
              size={12}
              class="self-center text-ink"
            />
          )}
        </Show>
        <span class={props.sorted ? "text-label text-ink" : "text-label text-ink-2"}>{props.field.name}</span>
        <span class="font-mono text-data text-ink-3 opacity-70">{typeHint(props.field)}</span>
      </span>
    </th>
  );
}

export function DataTable(props: {
  fields: FieldSpec[];
  rows: Row[];
  plugin: string;
  sortField: string;
  order: "asc" | "desc";
  selectedId?: string;
  onSelectRow: (row: Row) => void;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  // Memoised so the extra columns keep their identity and cells are not remade per read.
  const columns = createMemo(() => collectColumns(props.fields, props.rows));
  const primary = createMemo(() => primaryColumn(columns()));
  return (
    <div class="min-h-0 flex-1 overflow-auto px-2">
      <table class="w-full border-separate border-spacing-0 text-start">
        <thead>
          <tr>
            <For each={columns()}>
              {(col) => (
                <HeaderCell
                  field={col}
                  primary={col.name === primary()}
                  sorted={col.name === props.sortField ? props.order : undefined}
                />
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={props.rows}>
            {(row) => {
              const active = () => typeof row._id === "string" && props.selectedId === row._id;
              return (
                <tr
                  data-selected={active() ? "" : undefined}
                  aria-selected={active() ? "true" : "false"}
                  class="group/row cursor-pointer"
                  onClick={() => props.onSelectRow(row)}
                >
                  <For each={columns()}>
                    {(col) => (
                      <td
                        class={
                          alignsEnd(col)
                            ? "h-8 px-2 text-end align-middle whitespace-nowrap first:rounded-s-sm last:rounded-e-sm group-hover/row:bg-tray group-data-selected/row:bg-tray"
                            : col.name === primary()
                              ? "h-8 max-w-0 px-2 align-middle whitespace-nowrap first:rounded-s-sm last:rounded-e-sm group-hover/row:bg-tray group-data-selected/row:bg-tray"
                              : "h-8 px-2 align-middle whitespace-nowrap first:rounded-s-sm last:rounded-e-sm group-hover/row:bg-tray group-data-selected/row:bg-tray"
                        }
                      >
                        <GridCell
                          field={col}
                          value={row[col.name]}
                          plugin={props.plugin}
                          primary={col.name === primary()}
                          onOpenRecord={props.onOpenRecord}
                        />
                      </td>
                    )}
                  </For>
                </tr>
              );
            }}
          </For>
        </tbody>
      </table>
    </div>
  );
}

export function GridFooter(props: {
  shown: number;
  matched: number;
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}): JSX.Element {
  return (
    <footer class="flex h-10 shrink-0 items-center justify-between border-t border-edge-soft ps-4 pe-3">
      <p class="text-label font-normal text-ink-3">
        <Show
          when={props.matched > 0}
          fallback={
            <>
              <span class="font-mono text-ink-2">0</span> of{" "}
              <span class="font-mono text-ink-2">{props.total}</span> rows match
            </>
          }
        >
          Showing <span class="font-mono text-ink-2">1–{props.shown}</span> of{" "}
          <span class="font-mono text-ink-2">{props.matched}</span>
        </Show>
      </p>
      <Show when={props.hasMore}>
        <Button
          variant="ghost"
          size="sm"
          icon={shellIcons.sortDesc}
          disabled={props.loadingMore}
          onClick={props.onLoadMore}
        >
          {props.loadingMore ? "Loading…" : "Load more"}
        </Button>
      </Show>
    </footer>
  );
}

/**
 * No rows to show (Paper "3b · Empty / Filter no-match"): with a filter, the values the
 * field really holds, each one click from re-filtering, then Clear filter and Edit filter.
 */
export function EmptyGrid(props: {
  table: string;
  total: number;
  filter?: TableFilter;
  distinctValues: DistinctCount[];
  onClearFilter: () => void;
  onEditFilter: () => void;
  onApplyValue: (field: string, value: unknown) => void;
}): JSX.Element {
  return (
    <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center">
      <span class="flex size-6 items-center justify-center rounded-xs bg-tray text-ink-2">
        <Icon path={shellIcons.filter} size={14} />
      </span>
      <Show
        when={props.filter}
        fallback={
          <div class="flex max-w-read flex-col gap-1">
            <p class="text-row font-medium text-ink">No rows in {props.table} yet</p>
            <p class="text-row text-ink-2">Records this plugin writes show up here on the next refresh.</p>
          </div>
        }
      >
        {(active) => (
          <>
            <div class="flex max-w-read flex-col gap-1">
              <p class="text-row font-medium text-ink">No rows match this filter</p>
              <p class="text-row text-ink-2">
                None of the {props.total} rows in {props.table} has {active().field} {opLabel(active().op)}{" "}
                {active().value}. The table itself is {props.total > 0 ? "not empty" : "empty"}.
              </p>
            </div>
            <Show when={props.distinctValues.length > 0}>
              <div class="flex max-w-read flex-wrap items-center justify-center gap-2">
                <span class="text-label font-normal text-ink-3">Values of {active().field}</span>
                <For each={props.distinctValues.slice(0, 8)}>
                  {(entry) => (
                    <BaseButton
                      class="inline-flex h-6 cursor-pointer items-center gap-2 rounded-xs bg-tray px-2 font-mono text-data text-ink transition duration-200 hover:bg-card focus-ring"
                      onClick={() => props.onApplyValue(active().field, entry.value)}
                    >
                      {formatFilterChipValue(entry.value)}
                      <span class="text-ink-3">{entry.count}</span>
                    </BaseButton>
                  )}
                </For>
              </div>
            </Show>
            <div class="flex items-center gap-2">
              <Button variant="primary" size="sm" onClick={props.onClearFilter}>
                Clear filter
              </Button>
              <Button variant="ghost" size="sm" onClick={props.onEditFilter}>
                Edit filter
              </Button>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}
