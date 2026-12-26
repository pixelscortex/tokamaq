// The Schema & Indexes view (Paper "2 · Schema & Indexes view"): the fields table and the
// table's references on the left; the B-tree indexes (the one the Data view reads marked
// "in use") and the schema card with its single "Matches <plugin> <version>" check on the right.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button as BaseButton } from "@ui-sdk/solid/button";
import { Icon, icons } from "@tokamaq/ui";
import type { FieldSpec, IndexSpec, PluginTableGroup, TableSummary } from "../host/database";
import {
  compactCount,
  edgeEnds,
  qualifyTarget,
  reverseRelations,
  tableName,
  typeHint,
} from "./database-format";
import { TableMark } from "./database-parts";
import { shellIcons } from "./icons";

const th =
  "h-8 border-b border-edge-soft pe-4 text-start align-middle text-label font-normal whitespace-nowrap text-ink-3";
const td = "h-8 pe-4 align-middle font-mono text-data whitespace-nowrap";

export function SchemaView(props: {
  group: PluginTableGroup;
  table: TableSummary;
  groups: PluginTableGroup[];
  fields: FieldSpec[];
  indexes: IndexSpec[];
  activeIndex: string;
  onUseIndex: (name: string) => void;
  onOpenTable: (plugin: string, table: string) => void;
}): JSX.Element {
  return (
    <div class="flex min-h-0 flex-1 gap-6 overflow-y-auto px-4 pb-4">
      <div class="flex min-w-0 flex-1 flex-col gap-6 pt-2">
        <section aria-label="Fields" class="flex flex-col">
          <div class="flex h-8 items-center justify-between">
            <h2 class="text-row font-medium text-ink">
              Fields <span class="font-mono text-data font-normal text-ink-3">{props.fields.length}</span>
            </h2>
            <span class="font-mono text-data text-ink-3">
              {props.group.id}/{props.table.table}
            </span>
          </div>
          <FieldsTable fields={props.fields} />
        </section>
        <References {...props} />
      </div>
      <div class="flex w-db-inspector shrink-0 flex-col gap-3">
        <IndexesCard
          indexes={props.indexes}
          rows={props.table.rowCount}
          active={props.activeIndex}
          onUse={props.onUseIndex}
        />
        <SchemaCard group={props.group} table={props.table} />
        <p class="flex items-start gap-2 px-4 text-label font-normal text-ink-3">
          <Icon path={shellIcons.lock} size={12} class="mt-1" />
          Read-only. The schema changes when the {props.group.title} plugin ships a migration.
        </p>
      </div>
    </div>
  );
}

