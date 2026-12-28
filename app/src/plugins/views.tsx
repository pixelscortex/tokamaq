import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  createComponent,
  Errored,
  For,
  Show,
  onCleanup,
  untrack,
  type Accessor,
  type Component,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import { createRoute, type AnyRoute, type AnyRouter } from "@tanstack/solid-router";
import type { TokamaqClient } from "@tokamaq/sdk";
import type { WindowStateTransport } from "@tokamaq/sdk/window-state-host";
import { ClientContext } from "@tokamaq/sdk/solid";
import { ExtensionProvider, ShortcutContext, viewRoute, __bindUploadOrigin } from "@tokamaq/sdk/client";
import {
  createPluginLoader,
  type PluginLoader,
  type ModuleExports,
} from "../../../packages/runtime/js/plugins";
import { Button, StatusIcon } from "@tokamaq/ui";
import { errorFields, recordUiEvent } from "../devtools/recorder";
import { serverAssets, type CatalogSource, type ServerEndpoint } from "./adapter";
import { WebPluginHost } from "./web-host";
import { RouterContext, routerFacade, type MemoryRouter } from "./router";

function pluginRoute(id: string, page: string) {
  return `/p/${id}${page === "/" ? "" : page}`;
}

export interface PluginView {
  id: string;
  plugin: string;
  route: string;
  title: string;
  /** A single-colour 24 × 24 SVG path from the view's options, if it named one. */
  icon?: string;
  generation: number;
  placement?: "settings";
}
export interface PluginRouting {
  router: AnyRouter;
  root: AnyRoute;
  base: readonly AnyRoute[];
}
export interface PluginShell {
  views: Accessor<readonly PluginView[]>;
  loader: ReturnType<typeof createPluginLoader>;
  host: WebPluginHost;
  navigation: MemoryRouter;
  client: TokamaqClient;
  connect(): Promise<void>;
  dispose(): void;
}

function installRoutes({ router, root, base }: PluginRouting, routes: AnyRoute[]) {
  root.addChildren([...base, ...routes]);
  // The pinned Router RC only rebuilds on root identity changes.
  const tree = router.buildRouteTree();
  // Solid still renders the committed matches until the next load completes.
  // Retire paths immediately, but keep their IDs available to that last render.
  const retiring: string[] = [];
  for (const { routeId } of untrack(() => router.state.matches)) {
    const previous = router.routesById[routeId];
    if (previous && !tree.routesById[routeId]) {
      tree.routesById[routeId] = previous;
      retiring.push(routeId);
    }
  }
  router.setRoutes(tree);
  void router.invalidate().then(() => {
    if (router.routesById !== tree.routesById) return;
    for (const id of retiring) {
      if (!router.state.matches.some((match) => match.routeId === id)) delete tree.routesById[id];
    }
  });
}

export function createPluginShell(
  client: TokamaqClient,
  endpoint: ServerEndpoint,
  source: (CatalogSource & WindowStateTransport) | undefined,
  routing: PluginRouting,
  workspaceKey?: string,
): PluginShell {
  let stop!: () => void;
  return createRoot((dispose) => {
    stop = dispose;
    onCleanup(__bindUploadOrigin(endpoint.http));
    const host: WebPluginHost = new WebPluginHost(
      endpoint,
      () => loader.metadata().plugins,
      source,
      workspaceKey,
    );
    const loader: PluginLoader = createPluginLoader(host, serverAssets(endpoint, source));
    const navigation = routerFacade(routing.router);
    const views = createMemo(() =>
      loader.contributions("view").map((c): PluginView => ({
        id: c.id,
        plugin: c.plugin,
        route: pluginRoute(c.plugin, String(c.options.route)),
        title: String(c.options.title ?? c.id),
        ...(typeof c.options.icon === "string" ? { icon: c.options.icon } : {}),
        generation: loader.version(c.plugin),
        ...(c.options.placement === "settings" ? { placement: "settings" } : {}),
      })),
    );
    const shell: PluginShell = {
      views,
      loader,
      host,
      client,
      navigation,
      connect: () => loader.connect(),
      dispose: () => stop(),
    };
    const routeCache = new Map<string, AnyRoute>();
    createEffect(views, (current) => {
      const paths = new Set<string>();
      const routes = current.flatMap((view) => {
        if (paths.has(view.route)) return [];
        paths.add(view.route);
        const identity = `${view.plugin}:${view.id}:${view.route}`;
        let route = routeCache.get(identity);
        if (!route) {
          route = createRoute({
            getParentRoute: () => routing.root,
            path: view.route
              .replace(/:([A-Za-z][A-Za-z0-9_]*)/g, "$$$1")
              .replace(/\*[A-Za-z][A-Za-z0-9_]*/g, "$"),
            component: () => <PluginViews shell={shell} view={view} />,
          });
          routeCache.set(identity, route);
        }
        return [route];
      });
      const identities = new Set(current.map((view) => `${view.plugin}:${view.id}:${view.route}`));
      for (const id of routeCache.keys()) if (!identities.has(id)) routeCache.delete(id);
      installRoutes(routing, routes);
    });
    onCleanup(() => {
      loader.dispose();
      host.disposeWindowState();
      installRoutes(routing, []);
    });
    return shell;
  });
}

