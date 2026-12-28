import { render } from "@solidjs/web";
import { screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import type { TokamaqClient } from "@tokamaq/sdk";
import type { Endpoint } from "../src/host/endpoint";
import { normalizeRepo } from "../src/host/plugin-releases";
import type { PluginShell } from "../src/plugins/views";
import { isNewer, offerState } from "../src/shell/plugin-install";
import { createPluginSettings } from "../src/shell/plugin-settings";
import { PluginsList } from "../src/shell/plugins";

// Answers shaped like packages/server/PLUGINS.md ("Installing or removing release builds").
const server: Endpoint = { http: "https://server.test", ws: "wss://server.test/ws", token: "owner-key" };
const repo = "someone/plugins";
const source = { repo, release: "v1.0.0" };

function catalog(plugins: { id: string; name?: string; version: string; source?: typeof source }[]) {
  return {
    revision: "r1",
    pluginsFolder: "/data/plugins",
    plugins: plugins.map(({ id, name, version, source }) => ({
      plugin: { id, name, version },
      folder: `/data/plugins/${id}`,
      ...(source && { source }),
    })),
    skipped: {},
  };
}

const offered = {
  formatVersion: 1,
  release: "v1.1.0",
  tokamaq: { commit: "abc" },
  plugins: [
    {
      id: "notes",
      name: "Notes",
      version: "1.1.0",
      description: "Write things down.",
      file: "notes.tar.gz",
      sha256: "1",
      size: 10,
      installed: { version: "1.0.0", source },
    },
    {
      id: "board",
      name: "Board",
      version: "0.2.0",
      depends: ["notes"],
      file: "board.tar.gz",
      sha256: "2",
      size: 10,
      installed: null,
    },
    {
      id: "clock",
      version: "1.0.0",
      file: "clock.tar.gz",
      sha256: "3",
      size: 10,
      installed: { version: "1.0.0", source: { repo, release: "v1.1.0" } },
    },
  ],
};

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function stubServer(routes: Record<string, Handler>) {
  const request = vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    const key = `${init.method ?? "GET"} ${url.origin}${url.pathname}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected request ${key}`);
    return handler(url, init);
  });
  vi.stubGlobal("fetch", request);
  return request;
}

const shell = { loader: { metadata: () => ({}) } } as unknown as PluginShell;

function show(options: { plugins?: PluginShell } = {}) {
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => <PluginsList endpoint={server} plugins={options.plugins ?? shell} serverName="Staging" />,
    root,
  );
  return dispose;
}

test("a plugin with settings has a button that opens them, and one without has none", async () => {
  stubServer({
    "GET https://server.test/account": () => json({ id: "m", name: "Member", role: "member" }),
    "GET https://server.test/plugins": () =>
      json(
        catalog([
          { id: "notes", name: "Notes", version: "1.0.0", source },
          { id: "board", name: "Board", version: "1.0.0", source },
          { id: "clock", name: "Clock", version: "1.0.0", source },
        ]),
      ),
  });
  const view = (plugin: string, route: string) => ({
    id: "Page",
    plugin,
    route,
    title: plugin,
    generation: 0,
    placement: "settings" as const,
  });
  const asked = vi.fn(async () => [{ id: "notes" }]);
  const opened: string[] = [];
  const [views] = createSignal([view("settings", "/p/settings"), view("board", "/p/board/settings")]);
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => {
    const settings = createPluginSettings({ action: asked } as unknown as TokamaqClient, views);
    return (
      <PluginsList
        endpoint={server}
        plugins={shell}
        settings={settings}
        onOpenSettings={(href) => opened.push(href)}
      />
    );
  }, root);
  try {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Notes settings" }));
    await user.click(screen.getByRole("button", { name: "Board settings" }));
    expect(opened).toEqual(["/p/settings?plugin=notes", "/p/board/settings"]);
    expect(screen.queryByRole("button", { name: "Clock settings" })).toBeNull();
    expect(asked).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
    root.remove();
  }
});

const bodyOf = (init: RequestInit) => JSON.parse(String(init.body));

afterEach(() => vi.unstubAllGlobals());