function FieldsTable(props: { fields: FieldSpec[] }): JSX.Element {
  return (
    <table class="w-full border-separate border-spacing-0">
      <thead>
        <tr>
          <th class={th}>Field</th>
          <th class={th}>Type</th>
          <th class={th}>Validator</th>
          <th class={th}>Optional</th>
          <th class={th}>Used by index</th>
        </tr>
      </thead>
      <tbody>
        <For each={props.fields}>
          {(field) => (
            <tr>
              <td class={`${td} font-medium text-ink`}>{field.name}</td>
              <td class={`${td} text-ink-2`}>{typeHint(field)}</td>
              <td class={`${td} text-ink-2`}>{field.validator}</td>
              <td class={`${td} text-ink-3`}>{field.optional ? "yes" : "—"}</td>
              <td class="h-8 align-middle">
                <span class="flex flex-wrap gap-1">
                  <For each={field.indexedBy}>
                    {(idx) => (
                      <span class="inline-flex h-5 items-center rounded-xs bg-tray px-1 font-mono text-data text-ink-2">
                        {idx}
                      </span>
                    )}
                  </For>
                </span>
              </td>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}

function References(props: {
  group: PluginTableGroup;
  table: TableSummary;
  groups: PluginTableGroup[];
  onOpenTable: (plugin: string, table: string) => void;
}): JSX.Element {
  const outgoing = () =>
    props.table.fields
      .filter((f) => f.refTarget && f.name !== "_id")
      .map((f) => ({ field: f, target: qualifyTarget(f.refTarget!, props.group.id) }));
  const incoming = () => reverseRelations(props.groups, props.group.id, props.table.table);
  const edge = () => edgeEnds(props.table);
  return (
    <Show when={outgoing().length + incoming().length > 0}>
      <section aria-label="Edges and references" class="flex flex-col gap-2">
        <h2 class="flex h-8 items-center gap-2 text-row font-medium text-ink">
          {edge() ? "Edge" : "References"}
          <span class="font-mono text-data font-normal text-ink-3">
            {outgoing().length + incoming().length} refs
          </span>
        </h2>
        <Show when={edge()}>
          {(ends) => (
            <EdgeBanner
              from={qualifyTarget(ends().from.refTarget!, props.group.id)}
              to={qualifyTarget(ends().to.refTarget!, props.group.id)}
              current={props.group.id}
            />
          )}
        </Show>
        <div class="flex flex-col">
          <For each={outgoing()}>
            {(ref) => (
              <RefLine
                kind="Points to"
                field={ref.field.name}
                target={ref.target}
                current={props.group.id}
                note={
                  ref.target.startsWith("host/")
                    ? "host table"
                    : ref.target.startsWith(`${props.group.id}/`)
                      ? ""
                      : "other plugin"
                }
                optional={ref.field.optional}
                onOpen={props.onOpenTable}
              />
            )}
          </For>
          <For each={incoming()}>
            {(rel) => (
              <RefLine
                kind="Pointed to by"
                field={`${tableName(rel.plugin, rel.table.table, props.group.id)}.${rel.field.name}`}
                target={`${rel.plugin}/${rel.table.table}`}
                current={props.group.id}
                note={`${compactCount(rel.table.rowCount)} rows`}
                onOpen={props.onOpenTable}
              />
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

function RefLine(props: {
  kind: string;
  field: string;
  target: string;
  current: string;
  note: string;
  optional?: boolean;
  onOpen: (plugin: string, table: string) => void;
}): JSX.Element {
  const parts = () => props.target.split("/");
  return (
    <div class="flex h-8 items-center gap-4">
      <span class="w-16 shrink-0 text-label font-normal text-ink-3">{props.kind}</span>
      <span class="min-w-0 flex-1 truncate font-mono text-data text-ink">{props.field}</span>
      <BaseButton
        class="inline-flex h-5 cursor-pointer items-center rounded-xs bg-tray px-1 font-mono text-data text-ink-2 hover:bg-card hover:text-ink focus-ring"
        onClick={() => props.onOpen(parts()[0], parts()[1])}
      >
        {tableName(parts()[0], parts()[1], props.current)}
      </BaseButton>
      <span class="w-db-tables shrink-0 text-end font-mono text-data text-ink-3">
        {[props.note, props.optional ? "optional" : ""].filter(Boolean).join(" · ")}
      </span>
    </div>
  );
}

export function EdgeBanner(props: {
  from: string;
  to: string;
  current: string;
  note?: JSX.Element;
}): JSX.Element {
  const name = (target: string) => {
    const [plugin, table] = target.split("/");
    return tableName(plugin, table, props.current);
  };
  return (
    <div class="flex h-12 shrink-0 items-center gap-3 rounded-sm bg-tray px-3">
      <span class="inline-flex h-6 items-center gap-1 rounded-xs bg-card px-2 font-mono text-data text-ink">
        <span class="font-sans text-label font-normal text-ink-3">from</span>
        {name(props.from)}
      </span>
      <span aria-hidden="true" class="h-px w-12 bg-edge" />
      <span class="flex items-center gap-1 text-label font-normal text-ink-2">
        <TableMark edge />
        links
      </span>
      <span aria-hidden="true" class="h-px w-12 bg-edge" />
      <Icon path={shellIcons.chevronRight} size={12} class="text-ink-3" />
      <span class="inline-flex h-6 items-center gap-1 rounded-xs bg-card px-2 font-mono text-data text-ink">
        <span class="font-sans text-label font-normal text-ink-3">to</span>
        {name(props.to)}
      </span>
      <span class="min-w-0 flex-1" />
      <Show when={props.note}>
        <span class="truncate text-label font-normal text-ink-2">{props.note}</span>
      </Show>
    </div>
  );
}

function IndexesCard(props: {
  indexes: IndexSpec[];
  rows: number;
  active: string;
  onUse: (name: string) => void;
}): JSX.Element {
  const all = () => [
    { name: "", label: "_creationTime", fields: ["_creationTime"], note: "default order" },
    ...props.indexes.map((idx) => ({
      name: idx.name,
      label: idx.name,
      fields: idx.fields,
      note: [idx.fields.length > 1 ? "compound" : "", idx.unique ? "unique" : ""].filter(Boolean).join(" · "),
    })),
  ];
  return (
    <section aria-label="Indexes" class="flex flex-col gap-1 rounded-sm bg-tray p-4">
      <div class="flex items-center justify-between pb-2">
        <h2 class="text-row font-medium text-ink">
          Indexes <span class="font-mono text-data font-normal text-ink-3">{all().length}</span>
        </h2>
        <span class="text-label font-normal text-ink-3">
          B-tree · {compactCount(props.rows)} entries each
        </span>
      </div>
      <For each={all()}>
        {(idx) => (
          <BaseButton
            data-selected={props.active === idx.name ? "" : undefined}
            title={props.active === idx.name ? "Used by the Data view" : "Read the Data view in this order"}
            class="flex cursor-pointer flex-col items-start gap-1 rounded-xs px-2 py-2 text-start transition duration-200 hover:bg-card data-selected:bg-card focus-ring"
            onClick={() => props.onUse(idx.name)}
          >
            <span class="flex w-full items-center justify-between gap-2">
              <span class="font-mono text-data font-medium text-ink">{idx.label}</span>
              <span class="text-label font-normal text-ink-3">
                {props.active === idx.name ? "in use · Data view" : idx.note}
              </span>
            </span>
            <span class="flex flex-wrap items-center gap-1">
              <For each={idx.fields}>
                {(f, i) => (
                  <>
                    <Show when={i() > 0}>
                      <Icon path={shellIcons.chevronRight} size={12} class="text-ink-3" />
                    </Show>
                    <span class="inline-flex h-5 items-center rounded-xs bg-band px-1 font-mono text-data text-ink-2">
                      {f}
                    </span>
                  </>
                )}
              </For>
            </span>
          </BaseButton>
        )}
      </For>
    </section>
  );
}

function SchemaCard(props: { group: PluginTableGroup; table: TableSummary }): JSX.Element {
  const facts = () => [
    ["Owner", props.group.id === "host" ? "Host" : `${props.group.title} plugin`],
    ["Namespace", `${props.group.id}/${props.table.table}`],
    ["Size", `${compactCount(props.table.rowCount)} rows`],
  ];
  return (
    <section aria-label="Schema" class="flex flex-col gap-1 rounded-sm bg-tray p-4">
      <div class="flex items-center justify-between pb-2">
        <h2 class="text-row font-medium text-ink">Schema</h2>
        <Show
          when={props.group.version}
          fallback={<span class="text-label font-normal text-ink-3">Built into the host</span>}
        >
          {(version) => (
            <span class="flex items-center gap-1 text-label font-normal text-ink-2">
              <Icon path={icons.check} size={12} class="text-added" />
              Matches {props.group.id} {version()}
            </span>
          )}
        </Show>
      </div>
      <For each={facts()}>
        {([label, value]) => (
          <div class="flex h-6 items-center justify-between">
            <span class="text-label font-normal text-ink-3">{label}</span>
            <span class="font-mono text-data text-ink-2">{value}</span>
          </div>
        )}
      </For>
    </section>
  );
}
