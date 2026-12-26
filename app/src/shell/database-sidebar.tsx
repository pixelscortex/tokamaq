// The tables list (Paper "Tables sidebar"): 232 px on the stage tone with a quiet edge,
// a "Database · 11 tables" header, a compact filter, owner groups with their version, and
// 28 px rows with a table or edge mark, the mono name and a tabular row count.
import type { JSX } from "@solidjs/web";
import { For, onCleanup, Show } from "solid-js";
import { Icon, icons } from "@tokamaq/ui";
import type { PluginTableGroup } from "../host/database";
import { compactCount, edgeEnds } from "./database-format";
import { TableMark } from "./database-parts";

export function TableSidebar(props: {
  groups: PluginTableGroup[];
  tableCount: number;
  loading: boolean;
  search: string;
  server: string;
  selected?: { plugin: string; table: string };
  onSearch: (value: string) => void;
  onSelect: (plugin: string, table: string) => void;
}): JSX.Element {
  let input: HTMLInputElement | undefined;
  useSlashFocus(() => input?.focus());
  return (
    <aside aria-label="Database tables" class="flex w-db-tables shrink-0 flex-col border-e border-edge-soft">
      <header class="flex h-12 shrink-0 items-center justify-between px-4">
        <h1 class="text-row font-medium text-ink">Database</h1>
        <span class="font-mono text-data text-ink-3">
          {props.tableCount} {props.tableCount === 1 ? "table" : "tables"}
        </span>
      </header>
      <div class="shrink-0 px-2 pb-2">
        <label class="flex h-compact cursor-text items-center gap-2 rounded-sm bg-tray px-2 text-ink-3 focus-within:inset-ring focus-within:inset-ring-edge">
          <Icon path={icons.search} size={12} />
          <input
            ref={(el) => (input = el)}
            value={props.search}
            onInput={(event) => props.onSearch(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") props.onSearch("");
            }}
            placeholder="Filter tables"
            aria-label="Filter tables"
            class="h-full min-w-0 flex-1 bg-transparent text-label font-normal text-ink outline-hidden placeholder:text-ink-3"
          />
          <span class="flex size-4 shrink-0 items-center justify-center rounded-xs bg-card font-mono text-data">
            /
          </span>
        </label>
      </div>
      <nav aria-label="Tables" class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        <Show
          when={props.groups.length > 0}
          fallback={
            <p class="px-2 py-4 text-label font-normal text-ink-3">
              {props.loading ? "Loading tables…" : "No matching tables."}
            </p>
          }
        >
          <For each={props.groups}>
            {(group) => <TableGroup group={group} selected={props.selected} onSelect={props.onSelect} />}
          </For>
        </Show>
      </nav>
      <footer class="flex h-8 shrink-0 items-center gap-2 px-4 text-ink-3">
        <Icon path={icons.done} size={12} />
        <span class="min-w-0 flex-1 truncate font-mono text-data">{props.server}</span>
        <Show when={props.loading}>
          <span class="font-mono text-data">…</span>
        </Show>
      </footer>
    </aside>
  );
}

function TableGroup(props: {
  group: PluginTableGroup;
  selected?: { plugin: string; table: string };
  onSelect: (plugin: string, table: string) => void;
}): JSX.Element {
  return (
    <section aria-label={props.group.title} class="flex flex-col">
      <div class="flex h-6 shrink-0 items-center justify-between px-2">
        <span class="text-label text-ink-3">{props.group.title}</span>
        <span
          class={
            props.group.version
              ? "font-mono text-data text-ink-3 opacity-70"
              : "text-label font-normal text-ink-3 opacity-70"
          }
        >
          {props.group.version ?? (props.group.id === "host" ? "built in" : "")}
        </span>
      </div>
      <For each={props.group.tables}>
        {(table) => {
          const active = () =>
            props.selected?.plugin === props.group.id && props.selected?.table === table.table;
          return (
            <a
              href={`#${props.group.id}/${table.table}`}
              aria-current={active() ? "page" : undefined}
              data-selected={active() ? "" : undefined}
              class="flex h-compact shrink-0 items-center gap-2 rounded-sm px-2 text-ink-3 no-underline transition duration-200 hover:bg-tray data-selected:bg-tray data-selected:text-ink focus-ring"
              onClick={(event) => {
                event.preventDefault();
                props.onSelect(props.group.id, table.table);
              }}
            >
              <TableMark edge={Boolean(edgeEnds(table))} />
              <span
                class={
                  active()
                    ? "min-w-0 flex-1 truncate font-mono text-data font-medium text-ink"
                    : "min-w-0 flex-1 truncate font-mono text-data text-ink-2"
                }
              >
                {table.table}
              </span>
              <span
                class={
                  active()
                    ? "w-10 shrink-0 text-end font-mono text-data text-ink-2 tabular-nums"
                    : "w-10 shrink-0 text-end font-mono text-data tabular-nums"
                }
              >
                {compactCount(table.rowCount)}
              </span>
            </a>
          );
        }}
      </For>
    </section>
  );
}

/** "/" focuses the table filter while the page is open, as its key hint says. */
function useSlashFocus(focus: () => void): void {
  const onKey = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      target?.closest("input, textarea, [contenteditable]")
    )
      return;
    event.preventDefault();
    focus();
  };
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));
}
