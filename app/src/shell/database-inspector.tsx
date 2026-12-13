import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { Button, Chip, icons, Tabs } from "@tokamaq/ui";
import type { FieldSpec, IndexSpec } from "../host/database";
import {
  copyText,
  formatFullIso,
  formatShortTimestamp,
  isRecordId,
  isTimestampField,
} from "./database-format";
import { RecordLinkChip } from "./database-grid";
import { shellIcons } from "./icons";

export function RecordInspector(props: {
  record: Record<string, unknown>;
  fields: FieldSpec[];
  breadcrumb: string;
  loading: boolean;
  onClose: () => void;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const [tab, setTab] = createSignal<"fields" | "json">("fields");
  const [copied, setCopied] = createSignal<"id" | "json" | null>(null);
  const recordId = () => (typeof props.record._id === "string" ? props.record._id : "");
  const fieldByName = () => new Map(props.fields.map((f) => [f.name, f]));
  const prettyJson = () => JSON.stringify(props.record, null, 2);

  function markCopied(kind: "id" | "json", text: string) {
    copyText(text);
    setCopied(kind);
    setTimeout(() => {
      if (copied() === kind) setCopied(null);
    }, 1500);
  }

  return (
    <aside
      aria-label="Record inspector"
      class="flex h-full w-(--container-fold) shrink-0 flex-col border-l border-edge bg-tray"
    >
      <div class="flex items-start justify-between gap-2 border-b border-edge px-4 py-3">
        <div class="min-w-0 flex-1">
          <p class="truncate text-label text-ink-3">{props.breadcrumb}</p>
          <p class="truncate font-mono text-row text-ink" title={recordId()}>
            {recordId() || "Record"}
          </p>
        </div>
        <Button variant="ghost" size="sm" icon={icons.close} label="Close inspector" onClick={props.onClose} />
      </div>

      <InspectorToolbar
        tab={tab()}
        copied={copied()}
        onTab={setTab}
        onCopyId={() => markCopied("id", recordId())}
        onCopyJson={() => markCopied("json", prettyJson())}
      />

      <Show when={props.loading}>
        <p class="px-4 py-2 text-label text-ink-3">Loading record…</p>
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <Show
          when={tab() === "fields"}
          fallback={
            <pre class="overflow-x-auto rounded-sm bg-card p-3 font-mono text-data text-ink">{prettyJson()}</pre>
          }
        >
          <dl class="flex flex-col gap-3">
            <For each={Object.entries(props.record)}>
              {([key, value]) => (
                <InspectorField
                  name={key}
                  spec={fieldByName().get(key)}
                  value={value}
                  onOpenRecord={props.onOpenRecord}
                />
              )}
            </For>
          </dl>
        </Show>
      </div>
    </aside>
  );
}

function InspectorToolbar(props: {
  tab: "fields" | "json";
  copied: "id" | "json" | null;
  onTab: (tab: "fields" | "json") => void;
  onCopyId: () => void;
  onCopyJson: () => void;
}): JSX.Element {
  return (
    <div class="flex items-center justify-between gap-2 border-b border-edge px-4 py-2">
      <Tabs.Root value={props.tab} onValueChange={(next) => props.onTab(next as "fields" | "json")}>
        <Tabs.List aria-label="Inspector view">
          <Tabs.Tab value="fields">Fields</Tabs.Tab>
          <Tabs.Tab value="json">Raw JSON</Tabs.Tab>
        </Tabs.List>
      </Tabs.Root>
      <div class="flex items-center gap-1">
        <Button variant="ghost" size="sm" icon={shellIcons.copy} onClick={props.onCopyId}>
          {props.copied === "id" ? "Copied" : "ID"}
        </Button>
        <Button variant="ghost" size="sm" icon={shellIcons.copy} onClick={props.onCopyJson}>
          {props.copied === "json" ? "Copied" : "JSON"}
        </Button>
      </div>
    </div>
  );
}

function InspectorField(props: {
  name: string;
  spec?: FieldSpec;
  value: unknown;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const ts = () =>
    isTimestampField(props.name, props.spec?.typeLabel) ? formatShortTimestamp(props.value) : null;
  const iso = () => (ts() ? formatFullIso(props.value) : undefined);

  return (
    <div class="flex flex-col gap-1 border-b border-edge-soft pb-2">
      <dt class="flex items-baseline justify-between gap-2">
        <span class="font-mono text-label text-ink-2">{props.name}</span>
        <Show when={props.spec?.typeLabel}>
          {(label) => <span class="font-mono text-data text-ink-3">{label()}</span>}
        </Show>
      </dt>
      <dd class="min-w-0 break-words">
        <Show
          when={props.value !== null && props.value !== undefined}
          fallback={<span class="font-mono text-data text-ink-3">null</span>}
        >
          <Show
            when={isRecordId(props.value)}
            fallback={
              <Show
                when={typeof props.value === "object"}
                fallback={
                  <div class="flex flex-col gap-0">
                    <span class="font-mono text-data text-ink">{ts() ?? String(props.value)}</span>
                    <Show when={iso()}>
                      {(full) => <span class="font-mono text-data text-ink-3">{full()}</span>}
                    </Show>
                  </div>
                }
              >
                <pre class="max-h-16 overflow-auto rounded-xs bg-card p-2 font-mono text-data text-ink">
                  {JSON.stringify(props.value, null, 2)}
                </pre>
              </Show>
            }
          >
            <RecordLinkChip id={props.value as string} onOpen={props.onOpenRecord} />
          </Show>
        </Show>
      </dd>
    </div>
  );
}

export function SchemaView(props: {
  pluginTitle: string;
  pluginVersion?: string;
  table: string;
  fields: FieldSpec[];
  indexes: IndexSpec[];
  activeIndex?: string;
  onUseIndex: (indexName: string) => void;
}): JSX.Element {
  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <div class="mx-auto flex max-w-thread flex-col gap-6">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-row font-semibold text-ink">Fields</h2>
            <p class="text-label text-ink-2">
              Declared schema for <span class="font-mono">{props.table}</span>
            </p>
          </div>
          <Show when={props.pluginVersion}>
            {(version) => (
              <Chip tone="added" size="sm">
                Matches {props.pluginTitle} {version()}
              </Chip>
            )}
          </Show>
        </div>
        <SchemaFieldsTable fields={props.fields} />
        <SchemaIndexesList
          indexes={props.indexes}
          activeIndex={props.activeIndex}
          onUseIndex={props.onUseIndex}
        />
      </div>
    </div>
  );
}

function SchemaFieldsTable(props: { fields: FieldSpec[] }): JSX.Element {
  return (
    <div class="overflow-x-auto rounded-md border border-edge bg-card">
      <table class="w-full border-collapse text-left">
        <thead>
          <tr class="border-b border-edge">
            <th class="px-3 py-2 text-label text-ink-3">Field</th>
            <th class="px-3 py-2 text-label text-ink-3">Type</th>
            <th class="px-3 py-2 text-label text-ink-3">Validator</th>
            <th class="px-3 py-2 text-label text-ink-3">Indexes</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.fields}>
            {(field) => (
              <tr class="border-b border-edge-soft last:border-b-0">
                <td class="px-3 py-2 font-mono text-data text-ink">{field.name}</td>
                <td class="px-3 py-2 font-mono text-data text-ink-2">{field.typeLabel}</td>
                <td class="px-3 py-2 font-mono text-data text-ink-3">{field.validator}</td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap gap-1">
                    <Show
                      when={field.indexedBy.length > 0}
                      fallback={<span class="font-mono text-data text-ink-3">—</span>}
                    >
                      <For each={field.indexedBy}>
                        {(idx) => (
                          <Chip size="sm" mono>
                            {idx}
                          </Chip>
                        )}
                      </For>
                    </Show>
                  </div>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

function SchemaIndexesList(props: {
  indexes: IndexSpec[];
  activeIndex?: string;
  onUseIndex: (indexName: string) => void;
}): JSX.Element {
  return (
    <div class="flex flex-col gap-3">
      <div>
        <h2 class="text-row font-semibold text-ink">B-tree Indexes</h2>
        <p class="text-label text-ink-2">
          Declared indexes maintained by SurrealDB KV storage for fast ordered lookups.
        </p>
      </div>
      <Show
        when={props.indexes.length > 0}
        fallback={
          <p class="rounded-md border border-edge bg-card px-4 py-3 text-label text-ink-2">
            No secondary indexes declared. Queries scan in creation-time order.
          </p>
        }
      >
        <div class="flex flex-col divide-y divide-edge-soft rounded-md border border-edge bg-card">
          <For each={props.indexes}>
            {(idx) => (
              <div class="flex items-center justify-between gap-3 px-4 py-3">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-row text-ink">{idx.name}</span>
                    <Show when={idx.unique}>
                      <Chip size="sm">unique</Chip>
                    </Show>
                    <Show when={props.activeIndex === idx.name}>
                      <Chip size="sm" tone="info">
                        in use
                      </Chip>
                    </Show>
                  </div>
                  <p class="mt-1 font-mono text-data text-ink-3">[{idx.fields.join(", ")}]</p>
                </div>
                <Button variant="outline" size="sm" onClick={() => props.onUseIndex(idx.name)}>
                  Query with index
                </Button>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