test("the owner installs from GitHub via the dialog and the list refreshes", async () => {
  let installed = [{ id: "notes", name: "Notes", version: "1.0.0", source }];
  const request = stubServer({
    "GET https://server.test/account": () => json({ id: "o", name: "Owner", role: "owner" }),
    "GET https://server.test/plugins": () => json(catalog(installed)),
    "GET https://server.test/plugins/available": () => json(offered),
    "POST https://server.test/plugins/install": () => {
      installed = [
        { id: "notes", name: "Notes", version: "1.1.0", source: { repo, release: "v1.1.0" } },
        { id: "board", name: "Board", version: "0.2.0", source: { repo, release: "v1.1.0" } },
      ];
      return json({
        release: "v1.1.0",
        results: [
          { id: "notes", version: "1.1.0", status: "installed" },
          { id: "board", version: "0.2.0", status: "installed" },
        ],
      });
    },
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install from GitHub" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(
      within(dialog).getByRole("textbox", { name: "GitHub repository" }),
      `https://github.com/${repo}`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Load" }));

    const offer = await within(dialog).findByRole("list", { name: "Plugins in this release" });
    expect(within(offer).getByText("Installed 1.0.0")).toBeTruthy();
    expect(within(offer).getByText("Not installed")).toBeTruthy();
    expect(within(offer).getByText("Installed")).toBeTruthy();
    expect(within(offer).getByText("Needs notes")).toBeTruthy();
    const [availableUrl, availableInit] = request.mock.calls.find(([url]) =>
      String(url).includes("/plugins/available"),
    )!;
    expect(new URL(availableUrl).searchParams.get("repo")).toBe(repo);
    expect(new Headers(availableInit!.headers).get("authorization")).toBe("Bearer owner-key");
    expect(within(dialog).getByRole("switch", { name: "Select Notes" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(within(dialog).getByRole("switch", { name: "Select Board" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(within(dialog).getByRole("switch", { name: "Select clock" }).getAttribute("aria-checked")).toBe(
      "false",
    );

    await user.click(within(dialog).getByRole("button", { name: "Install 2 plugins" }));
    const results = await within(dialog).findByRole("list", { name: "Install results" });
    expect(within(results).getAllByText("Installed")).toHaveLength(2);
    const [, installInit] = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(bodyOf(installInit!)).toEqual({ repo, tag: "v1.1.0", plugins: ["notes", "board"] });
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "Installed plugins" }).textContent).toContain("Board"),
    );
  } finally {
    dispose();
  }
});

test("a failed install in the GitHub dialog shows the server's reason on each plugin", async () => {
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () => json(catalog([])),
    "GET https://server.test/plugins/available": (url) =>
      url.searchParams.get("repo") === repo ? json(offered) : json({ error: "not found" }, 404),
    "POST https://server.test/plugins/install": () =>
      json(
        {
          release: "v1.1.0",
          results: [
            {
              id: "notes",
              version: "1.1.0",
              status: "failed",
              reason: "Archive hash does not match the index",
            },
            {
              id: "board",
              version: "0.2.0",
              status: "failed",
              reason: "Archive hash does not match the index",
            },
          ],
        },
        422,
      ),
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install from GitHub" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: "GitHub repository" }), repo);
    await user.click(within(dialog).getByRole("button", { name: "Load" }));
    await user.click(await within(dialog).findByRole("button", { name: "Install 2 plugins" }));
    const results = await within(dialog).findByRole("alert");
    expect(within(results).getAllByText("Failed")).toHaveLength(2);
    expect(within(results).getAllByText("Archive hash does not match the index")).toHaveLength(2);
  } finally {
    dispose();
  }
});

test("a repository the server can't read shows its error instead of a list", async () => {
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () => json(catalog([])),
    "GET https://server.test/plugins/available": () =>
      json({ error: "No release found for someone/none" }, 502),
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install from GitHub" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: "GitHub repository" }), "someone/none");
    await user.click(within(dialog).getByRole("button", { name: "Load" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("No release found for someone/none");
    expect(within(dialog).queryByRole("list", { name: "Plugins in this release" })).toBeNull();
  } finally {
    dispose();
  }
});

test("remove opens from an expanded row, says data stays, and shows the server's refusal", async () => {
  let refuse = true;
  let installed = [
    { id: "notes", name: "Notes", version: "1.0.0", source },
    { id: "board", name: "Board", version: "0.2.0", source },
  ];
  const request = stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () => json(catalog(installed)),
    "GET https://server.test/plugins/available": () => json({ error: "offline" }, 502),
    "POST https://server.test/plugins/remove": () => {
      if (refuse)
        return json(
          {
            results: [{ id: "notes", status: "failed", reason: "board needs notes; remove board too" }],
            note: "Plugin table rows are kept.",
          },
          422,
        );
      installed = installed.filter(({ id }) => id !== "notes");
      return json({ results: [{ id: "notes", status: "removed" }], note: "Plugin table rows are kept." });
    },
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    const rows = await screen.findByRole("list", { name: "Installed plugins" });
    const notesRow = within(rows).getByText("Notes").closest("li")!;
    await user.click(within(notesRow).getByRole("button", { name: "Show details" }));
    expect(within(notesRow).getByText(`${repo} · v1.0.0`)).toBeTruthy();

    await user.click(await within(notesRow).findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Its table data stays on this server");
    expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);

    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "board needs notes; remove board too",
    );
    const [, removeInit] = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(bodyOf(removeInit!)).toEqual({ plugins: ["notes"] });

    refuse = false;
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(rows).queryByText("Notes")).toBeNull());
  } finally {
    dispose();
  }
});

