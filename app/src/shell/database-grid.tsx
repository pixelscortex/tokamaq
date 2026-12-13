import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button } from "@tokamaq/ui";
import type { DistinctCount, FieldSpec, TableFilter } from "../host/database";
import {
  formatFilterChipValue,
  formatFullIso,
  formatShortTimestamp,
  isRecordId,
  isTimestampField,
  summarizeObject,
} from "./database-format";

export function RecordLinkChip(props: { id: string; onOpen: (id: string) => void }): JSX.Element {
  return (
    <Button
      variant="quiet"
      size="sm"
      title={`Inspect ${props.id}`}
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen(props.id);
      }}
    >
      {props.id}
    </Button>
  );
}

function GridCell(props: {
  field: FieldSpec;
  value: unknown;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const val = () => props.value;
  const ts = () => (isTimestampField(props.field.name, props.field.typeLabel) ? formatShortTimestamp(val()) : null);

  return (
    <Show
      when={val() !== null && val() !== undefined}
      fallback={<span class="font-mono text-data text-ink-3">—</span>}
    >
      <Show
        when={isRecordId(val())}
        fallback={
          <Show
            when={ts()}
            fallback={
              <Show
                when={typeof val() === "boolean"}
                fallback={
                  <Show
                    when={typeof val() === "object"}
                    fallback={
                      <span
                        class={
                          typeof val() === "number"
                            ? "font-mono text-data tabular-nums text-ink"
                            : "block max-w-menu truncate text-row text-ink"
                        }
                        title={String(val())}
                      >
                        {String(val())}
                      </span>
                    }
                  >
                    <span class="inline-flex rounded-xs bg-chip px-1 font-mono text-data text-ink-2">
                      {summarizeObject(val())}
                    </span>
                  </Show>
                }
              >
                <span class="font-mono text-data text-ink-2">{val() ? "true" : "false"}</span>
              </Show>
            }
          >
            {(label) => (
              <span class="font-mono text-data tabular-nums text-ink-2" title={formatFullIso(val())}>
                {label()}
              </span>
            )}
          </Show>
        }
      >
        <RecordLinkChip id={val() as string} onOpen={props.onOpenRecord} />
      </Show>
    </Show>
  );
}

function collectColumns(fields: FieldSpec[], rows: Record<string, unknown>[]): FieldSpec[] {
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
  return [...fields, ...extras];
}

export function DatabaseGrid(props: {
  fields: FieldSpec[];
  rows: Record<string, unknown>[];
  selectedId?: string;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  filter?: TableFilter;
  distinctValues: DistinctCount[];
  onSelectRow: (row: Record<string, unknown>) => void;
  onOpenRecord: (id: string) => void;
  onLoadMore: () => void;
  onClearFilter: () => void;
  onApplyDistinct: (field: string, value: unknown) => void;
}): JSX.Element {
  const columns = () => collectColumns(props.fields, props.rows);

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <Show
        when={props.rows.length > 0 || props.loading}
        fallback={
          <EmptyGridState
            filter={props.filter}
            distinctValues={props.distinctValues}
            onClearFilter={props.onClearFilter}
            onApplyDistinct={props.onApplyDistinct}
          />
        }
      >
        <DataTable
          columns={columns()}
          rows={props.rows}
          selectedId={props.selectedId}
          onSelectRow={props.onSelectRow}
          onOpenRecord={props.onOpenRecord}
        />
        <Show when={props.hasMore}>
          <div class="flex items-center justify-center border-t border-edge px-4 py-2">
            <Button variant="outline" size="sm" disabled={props.loadingMore} onClick={props.onLoadMore}>
              {props.loadingMore ? "Loading…" : "Load more rows"}
            </Button>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function DataTable(props: {
  columns: FieldSpec[];
  rows: Record<string, unknown>[];
  selectedId?: string;
  onSelectRow: (row: Record<string, unknown>) => void;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  return (
    <div class="min-h-0 flex-1 overflow-auto">
      <table class="w-full border-collapse text-left">
        <thead class="sticky top-0 z-10 bg-stage">
          <tr class="border-b border-edge">
            <For each={props.columns}>
              {(col) => (
                <th class="px-3 py-2 align-bottom font-medium whitespace-nowrap">
                  <div class="flex items-baseline gap-2">
                    <span class="font-mono text-label text-ink">{col.name}</span>
                    <span class="font-mono text-data text-ink-3">{col.typeLabel}</span>
                  </div>
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={props.rows}>
            {(row) => {
              const rowId = () => (typeof row._id === "string" ? row._id : "");
              const active = () => rowId() !== "" && props.selectedId === rowId();
              return (
                <tr
                  onClick={() => props.onSelectRow(row)}
                  class={
                    active()
                      ? "cursor-pointer border-b border-edge-soft bg-selected"
                      : "cursor-pointer border-b border-edge-soft hover:bg-hover"
                  }
                >
                  <For each={props.columns}>
                    {(col) => (
                      <td class="px-3 py-2 align-middle whitespace-nowrap">
                        <GridCell field={col} value={row[col.name]} onOpenRecord={props.onOpenRecord} />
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

function EmptyGridState(props: {
  filter?: TableFilter;
  distinctValues: DistinctCount[];
  onClearFilter: () => void;
  onApplyDistinct: (field: string, value: unknown) => void;
}): JSX.Element {
  return (
    <div class="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <Show
        when={props.filter}
        fallback={
          <>
            <p class="text-row font-medium text-ink">No rows in this table yet</p>
            <p class="max-w-read text-label text-ink-2">
              Records written by this plugin will appear here immediately.
            </p>
          </>
        }
      >
        {(active) => (
          <>
            <p class="text-row font-medium text-ink">
              No rows match{" "}
              <span class="font-mono text-data">
                {active().field} {active().op} {active().value}
              </span>
            </p>
            <Show when={props.distinctValues.length > 0}>
              <p class="text-label text-ink-2">Values present in {active().field}:</p>
              <div class="flex max-w-read flex-wrap justify-center gap-2">
                <For each={props.distinctValues}>
                  {(entry) => (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => props.onApplyDistinct(active().field, entry.value)}
                    >
                      {formatFilterChipValue(entry.value)} ({entry.count})
                    </Button>
                  )}
                </For>
              </div>
            </Show>
            <Button variant="outline" size="sm" onClick={props.onClearFilter}>
              Clear filter
            </Button>
          </>
        )}
      </Show>
    </div>
  );
}
