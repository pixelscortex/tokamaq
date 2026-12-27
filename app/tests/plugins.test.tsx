import { expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { createRoot, createSignal, flush, onCleanup } from "solid-js";
import { waitFor } from "@testing-library/dom";
import {
  type AnyRouter,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/solid-router";
import { view } from "@tokamaq/sdk/client";
import { useClient, useQuery } from "@tokamaq/sdk/solid";
import type { JsonValue, TokamaqClient } from "@tokamaq/sdk";
import {
  createPluginLoader,
  type PluginAssets,
  type PluginManifest,
  type PluginModuleHost,
} from "../../packages/runtime/js/plugins";
import { adaptCatalog, assetURL } from "../src/plugins/adapter";
import { getRecentUiEvents } from "../src/devtools/recorder";
import { createPluginShell } from "../src/plugins/views";
import { WebPluginHost } from "../src/plugins/web-host";
import { createMemoryRouter, matchRoute } from "../src/plugins/router";

export function catalog(revision = "one") {
  return {
    revision,
    plugins: [
      {
        plugin: {
          id: "fixture",
          version: revision,
          contributes: { view: [{ id: "View", route: "/", title: "Fixture" }] },
        },
        entries: {
          ui: {
            code: `/plugins/fixture/${revision}/assets/ui.js`,
            css: `/plugins/fixture/${revision}/assets/ui.css`,
          },
        },
        hashes: {},
      },
    ],
  };
}
test("adapter pins asset URLs, preserves metadata, refuses another origin", () => {
  const endpoint = { http: "http://127.0.0.1:4000", ws: "ws://127.0.0.1:4000/ws", token: "a&b" };
  expect(assetURL(endpoint, "/plugins/fixture/one/assets/ui.js")).toBe(
    "http://127.0.0.1:4000/plugins/fixture/one/assets/ui.js",
  );
  expect(() => assetURL(endpoint, "http://example.com/ui.js")).toThrow("server origin");
  expect(adaptCatalog(catalog()).plugins[0]?.plugin.contributes?.view?.[0]?.title).toBe("Fixture");
  const raw = catalog();
  const real = {
    ...raw,
    plugins: raw.plugins.map((plugin) => ({
      ...plugin,
      revision: "server-revision",
      uiUrl: "/plugins/fixture/server-revision/assets/module.js",
      stylesheetUrl: "/plugins/fixture/server-revision/assets/styles.css",
    })),
  };
  const entry = adaptCatalog(real).plugins[0]!.entries.ui!;
  expect(entry.code).toBe(real.plugins[0]!.uiUrl);
  expect(assetURL(endpoint, entry.css)).toBe(
    "http://127.0.0.1:4000/plugins/fixture/server-revision/assets/styles.css",
  );
});

test("ESM lifecycle rejects a load retired while import is pending", async () => {
  let finish!: (value: Record<string, unknown>) => void;
  let notify!: Parameters<PluginAssets["onPluginsChanged"]>[0];
  const host: PluginModuleHost = {
    affected: (names) => new Set(names),
    remove: vi.fn(),
    evaluate: vi.fn(),
    dependencies: () => [],
    has: () => true,
    require: () => ({}),
    setLoader: vi.fn(),
    notifyError: vi.fn(),
    onError: () => () => {},
    importModule: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  const assets: PluginAssets = {
    plugins: async () => catalog(),
    pluginAsset: vi.fn(),
    onPluginsChanged: (listener) => {
      notify = listener;
      return () => {};
    },
  };
  const loader = createRoot(() => createPluginLoader(host, assets));
  await loader.connect();
  const pending = loader.load("fixture");
  notify({ plugins: ["fixture"], catalog: catalog("two") });
  finish({ stale: true });
  await expect(pending).rejects.toThrow("Retired plugin generation");
  expect(assets.pluginAsset).not.toHaveBeenCalled();
  loader.dispose();
});

test("web host rewrites literal imports, owns CSS and disposers, and invalidates actual importers", async () => {
  const manifests = catalog().plugins;
  manifests.push({
    ...manifests[0]!,
    plugin: { ...manifests[0]!.plugin, id: "other" },
    entries: { ui: { code: "/plugins/other/one/assets/ui.js", css: "" } },
  });
  const blobs = new Map<string, Blob>();
  const request = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith(".css"))
      return (options?.method ?? "GET") === "GET"
        ? new Response("body { --fixture-sheet: loaded; }")
        : Response.error();
    return new Response(
      url.includes("/other/")
        ? "export const value = 1"
        : `import { value } from '@plugins/other/ui'; export const lazy = () => import('@plugins/other/ui'); export const url = import.meta.url;`,
    );
  });
  vi.stubGlobal("fetch", request);
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = `blob:test-${blobs.size}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const host = new WebPluginHost(
    { http: "http://localhost", ws: "ws://localhost", token: "asset-key" },
    () => manifests,
  );
  const originalStyles = document.adoptedStyleSheets;
  try {
    // jsdom cannot execute native blob modules; the browser harness executes the same graph.
    await expect(host.importModule("@plugins/fixture/ui", manifests[0]!)).rejects.toThrow();
    expect(blobs.size).toBe(2);
    expect(request.mock.calls).toHaveLength(3);
    for (const [url, options] of request.mock.calls) {
      expect(new URL(url).search).toBe("");
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer asset-key");
    }
    expect(host.dependencies("@plugins/fixture/ui")).toEqual(["@plugins/other/ui"]);
    expect(host.affected(["@plugins/other/ui"])).toEqual(
      new Set(["@plugins/other/ui", "@plugins/fixture/ui"]),
    );
    await waitFor(() =>
      expect(document.adoptedStyleSheets.at(-1)?.cssRules[0]?.cssText ?? "").toContain(
        "--fixture-sheet: loaded",
      ),
    );
    const dispose = vi.fn();
    host.own("fixture", dispose);
    host.remove(host.affected(["@plugins/other/ui"]));
    expect(dispose).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(document.adoptedStyleSheets).toEqual(originalStyles);
  } finally {
    host.remove(["@plugins/fixture/ui", "@plugins/other/ui"]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

test("a plugin that reloads imports the copy of an unchanged plugin already on screen", async () => {
  // Any reload moves the workspace revision, and with it every plugin's asset URLs.
  const at = (revision: string) =>
    ["ai", "chat"].map((id) => ({
      ...catalog().plugins[0]!,
      plugin: { ...catalog().plugins[0]!.plugin, id },
      entries: { ui: { code: `/plugins/${id}/${revision}/assets/ui.js`, css: "" } },
    }));
  let manifests = at("one");
  const code = {
    ai: "import { onSent } from '@plugins/chat/ui';",
    chat: "export { onSent } from './sent.js';",
    sent: "export const onSent = () => {};",
  };
  const request = vi.fn(async (url: string) => {
    const file = url.endsWith("/sent.js") ? "sent" : url.includes("/chat/") ? "chat" : "ai";
    return new Response(code[file]);
  });
  vi.stubGlobal("fetch", request);
  const blobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => `blob:copy-${blobs.push(blob as Blob)}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const host = new WebPluginHost(
    { http: "http://localhost/w/team", ws: "ws://localhost", token: null },
    () => manifests,
  );
  // jsdom cannot execute native blob modules; the rewritten import names the copy.
  const load = () => expect(host.importModule("@plugins/ai/ui", manifests[0]!)).rejects.toThrow();
  try {
    await load();
    const imported = await blobs.at(-1)!.text();
    host.remove(host.affected(["@plugins/ai/ui"]));
    manifests = at("two");
    request.mockClear();
    await load();
    expect(await blobs.at(-1)!.text()).toBe(imported);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost/w/team/plugins/ai/two/assets/ui.js",
    ]);
    // Chat's own reload still replaces its copy.
    host.remove(host.affected(["@plugins/chat/ui"]));
    manifests = at("three");
    await load();
    expect(await blobs.at(-1)!.text()).not.toBe(imported);
  } finally {
    host.remove(["@plugins/ai/ui", "@plugins/chat/ui"]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

test("runtime routes mount, retire query owners, swap revision, contain throws, and remove routes", async () => {
  let current = catalog();
  let notify!: (event: { plugins: string[]; catalog: JsonValue }) => void;
  const stopQuery = vi.fn();
  const client = {
    subscribe: vi.fn((_ref, _args, next) => {
      next({ value: "query" });
      return stopQuery;
    }),
  } as unknown as TokamaqClient;
  const root = createRootRoute({ component: Outlet });
  const home = createRoute({ getParentRoute: () => root, path: "/", component: () => <p>Host survived</p> });
  const router: AnyRouter = createRouter({
    routeTree: root.addChildren([home]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const source = {
    plugins: async () => current,
    onPluginsChanged(listener: typeof notify) {
      notify = listener;
      return () => {};
    },
  };
  const fixtureCleanup = vi.fn();
  vi.spyOn(WebPluginHost.prototype, "importModule").mockImplementation(
    async (_name, manifest: PluginManifest) => {
      if (manifest.plugin.id !== "fixture") return {};
      const revision = manifest.plugin.version;
      return {
        sharedSignal: createSignal,
        View: view({ route: "/" }, () => {
          if (revision === "throws") throw new Error("fixture exploded");
          const query = useQuery(useClient(), "fixture:read" as never, () => ({}));
          onCleanup(fixtureCleanup);
          return (
            <p>
              {revision}: {query.data() as string}
            </p>
          );
        }),
      };
    },
  );
  // The mock import still establishes a generation so host retirement can own it.
  vi.spyOn(WebPluginHost.prototype, "own").mockImplementation(() => () => {});
  const shell = createPluginShell(
    client,
    { http: "http://localhost", ws: "ws://localhost", token: null },
    source,
    { router, root, base: [home] },
  );
  const target = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <RouterProvider router={router} />, target);
  const publish = (revision: string) => {
    current = catalog(revision);
    notify({ plugins: ["fixture"], catalog: current });
    flush();
  };
  try {
    await shell.connect();
    flush();
    await waitFor(() => expect(router.routesByPath["/p/fixture"]).toBeTruthy());
    expect(shell.views()[0]).toMatchObject({
      id: "View",
      plugin: "fixture",
      route: "/p/fixture",
      title: "Fixture",
    });
    await router.navigate({ href: "/p/fixture" });
    await waitFor(() => expect(target.textContent).toContain("one: query"));
    // Installing a new view stamps every existing asset URL with the new
    // catalog revision. The displayed module and query owner must survive.
    const mounted = target.querySelector("p");
    const unchanged = { ...catalog("install").plugins[0]!, plugin: current.plugins[0]!.plugin };
    const added = {
      ...unchanged,
      plugin: { ...unchanged.plugin, id: "postcard" },
      entries: { ui: { code: "/plugins/postcard/install/assets/ui.js", css: "" } },
    };
    current = { revision: "install", plugins: [unchanged, added] };
    notify({ plugins: ["postcard"], catalog: { paged: true, revision: "install" } });
    await waitFor(() => expect(router.routesByPath["/p/postcard"]).toBeTruthy());
    expect(target.querySelector("p")).toBe(mounted);
    expect(mounted?.textContent).toContain("one: query");
    expect(stopQuery).not.toHaveBeenCalled();
    expect(fixtureCleanup).not.toHaveBeenCalled();
    publish("two");
    await waitFor(() => expect(target.textContent).toContain("two: query"));
    expect(target.querySelector('[aria-label="Plugin alerts"]')).toBeNull();
    expect(stopQuery).toHaveBeenCalledOnce();
    expect(fixtureCleanup).toHaveBeenCalledOnce();
    publish("throws");
    await waitFor(() =>
      expect(target.querySelector('[role="alert"]')?.textContent).toContain("fixture exploded"),
    );
    expect(target.querySelector("button")?.textContent).toBe("Reload");
    const failures = getRecentUiEvents().filter((event) => event.kind === "plugin.view");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ plugin: "fixture", name: "Error", message: "fixture exploded" });
    expect(failures[0].stack).toContain("plugins.test.tsx");
    await router.navigate({ to: "/" });
    await waitFor(() => expect(target.textContent).toContain("Host survived"));
    notify({ plugins: ["fixture"], catalog: { revision: "removed", plugins: [] } });
    flush();
    await waitFor(() => expect(router.routesByPath["/p/fixture"]).toBeUndefined());
    expect(shell.views()).toEqual([]);
  } finally {
    dispose();
    shell.dispose();
    vi.restoreAllMocks();
  }
});

test("legacy route names and parameter matching remain available", async () => {
  expect(matchRoute("/p/:id/*tail", "/p/a/b%20c/d")?.params).toEqual({ id: "a", tail: "b c/d" });
  expect(matchRoute("/p/:id", "/p/%ZZ")).toBeUndefined();
  const router = createMemoryRouter("/");
  router.navigate("/p/a");
  await waitFor(() => expect(router.location().pathname).toBe("/p/a"));
  router.navigate("/p/b", { replace: true });
  await waitFor(() => expect(router.match("/p/:id")?.params.id).toBe("b"));
  router.dispose();
  expect(() => router.navigate("/")).toThrow("disposed");
});

test("concurrent cross-plugin UI cycles reject instead of waiting on each other", async () => {
  const manifests = catalog().plugins;
  manifests.push({
    ...manifests[0]!,
    plugin: { ...manifests[0]!.plugin, id: "other" },
    entries: { ui: { code: "/plugins/other/one/assets/ui.js", css: "" } },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      text: async () => `import '@plugins/${url.includes("/other/") ? "fixture" : "other"}/ui';`,
    })),
  );
  const host = new WebPluginHost(
    { http: "http://localhost", ws: "ws://localhost", token: null },
    () => manifests,
  );
  try {
    await expect(
      Promise.all([
        host.importModule("@plugins/fixture/ui", manifests[0]!),
        host.importModule("@plugins/other/ui", manifests[1]!),
      ]),
    ).rejects.toThrow("UI module dependency cycle");
  } finally {
    host.remove(["@plugins/fixture/ui", "@plugins/other/ui"]);
    vi.unstubAllGlobals();
  }
});