const problemCatalog = {
  ...catalog([{ id: "notes", name: "Notes", version: "1.0.0", source }]),
  problems: {
    notes: { phase: "load", at: 1_767_000_000_000, message: "Schema change refused\nLast revision kept" },
    draft: { phase: "build", at: 1_767_000_000_001, message: "Missing entry point", truncated: true },
  },
};

test("the owner sees problem output and its date without losing the Loaded status", async () => {
  let problems: Record<string, unknown> = problemCatalog.problems;
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () => json({ ...problemCatalog, problems }),
    "GET https://server.test/plugins/available": () => json({ error: "offline" }, 502),
  });
  const [metadata, setMetadata] = createSignal({ revision: "r1" }, { ownedWrite: true });
  const dispose = show({ plugins: { loader: { metadata } } as unknown as PluginShell });
  try {
    const row = within(await screen.findByRole("listitem", { name: "Notes" }));
    const failure = await row.findByText(/Last load failed/);
    expect(row.getByText("Loaded")).toBeTruthy();
    expect(failure.querySelector("time")?.dateTime).toBe(
      new Date(problemCatalog.problems.notes.at).toISOString(),
    );
    const output = row.getByRole("region", { name: /Last load failed/ });
    expect(output.textContent).toBe(problemCatalog.problems.notes.message);
    expect(output.tabIndex).toBe(0);
    const draft = within(screen.getByRole("listitem", { name: "draft" }));
    expect(draft.getByText(/Last build failed/)).toBeTruthy();
    const truncatedOutput = draft.getByRole("region", { name: /Last build failed/ });
    expect(truncatedOutput.textContent).toBe("Missing entry point");
    const truncationNote = "Output was cut. The full text is in the terminal where the command ran.";
    expect(draft.getByText(truncationNote)).toBe(truncatedOutput.nextElementSibling);
    expect(row.queryByText(truncationNote)).toBeNull();
    expect(draft.queryByText("Loaded")).toBeNull();

    problems = {};
    setMetadata({ revision: "r1" });
    await waitFor(() => expect(screen.queryByText(/Last load failed/)).toBeNull());
    expect(screen.queryByRole("listitem", { name: "draft" })).toBeNull();
  } finally {
    dispose();
  }
});

test("problem output is selectable plain text with terminal escapes removed and controls made visible", async () => {
  const message =
    "\u001b[31mCompiler error\u001b[0m\r\n" +
    "\u001b]8;;https://example.test\u001b\\file\u202e.ts\u001b]8;;\u0007\r" +
    "\u009b1m\t<a href='https://example.test'>details</a>\u0085";
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () =>
      json({
        ...problemCatalog,
        problems: { notes: { ...problemCatalog.problems.notes, message } },
      }),
    "GET https://server.test/plugins/available": () => json({ error: "offline" }, 502),
  });
  const dispose = show();
  try {
    const output = await screen.findByRole("region", { name: /Last load failed/ });
    expect(output.textContent).toBe(
      "Compiler error\nfile\\u202E.ts\n\t<a href='https://example.test'>details</a>\\u0085",
    );
    expect(output.childElementCount).toBe(0);
  } finally {
    dispose();
  }
});

test("a catalog update for another plugin keeps the focused problem block mounted", async () => {
  let version = "1.0.0";
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () =>
      json({
        ...problemCatalog,
        plugins: [...problemCatalog.plugins, ...catalog([{ id: "board", name: "Board", version }]).plugins],
      }),
    "GET https://server.test/plugins/available": () => json({ error: "offline" }, 502),
  });
  const [metadata, setMetadata] = createSignal({ revision: "r1" }, { ownedWrite: true });
  const dispose = show({ plugins: { loader: { metadata } } as unknown as PluginShell });
  try {
    const output = await screen.findByRole("region", { name: /Last load failed/ });
    output.focus();
    expect(document.activeElement).toBe(output);

    version = "2.0.0";
    setMetadata({ revision: "r2" });
    await waitFor(() => {
      expect(within(screen.getByRole("listitem", { name: "Board" })).getByText(/2\.0\.0/)).toBeTruthy();
    });
    expect(screen.getByRole("region", { name: /Last load failed/ })).toBe(output);
    expect(document.activeElement).toBe(output);
  } finally {
    dispose();
  }
});

