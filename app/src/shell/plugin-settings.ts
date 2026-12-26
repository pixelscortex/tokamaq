import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";
import { createApi, isFailure, type FunctionReference, type TokamaqClient } from "@tokamaq/sdk";
import type { PluginView } from "../plugins/views";
import { hrefOf } from "./views";

/** The plugin that draws the settings other plugins declare, when it is installed. */
const OWNER = "settings";

const settings = createApi<{
  sections: { list: FunctionReference<"action", Record<string, never>, readonly { readonly id: string }[]> };
}>(OWNER, ["sections:list"], { "sections:list": "action" }, {}, { "sections:list": "runner" });

/**
 * The page with one plugin's settings: a settings view of its own, else its group on the
 * settings plugin's page. Nothing for a plugin without settings.
 */
export function createPluginSettings(
  client: TokamaqClient,
  views: Accessor<readonly PluginView[]>,
): (plugin: string) => string | undefined {
  const [declared, setDeclared] = createSignal<ReadonlySet<string>>(new Set(), { ownedWrite: true });
  let active = true;
  let reads = 0;
  onCleanup(() => {
    active = false;
  });
  const page = () => views().find((view) => view.plugin === OWNER && view.placement === "settings");
  // The views change whenever a plugin loads or goes, and so may the declared settings.
  createEffect(
    () => (page() ? views() : undefined),
    (loaded) => {
      const read = ++reads;
      if (!loaded) return void setDeclared(new Set<string>());
      void client.action(settings.sections.list, {}).then(
        (found) => {
          if (active && read === reads && !isFailure(found)) setDeclared(new Set(found.map(({ id }) => id)));
        },
        // Without a Runner nothing can be read, so no button offers it.
        () => undefined,
      );
    },
  );
  return (plugin) => {
    const own = views().find((view) => view.plugin === plugin && view.placement === "settings");
    if (own) return hrefOf(own);
    const shared = page();
    return shared && declared().has(plugin)
      ? `${hrefOf(shared)}?plugin=${encodeURIComponent(plugin)}`
      : undefined;
  };
}
