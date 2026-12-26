import { For } from "solid-js";
import type { JSX } from "@solidjs/web";
import { TooltipTrigger } from "@ui-sdk/solid/tooltip";
import { Icon, Tooltip } from "@tokamaq/ui";
import type { PluginView } from "../plugins/views";
import { useShell } from "./context";
import { TipText } from "./control";
import { createRailOrder } from "./rail-order";
import { SettingsMenu } from "./settings-menu";
import { hrefOf } from "./views";

/** Where plugins register: one quiet mark per view, settings at the foot. */
export function Rail(): JSX.Element {
  const shell = useShell();
  const views = () => {
    const connection = shell.session.connection();
    return connection.state === "connected"
      ? connection.plugins.views().filter((view) => view.placement !== "settings")
      : [];
  };
  const order = createRailOrder(views);
  return (
    <div class="flex w-12 shrink-0 flex-col items-center gap-1 pt-1 pb-3">
      <nav
        aria-label="Views"
        onPointerDown={order.press}
        data-held={order.held() ? "" : undefined}
        class="flex touch-none select-none flex-col items-center gap-1 data-held:cursor-grabbing"
      >
        <For each={order.items()}>{(view) => <RailItem view={view} held={order.held() === view} />}</For>
      </nav>
      <div class="flex-1" />
      <SettingsMenu side="right" />
    </div>
  );
}

function RailItem(props: { view: PluginView; held: boolean }): JSX.Element {
  const shell = useShell();
  const current = () => {
    const open = shell.navigation.current();
    return open?.plugin === props.view.plugin && open.id === props.view.id;
  };
  return (
    <Tooltip.Root>
      <TooltipTrigger
        data-held={props.held || undefined}
        data-current={current() || undefined}
        aria-current={current() ? "page" : undefined}
        aria-label={props.view.title}
        class="flex size-8 items-center justify-center rounded-sm text-label text-ink-3 transition duration-200 data-held:bg-selected data-held:text-ink hover:bg-hover hover:text-ink data-current:bg-selected data-current:text-ink focus-ring"
        render={(trigger) => (
          <a
            {...trigger}
            draggable="false"
            href={hrefOf(props.view)}
            onClick={(event: MouseEvent) => {
              event.preventDefault();
              shell.navigation.openView(props.view);
            }}
          />
        )}
      >
        {props.view.icon ? (
          <Icon path={props.view.icon} />
        ) : (
          <span aria-hidden="true" class="flex size-4 items-center justify-center">
            {props.view.title.charAt(0).toUpperCase()}
          </span>
        )}
      </TooltipTrigger>
      <Tooltip.Content side="right" sideOffset={4}>
        <TipText label={props.view.title} />
      </Tooltip.Content>
    </Tooltip.Root>
  );
}