test("a dynamic import of an absent plugin is left to fail when called, and a failed fetch is retried", async () => {
  const manifests = catalog().plugins;
  manifests.push({
    ...manifests[0]!,
    plugin: { ...manifests[0]!.plugin, id: "other" },
    entries: { ui: { code: "/plugins/other/one/assets/ui.js", css: "" } },
  });
  const blobs = new Map<string, Blob>();
  let otherFetches = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/other/") && ++otherFetches === 1) throw new Error("offline");
      return {
        ok: true,
        text: async () =>
          url.includes("/other/")
            ? "export const value = 1"
            : `import '@plugins/other/ui'; export const lazy = () => import('@plugins/absent/ui').catch(() => null);`,
      };
    }),
  );
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = `blob:retry-${blobs.size}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const host = new WebPluginHost(
    { http: "http://localhost", ws: "ws://localhost", token: null },
    () => manifests,
  );
  try {
    await expect(host.importModule("@plugins/fixture/ui", manifests[0]!)).rejects.toThrow("offline");
    // Reloading the importer fetches the dependency again instead of replaying the failure.
    host.remove(["@plugins/fixture/ui"]);
    await expect(host.importModule("@plugins/fixture/ui", manifests[0]!)).rejects.not.toThrow(
      /offline|missing UI dependency/,
    );
    expect(otherFetches).toBe(2);
    const fixture = await [...blobs.values()].at(-1)!.text();
    expect(fixture).toContain("import('@plugins/absent/ui')");
  } finally {
    host.remove(["@plugins/fixture/ui", "@plugins/other/ui"]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
