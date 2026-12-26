// One field in the record inspector: name, value and type hint on a 28 px line. Refs are
// chips that open their record with the record's name underneath; times show the full
// time and how long ago; arrays and objects fold open to their entries.
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import { Button as BaseButton } from "@ui-sdk/solid/button";
import { Icon, icons } from "@tokamaq/ui";
import type { FieldSpec } from "../host/database";
import {
  formatLongRelative,
  formatSpacedIso,
  type InspectorLookups,
  isRecordId,
  isTimestampField,
  recordLabel,
  summarizeObject,
  typeHint,
} from "./database-format";
import { Missing, NullMark, RecordLink } from "./database-parts";
import { shellIcons } from "./icons";

function hintFor(name: string, spec: FieldSpec | undefined, value: unknown): string {
  if (spec) return typeHint(spec);
  if (value === null || value === undefined) return "";
  if (isRecordId(value)) return "ref";
  if (typeof value === "object") return "json";
  if (typeof value === "boolean") return "bool";
  return isTimestampField(name) && typeof value === "number" ? "ts" : typeof value;
}

/** Arrays of a few plain values start open (tags); objects and long lists start folded. */
function startsOpen(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 5 &&
    value.every((v) => typeof v !== "object" || v === null)
  );
}

export function InspectorField(props: {
  name: string;
  spec?: FieldSpec;
  value: unknown;
  plugin: string;
  lookups: InspectorLookups;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const foldable = () => props.value !== null && typeof props.value === "object";
  const [open, setOpen] = createSignal(untrack(() => startsOpen(props.value)));
  return (
    <tr>
      <td class="w-0 py-1 ps-4 pe-2 align-top whitespace-nowrap">
        <Show
          when={foldable()}
          fallback={
            <span class="flex min-h-5 items-center font-mono text-data text-ink-2">{props.name}</span>
          }
        >
          <BaseButton
            aria-expanded={open() ? "true" : "false"}
            class="flex min-h-5 cursor-pointer items-center gap-1 rounded-xs font-mono text-data text-ink-2 hover:text-ink focus-ring"
            onClick={() => setOpen((v) => !v)}
          >
            {props.name}
            <Icon path={open() ? icons.chevronDown : shellIcons.chevronRight} size={12} class="text-ink-3" />
          </BaseButton>
        </Show>
      </td>
      <td class="w-full max-w-0 py-1 align-top">
        <FieldValue {...props} open={open()} />
      </td>
      <td class="w-0 py-1 ps-2 pe-4 text-end align-top whitespace-nowrap">
        <span class="flex min-h-5 items-center justify-end font-mono text-data text-ink-3 opacity-70">
          {hintFor(props.name, props.spec, props.value)}
        </span>
      </td>
    </tr>
  );
}

function FieldValue(props: {
  name: string;
  spec?: FieldSpec;
  value: unknown;
  plugin: string;
  open: boolean;
  lookups: InspectorLookups;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const value = () => props.value;
  const time = () =>
    isTimestampField(props.name, props.spec?.typeLabel) ? formatSpacedIso(value()) : undefined;
  return (
    <Switch
      fallback={
        <span class="flex min-h-5 items-center text-label font-normal text-ink wrap-anywhere">
          {String(value())}
        </span>
      }
    >
      <Match when={value() === undefined}>
        <Missing />
      </Match>
      <Match when={value() === null}>
        <span class="flex min-h-5 items-center">
          <NullMark />
        </span>
      </Match>
      <Match when={props.name === "_id" && typeof value() === "string"}>
        <span class="flex min-h-5 items-center font-mono text-data text-ink wrap-anywhere">
          <span class="text-ink-3">{recordLabel(value() as string, props.plugin).prefix}</span>
          {recordLabel(value() as string, props.plugin).key}
        </span>
      </Match>
      <Match when={isRecordId(value())}>
        <RefValue
          id={value() as string}
          plugin={props.plugin}
          lookups={props.lookups}
          onOpen={props.onOpenRecord}
        />
      </Match>
      <Match when={time()}>
        {(iso) => (
          <span class="flex flex-col">
            <span class="flex min-h-5 items-center font-mono text-data text-ink">{iso()}</span>
            <span class="text-label font-normal text-ink-3">{formatLongRelative(value())}</span>
          </span>
        )}
      </Match>
      <Match when={typeof value() === "boolean" || typeof value() === "number"}>
        <span
          class={
            value() === false
              ? "flex min-h-5 items-center font-mono text-data text-ink-3"
              : "flex min-h-5 items-center font-mono text-data text-ink"
          }
        >
          {String(value())}
        </span>
      </Match>
      <Match when={typeof value() === "object"}>
        <JsonValue
          value={value() as object}
          open={props.open}
          plugin={props.plugin}
          onOpenRecord={props.onOpenRecord}
        />
      </Match>
    </Switch>
  );
}

function RefValue(props: {
  id: string;
  plugin: string;
  lookups: InspectorLookups;
  onOpen: (id: string) => void;
}): JSX.Element {
  const [label, setLabel] = createSignal<string>();
  createEffect(
    () => props.id,
    (id) => {
      setLabel(undefined);
      void props.lookups.label(id).then(setLabel);
    },
  );
  return (
    <span class="flex flex-col items-start gap-1">
      <RecordLink id={props.id} plugin={props.plugin} arrow onOpen={props.onOpen} />
      <Show when={label()}>{(text) => <span class="text-label font-normal text-ink-2">{text()}</span>}</Show>
    </span>
  );
}

function JsonValue(props: {
  value: object;
  open: boolean;
  plugin: string;
  onOpenRecord: (id: string) => void;
}): JSX.Element {
  const entries = () => Object.entries(props.value);
  return (
    <span class="flex flex-col gap-1">
      <span class="flex min-h-5 items-center font-mono text-data text-ink-3">
        {summarizeObject(props.value)}
      </span>
      <Show when={props.open}>
        <For each={entries()}>
          {([key, item]) => (
            <span class="flex items-start gap-2 font-mono text-data">
              <span class="shrink-0 text-ink-3 opacity-70">{key}</span>
              <Show
                when={isRecordId(item)}
                fallback={<span class="min-w-0 text-ink wrap-anywhere">{JSON.stringify(item)}</span>}
              >
                <RecordLink id={item as string} plugin={props.plugin} onOpen={props.onOpenRecord} />
              </Show>
            </span>
          )}
        </For>
      </Show>
    </span>
  );
}
