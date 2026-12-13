// Small token-built parts the database viewer repeats (Paper "Flow · Database viewer v2"):
// the 28 px segmented switch, record-link chips, JSON pills, null marks and times with
// their full ISO tooltip. Compact controls use the ui-sdk parts directly, styled from
// tokens, because the kit's Button owns a 24 or 32 px look.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button as BaseButton } from "@ui-sdk/solid/button";
import { Tabs as BaseTabs, TabsList, TabsTab } from "@ui-sdk/solid/tabs";
import { TooltipTrigger } from "@ui-sdk/solid/tooltip";
import { Icon, Tooltip } from "@tokamaq/ui";
import { formatFullIso, recordLabel } from "./database-format";
import { shellIcons } from "./icons";

/**
 * Two or three choices in one well: 32 tall with a 4 px inset, so each 24 px choice
 * keeps the concentric 4 px corner. `well="stage"` sits it on the tray (the inspector).
 */
export function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  well?: "tray" | "stage";
  onChange: (value: T) => void;
}): JSX.Element {
  return (
    <BaseTabs value={props.value} onValueChange={(next: string | null) => next && props.onChange(next as T)}>
      <TabsList
        aria-label={props.label}
        class={
          props.well === "stage"
            ? "flex h-8 items-center gap-1 rounded-sm bg-stage p-1"
            : "flex h-8 items-center gap-1 rounded-sm bg-tray p-1"
        }
      >
        <For each={props.options}>
          {(option) => (
            <TabsTab
              value={option.value}
              class="flex h-6 cursor-pointer items-center rounded-xs px-2 text-label font-normal whitespace-nowrap text-ink-3 transition duration-200 hover:text-ink data-selected:bg-band data-selected:font-medium data-selected:text-ink focus-ring"
            >
              {option.label}
            </TabsTab>
          )}
        </For>
      </TabsList>
    </BaseTabs>
  );
}

/**
 * A record id as a grey chip: the table as a muted prefix, then the key in ink. It opens
 * the record in the inspector; with `arrow` it carries the inspector's trailing arrow.
 */
export function RecordLink(props: {
  id: string;
  plugin?: string;
  arrow?: boolean;
  onOpen: (id: string) => void;
}): JSX.Element {
  const label = () => recordLabel(props.id, props.plugin);
  return (
    <BaseButton
      title={`Inspect ${props.id}`}
      class="inline-flex h-5 max-w-full shrink-0 cursor-pointer items-center gap-1 rounded-xs bg-card px-1 font-mono text-data whitespace-nowrap text-ink transition duration-200 group-data-selected/row:bg-band hover:bg-band focus-ring"
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        props.onOpen(props.id);
      }}
    >
      <span class="truncate">
        <span class="text-ink-3">{label().prefix}</span>
        {label().key}
      </span>
      <Show when={props.arrow}>
        <Icon path={shellIcons.forward} size={12} class="text-ink-2" />
      </Show>
    </BaseButton>
  );
}

/** A compact summary of an array or object: "2 items", "{ 3 keys }". */
export function Pill(props: { children: JSX.Element }): JSX.Element {
  return (
    <span class="inline-flex h-5 items-center rounded-xs bg-card px-1 font-mono text-data whitespace-nowrap text-ink-2 group-data-selected/row:bg-band">
      {props.children}
    </span>
  );
}

/** An explicit null: italic and quiet. A missing value is a dash instead. */
export function NullMark(): JSX.Element {
  return <span class="font-mono text-data text-ink-3 italic opacity-70">null</span>;
}

export function Missing(): JSX.Element {
  return <span class="font-mono text-data text-ink-3">—</span>;
}

/** A relative time ("2m ago") whose tooltip carries the full ISO timestamp. */
export function TimeAgo(props: { value: unknown; label: string }): JSX.Element {
  return (
    <Tooltip.Root>
      <TooltipTrigger
        aria-label={`${props.label}, ${formatFullIso(props.value) ?? ""}`}
        class="cursor-default font-mono text-data whitespace-nowrap tabular-nums"
        render={(trigger) => <span {...trigger} />}
      >
        {props.label}
      </TooltipTrigger>
      <Tooltip.Content side="top" sideOffset={4}>
        <span class="font-mono text-data">{formatFullIso(props.value)}</span>
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

/** A plain or edge table mark, 14 px. */
export function TableMark(props: { edge?: boolean }): JSX.Element {
  return <Icon path={props.edge ? shellIcons.dbEdge : shellIcons.dbTable} size={14} />;
}
