import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { authCaller } from "@tokamaq/sdk";
import { Menu } from "@tokamaq/ui";
import { useShell } from "./context";
import { shellIcons } from "./icons";
import { shellPages } from "./pages";
import type { ThemeChoice } from "./theme";

export function SettingsMenu(props: { side: "right" | "bottom" }): JSX.Element {
  const shell = useShell();
  const pages = () => {
    const connection = shell.session.connection();
    return connection.state === "connected"
      ? connection.plugins.views().filter((view) => view.placement === "settings")
      : [];
  };
  const [manager, setManager] = createSignal(false);
  createEffect(shell.session.connection, (connection) => {
    setManager(false);
    if (connection.state === "connected" && shell.servers.current().kind !== "local") {
      return connection.client.subscribe(authCaller, {}, (event) => {
        setManager(
          "value" in event && (event.value.user.role === "owner" || event.value.user.role === "admin"),
        );
      });
    }
  });
  return (
    <Menu.Root
      onAction={(value) => {
        const page = pages().find((view) => value === "view:" + view.route);
        if (page) shell.navigation.openView(page);
        if (value === "kit") shell.navigation.go("/kit");
        if (value === "members") shell.navigation.openView(shellPages.members);
        if (value === "devices") shell.navigation.openView(shellPages.devices);
        if (value === "plugins") shell.navigation.openView(shellPages.plugins);
      }}
    >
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
            <Menu.Item value="members">Members</Menu.Item>
          </Show>
          <Menu.Item value="devices">Devices</Menu.Item>
        </Show>
        <Menu.Item value="plugins">Plugins</Menu.Item>
        <For each={pages()}>{(page) => <Menu.Item value={"view:" + page.route}>{page.title}</Menu.Item>}</For>
        <Menu.Item value="kit">UI kit</Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}
