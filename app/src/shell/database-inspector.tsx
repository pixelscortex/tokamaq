// The record inspector (Paper "Record inspector"): a 380 px tray beside the grid with the
// record id, Fields | Raw JSON, Copy ID and Copy JSON, a dense typed field list whose refs
// open their record, and the relations: tables whose refs point at this record.
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { Button, Icon, icons } from "@tokamaq/ui";
import type { FieldSpec, PluginTableGroup, TableFilter } from "../host/database";
import { copyText, type InspectorLookups, recordLabel, reverseRelations } from "./database-format";
import { InspectorField } from "./database-fields";
import { Segmented, TableMark } from "./database-parts";
import { shellIcons } from "./icons";

export function RecordInspector(props: {
  record: Record<string, unknown>;
  plugin: string;
  table: string;
  fields: FieldSpec[];
  groups: PluginTableGroup[];
  loading: boolean;
  lookups: InspectorLookups;
  onClose: () => void;
  onOpenRecord: (id: string) => void;
  onOpenTable: (plugin: string, table: string, filter: TableFilter) => void;
}): JSX.Element {
  const [tab, setTab] = createSignal<"fields" | "json">("fields");
  const [copied, setCopied] = createSignal<"id" | "json">();
  const recordId = () => (typeof props.record._id === "string" ? props.record._id : "");
  const specs = () => new Map(props.fields.map((f) => [f.name, f]));
  const json = () => JSON.stringify(props.record, null, 2);
  function copy(kind: "id" | "json", text: string) {
    copyText(text);
    setCopied(kind);
    setTimeout(() => setCopied((now) => (now === kind ? undefined : now)), 1500);
  }
  return (
    <div class="flex w-db-inspector shrink-0 py-1 pe-1">
      <aside
        aria-label="Record inspector"
        class="flex min-w-0 flex-1 flex-col overflow-hidden rounded-sm bg-tray"
      >
        <InspectorHeader id={recordId()} onClose={props.onClose} />
        <div class="flex shrink-0 items-center justify-between gap-2 px-4 pb-3">
          <Segmented
            label="Inspector view"
            well="stage"
            value={tab()}
            options={[
              { value: "fields", label: "Fields" },
              { value: "json", label: "Raw JSON" },
            ]}
            onChange={setTab}
          />
          <div class="flex items-center gap-1">
            <Button variant="quiet" size="sm" icon={shellIcons.copy} onClick={() => copy("id", recordId())}>
              {copied() === "id" ? "Copied" : "Copy ID"}
            </Button>
            <Button variant="quiet" size="sm" icon={shellIcons.braces} onClick={() => copy("json", json())}>
              {copied() === "json" ? "Copied" : "Copy JSON"}
            </Button>
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto" aria-busy={props.loading ? "true" : undefined}>
          <Show
            when={tab() === "fields"}
            fallback={
              <pre class="px-4 pb-4 font-mono text-data whitespace-pre-wrap text-ink wrap-anywhere">
                {json()}
              </pre>
            }
          >
            <table class="w-full border-collapse">
              <tbody>
                <For each={Object.entries(props.record)}>
                  {([name, value]) => (
                    <InspectorField
                      name={name}
                      spec={specs().get(name)}
                      value={value}
                      plugin={props.plugin}
                      lookups={props.lookups}
                      onOpenRecord={props.onOpenRecord}
                    />
                  )}
                </For>
              </tbody>
            </table>
            <Relations {...props} recordId={recordId()} />
          </Show>
        </div>
      </aside>
    </div>
  );
}

function InspectorHeader(props: { id: string; onClose: () => void }): JSX.Element {
  const label = () => recordLabel(props.id, undefined);
  return (
    <header class="flex h-12 shrink-0 items-center justify-between gap-2 ps-4 pe-2">
      <h2 class="min-w-0 truncate font-mono text-row font-medium text-ink" title={props.id}>
        <span class="font-normal text-ink-3">{label().prefix}</span>
        {label().key}
      </h2>
      <Button variant="ghost" icon={icons.close} label="Close inspector" onClick={props.onClose} />
    </header>
  );
}

function Relations(props: {
  recordId: string;
  plugin: string;
  table: string;
  groups: PluginTableGroup[];
  lookups: InspectorLookups;
  onOpenTable: (plugin: string, table: string, filter: TableFilter) => void;
}): JSX.Element {
  const relations = () => reverseRelations(props.groups, props.plugin, props.table);
  return (
    <Show when={relations().length > 0 && props.recordId}>
      <section aria-label="Relations" class="mt-2 flex flex-col border-t border-edge-soft px-2 pt-3 pb-2">
        <div class="flex h-6 items-center justify-between px-2">
          <h3 class="text-label text-ink-3">Relations</h3>
          <span class="text-label font-normal text-ink-3 opacity-70">records that point here</span>
        </div>
        <For each={relations()}>
          {(relation) => (
            <RelationRow
              plugin={relation.plugin}
              table={relation.table.table}
              field={relation.field.name}
              edge={relation.edge}
              current={props.plugin}
              recordId={props.recordId}
              lookups={props.lookups}
              onOpen={() =>
                props.onOpenTable(relation.plugin, relation.table.table, {
                  field: relation.field.name,
                  op: "eq",
                  value: props.recordId,
                })
              }
            />
          )}
        </For>
      </section>
    </Show>
  );
}

function RelationRow(props: {
  plugin: string;
  table: string;
  field: string;
  edge: boolean;
  current: string;
  recordId: string;
  lookups: InspectorLookups;
  onOpen: () => void;
}): JSX.Element {
  const [count, setCount] = createSignal<number>();
  createEffect(
    () => [props.plugin, props.table, props.field, props.recordId] as const,
    ([plugin, table, field, id]) => {
      setCount(undefined);
      void props.lookups.count(plugin, table, field, id).then(setCount);
    },
  );
  const name = () => (props.plugin === props.current ? props.table : `${props.plugin}/${props.table}`);
  return (
    <a
      href={`#${props.plugin}/${props.table}`}
      class="flex h-8 shrink-0 items-center gap-2 rounded-sm px-2 text-ink-3 no-underline transition duration-200 hover:bg-card focus-ring"
      onClick={(event) => {
        event.preventDefault();
        props.onOpen();
      }}
    >
      <TableMark edge={props.edge} />
      <span class="font-mono text-data text-ink">{name()}</span>
      <span class="min-w-0 flex-1 truncate font-mono text-data">.{props.field}</span>
      <span class="w-8 shrink-0 text-end font-mono text-data text-ink-2 tabular-nums">{count() ?? ""}</span>
      <Icon path={shellIcons.forward} size={12} />
    </a>
  );
}
