import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { authCaller } from "@tokamaq/sdk";
import { Icon, Menu } from "@tokamaq/ui";
import { getDevtoolsStatus, setDevtoolsEnabled } from "../devtools/bridge";
import { useShell } from "./context";
import { shellIcons } from "./icons";
import { shellPages } from "./pages";
import type { ThemeChoice } from "./theme";

function MenuItemWithIcon(props: { value: string; icon: string; label: string }): JSX.Element {
  return (
    <Menu.Item value={props.value}>
      <Icon path={props.icon} class="shrink-0 text-ink-2" />
      {props.label}
    </Menu.Item>
  );
}

export function SettingsMenu(props: { side: "right" | "bottom" }): JSX.Element {
  const shell = useShell();
  const [bridgeEnabled, setBridgeEnabled] = createSignal<boolean>();
  void getDevtoolsStatus().then((status) => setBridgeEnabled(status?.enabled));
  const pages = () => {
    const connection = shell.session.connection();
    return connection.state === "connected"
      ? connection.plugins.views().filter((view) => view.placement === "settings")
      : [];
  };
  const [role, setRole] = createSignal<"owner" | "admin" | "member">();
  createEffect(shell.session.connection, (connection) => {
    setRole(undefined);
    if (connection.state === "connected" && shell.servers.current().kind !== "local") {
      return connection.client.subscribe(authCaller, {}, (event) => {
        setRole("value" in event ? event.value.user.role : undefined);
      });
    }
  });
  const manager = () => role() === "owner" || role() === "admin";
  const owner = () => shell.servers.current().kind === "local" || role() === "owner";

  function handleAction(value: string) {
    if (value === "devtools") {
      void setDevtoolsEnabled(!bridgeEnabled()).then((status) => {
        if (status) setBridgeEnabled(status.enabled);
      });
      return;
    }
    const page = pages().find((view) => value === "view:" + view.route);
    if (page) shell.navigation.openView(page);
    if (value === "kit") shell.navigation.go("/kit");
    if (value === "members") shell.navigation.openView(shellPages.members);
    if (value === "devices") shell.navigation.openView(shellPages.devices);
    if (value === "plugins") shell.navigation.openView(shellPages.plugins);
    if (value === "database") shell.navigation.openView(shellPages.database);
  }

  return (
    <Menu.Root onAction={handleAction}>
      <Menu.Trigger variant="ghost" icon={shellIcons.settings} label="Settings" />
      <Menu.Content side={props.side} align="end">
        <Menu.RadioGroup
          value={shell.theme.choice()}
          onValueChange={(value: string) => shell.theme.choose(value as ThemeChoice)}
        >
          <Menu.GroupLabel>Theme</Menu.GroupLabel>
          <Menu.RadioItem value="system">System</Menu.RadioItem>
          <Menu.RadioItem value="dark">Dark</Menu.RadioItem>
          <Menu.RadioItem value="light">Light</Menu.RadioItem>
        </Menu.RadioGroup>
        <Menu.Separator />
        <Show when={shell.servers.current().kind !== "local"}>
          <Show when={manager()}>
            <MenuItemWithIcon value="members" icon={shellIcons.members} label="Members" />
          </Show>
          <MenuItemWithIcon value="devices" icon={shellIcons.computer} label="Devices" />
        </Show>
        <MenuItemWithIcon value="plugins" icon={shellIcons.plug} label="Plugins" />
        <Show when={owner()}>
          <MenuItemWithIcon value="database" icon={shellIcons.database} label="Database" />
        </Show>
        <For each={pages()}>
          {(page) => (
            <MenuItemWithIcon
              value={"view:" + page.route}
              icon={page.icon || shellIcons.view}
              label={page.title}
            />
          )}
        </For>
        <MenuItemWithIcon value="kit" icon={shellIcons.palette} label="UI kit" />
        <Show when={bridgeEnabled() !== undefined}>
          <Menu.Item value="devtools">
            <Icon path={shellIcons.braces} class="shrink-0 text-ink-2" />
            DevTools bridge
            <span class="ms-auto ps-4 text-ink-2">{bridgeEnabled() ? "On" : "Off"}</span>
          </Menu.Item>
        </Show>
      </Menu.Content>
    </Menu.Root>
  );
}