export function PluginViews(props: { shell: PluginShell; view: PluginView }) {
  const key = () => `${props.view.plugin}:${props.view.id}:${props.shell.loader.version(props.view.plugin)}`;
  return (
    <Show keyed when={key()}>
      {(_key) => (
        <Errored
          fallback={(cause) => (
            <ViewFailure
              view={props.view}
              cause={cause()}
              reload={() => props.shell.loader.reload(props.view.plugin)}
            />
          )}
        >
          <LoadedView {...props} />
        </Errored>
      )}
    </Show>
  );
}
function ViewFailure(props: { view: PluginView; cause: unknown; reload(): void }) {
  // The boundary caught it, so window.onerror never sees it.
  untrack(() =>
    recordUiEvent({
      kind: "plugin.view",
      level: "error",
      region: props.view.id,
      plugin: props.view.plugin,
      ...errorFields(props.cause),
    }),
  );
  return (
    <div
      role="alert"
      aria-label="Plugin view error"
      class="m-auto flex max-w-read flex-col items-center gap-6 px-8 py-16 text-center"
    >
      <div class="flex flex-col items-center gap-2">
        <StatusIcon class="mb-2" status="failed" label={props.view.title} />
        <h2 class="text-read font-semibold text-ink">{props.view.title} stopped</h2>
        <p class="text-read text-pretty text-ink-2">
          Its plugin, <span class="font-mono">{props.view.plugin}</span>, failed. The rest of the window still
          works.
        </p>
      </div>
      <p class="max-w-full text-data break-words text-ink-3">{describe(props.cause)}</p>
      <Button variant="primary" onClick={() => props.reload()}>
        Reload
      </Button>
    </div>
  );
}
function describe(cause: unknown): string {
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}
function LoadedView(props: { shell: PluginShell; view: PluginView }) {
  const [module, setModule] = createSignal<ModuleExports>();
  const [failure, setFailure] = createSignal<{ cause: unknown }>();
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  onCleanup(props.shell.loader.onError(props.view.plugin, (cause) => setFailure({ cause })));
  void props.shell.loader.load(props.view.plugin).then(
    (exports) => {
      if (alive) setModule(exports);
    },
    (cause) => {
      if (alive) setFailure({ cause });
    },
  );
  const loaded = () => {
    if (failure()) throw failure()!.cause;
    return module();
  };
  return (
    <Show
      when={loaded()}
      fallback={
        <span class="m-auto text-ink-3">
          <StatusIcon status="running" label={`Loading ${props.view.title}`} />
        </span>
      }
    >
      {(exports) => {
        const component = exports()[props.view.id];
        const page = viewRoute(component);
        if (page === undefined || pluginRoute(props.view.plugin, page) !== props.view.route)
          throw new Error(`Missing view: ${props.view.id}`);
        return (
          <OwnedView
            shell={props.shell}
            plugin={props.view.plugin}
            component={component as Component<Record<string, unknown>>}
          />
        );
      }}
    </Show>
  );
}
function OwnedView(props: {
  shell: PluginShell;
  plugin: string;
  component: Component<Record<string, unknown>>;
}) {
  let dispose = () => {};
  onCleanup(() => dispose());
  return createRoot((stop): JSX.Element => {
    dispose = stop;
    const [alerts, setAlerts] = createSignal<readonly string[]>([]);
    onCleanup(props.shell.host.own(props.plugin, stop));
    const shortcuts = new Map<string, Set<() => void | boolean>>();
    const registerShortcut = (key: string, handler: () => void | boolean) => {
      const handlers = shortcuts.get(key) ?? new Set();
      handlers.add(handler);
      shortcuts.set(key, handlers);
      return () => {
        handlers.delete(handler);
        if (!handlers.size) shortcuts.delete(key);
      };
    };
    const dispatch = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      const key = [
        event.metaKey && "Meta",
        event.ctrlKey && "Control",
        event.altKey && "Alt",
        event.shiftKey && "Shift",
        event.key.toLowerCase(),
      ]
        .filter(Boolean)
        .join("+");
      const handlers = shortcuts.get(key);
      if (!handlers?.size) return;
      let handled = false;
      for (const handler of handlers) {
        try {
          handled = handler() !== false || handled;
        } catch (cause) {
          handled = true;
          props.shell.host.notifyError(`@plugins/${props.plugin}/ui`, cause);
        }
      }
      // Every handler declined: the key reaches the page, e.g. a digit typed into a field.
      if (handled) event.preventDefault();
    };
    document.addEventListener("keydown", dispatch);
    onCleanup(() => {
      document.removeEventListener("keydown", dispatch);
      shortcuts.clear();
    });
    return (
      <ClientContext value={props.shell.client}>
        <RouterContext value={props.shell.navigation}>
          <ShortcutContext value={{ registerShortcut }}>
            <ExtensionProvider host={props.shell.loader} onAlerts={setAlerts}>
              <Show when={alerts().length}>
                <ul role="alert" aria-label="Plugin alerts" class="px-4 py-2 text-data text-ink-2">
                  <For each={alerts()}>{(message) => <li>{message}</li>}</For>
                </ul>
              </Show>
              {createComponent(props.component, { router: props.shell.navigation })}
            </ExtensionProvider>
          </ShortcutContext>
        </RouterContext>
      </ClientContext>
    );
  });
}