test("a member sees the list read-only and cannot see build or load problems", async () => {
  stubServer({
    "GET https://server.test/account": () => json({ role: "member" }),
    "GET https://server.test/plugins": () => json(problemCatalog),
  });
  const dispose = show();
  try {
    await screen.findByRole("listitem", { name: "Notes" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.queryByText("Install from GitHub")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
    expect(screen.queryByText(/Last (build|load) failed/)).toBeNull();
    expect(screen.queryByText(/Schema change refused/)).toBeNull();
    expect(screen.queryByRole("listitem", { name: "draft" })).toBeNull();
  } finally {
    dispose();
  }
});

test("the owner sees available updates, Update all, and catalog plugins ready to install", async () => {
  let installed = [{ id: "notes", name: "Notes", version: "1.0.0", source }];
  const request = stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () => json(catalog(installed)),
    "GET https://server.test/plugins/available": () => json(offered),
    "POST https://server.test/plugins/install": (_url, init) => {
      const body = bodyOf(init);
      if (body.plugins.includes("notes")) {
        installed = [{ id: "notes", name: "Notes", version: "1.1.0", source: { repo, release: "v1.1.0" } }];
        return json({ release: "v1.1.0", results: [{ id: "notes", version: "1.1.0", status: "installed" }] });
      }
      installed = [
        ...installed,
        { id: "board", name: "Board", version: "0.2.0", source: { repo, release: "v1.1.0" } },
      ];
      return json({ release: "v1.1.0", results: [{ id: "board", version: "0.2.0", status: "installed" }] });
    },
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    expect(await screen.findByText("1 update ready")).toBeTruthy();
    const available = await screen.findByRole("list", { name: "Available plugins" });
    expect(within(available).getByText("Board")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Update all" }));
    await waitFor(() => {
      const post = request.mock.calls.find(([, init]) => init?.method === "POST");
      expect(post).toBeTruthy();
      expect(bodyOf(post![1]!)).toEqual({ repo, tag: "v1.1.0", plugins: ["notes"] });
    });
  } finally {
    dispose();
  }
});

test("an older release is not an update, and the GitHub dialog leaves it unselected", async () => {
  const release = {
    ...offered,
    plugins: [
      {
        ...offered.plugins[0],
        id: "chat",
        name: "Chat",
        version: "0.3.1",
        installed: { version: "0.3.2", source: null },
      },
      {
        ...offered.plugins[0],
        id: "mcp",
        name: "MCP",
        version: "0.1.2",
        installed: { version: "0.1.2+desktop", source: null },
      },
    ],
  };
  stubServer({
    "GET https://server.test/account": () => json({ role: "owner" }),
    "GET https://server.test/plugins": () =>
      json(
        catalog([
          { id: "chat", name: "Chat", version: "0.3.2" },
          { id: "mcp", name: "MCP", version: "0.1.2+desktop" },
        ]),
      ),
    "GET https://server.test/plugins/available": () => json(release),
  });
  const dispose = show();
  try {
    const user = userEvent.setup();
    expect(await screen.findByText("Up to date")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    expect(screen.getByRole("list", { name: "Installed plugins" }).textContent).not.toContain("→");

    await user.click(screen.getByRole("button", { name: "Install from GitHub" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: "GitHub repository" }), repo);
    await user.click(within(dialog).getByRole("button", { name: "Load" }));
    const chat = await within(dialog).findByRole("switch", { name: "Select Chat" });
    expect(chat.getAttribute("aria-checked")).toBe("false");
  } finally {
    dispose();
  }
});

test("versions compare as numbers, and build metadata does not count", () => {
  expect(isNewer("0.10.0", "0.9.0")).toBe(true);
  expect(isNewer("0.3.1", "0.3.2")).toBe(false);
  expect(isNewer("0.2.0", "0.1.2+desktop")).toBe(true);
  expect(isNewer("0.2.0", "0.2.0+desktop")).toBe(false);
  expect(isNewer("1.0.0", "1.0.0-dev.2")).toBe(true);
  expect(isNewer("1.0.0-dev.2", "1.0.0")).toBe(false);
  expect(isNewer("1.0.0-dev.10", "1.0.0-dev.9")).toBe(true);
});

test("repository input accepts owner/repo or a GitHub link, and states compare the recorded build", () => {
  expect(normalizeRepo(" someone/plugins ")).toBe("someone/plugins");
  expect(normalizeRepo("https://github.com/someone/plugins.git")).toBe("someone/plugins");
  expect(normalizeRepo("someone")).toBeUndefined();
  expect(normalizeRepo("someone/plugins/extra")).toBeUndefined();
  const [notes, board, clock] = offered.plugins.map((plugin) => ({
    name: plugin.name ?? plugin.id,
    description: "",
    depends: [],
    ...plugin,
  }));
  expect(offerState(notes!, "v1.1.0", repo)).toEqual({ label: "Installed 1.0.0", current: false });
  expect(offerState(board!, "v1.1.0", repo)).toEqual({ label: "Not installed", current: false });
  expect(offerState(clock!, "v1.1.0", repo)).toEqual({ label: "Installed", current: true });
  expect(offerState(clock!, "v1.2.0", repo)).toEqual({ label: "Installed from v1.1.0", current: false });
});
