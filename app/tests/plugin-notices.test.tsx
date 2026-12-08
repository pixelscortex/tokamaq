import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { render } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { Toast } from "@tokamaq/ui";
import { expect, test, vi } from "vitest";
import type { PluginCatalog, PluginManifest } from "../../packages/runtime/js/plugins";
import type { BatchOutcome } from "../src/host/plugin-releases";
import { ownPluginEdit } from "../src/shell/plugin-edits";
import { adaptCatalog } from "../src/plugins/adapter";
import { observePluginNotices, trackPluginProblems } from "../src/shell/plugin-notices";

const chat = plugin("chat", "Chat");
const notes = plugin("notes", "Notes");
const files = plugin("files", "Files");
function plugin(id: string, name: string): PluginManifest {
  return { plugin: { id, name, version: "1.0.0" }, entries: {}, hashes: { "index.js": "v1" } };
}
const upgraded = (old: PluginManifest) => ({ ...old, hashes: { "index.js": "v2" } });
const catalog = (revision: string, ...plugins: PluginManifest[]): PluginCatalog => ({ revision, plugins });

function mount(initial: PluginCatalog, options?: { local?: PluginCatalog; role?: string }) {
  const toast = Toast.createToaster();
  const [metadata, setMetadata] = createSignal(initial, { ownedWrite: true });
  const [connected, setConnected] = createSignal(true, { ownedWrite: true });
  const endpoint = { http: "http://localhost", ws: "ws://localhost/ws", token: null };
  const openPlugins = vi.fn();
  if (options?.role)
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ role: options.role })),
    );
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => {
    const syncProblems = options?.role ? trackPluginProblems(toast, openPlugins) : undefined;
    return (
      <>
        <Show keyed when={connected() ? endpoint : undefined}>
          {(current) => {
            observePluginNotices({
              catalog: metadata,
              endpoint: current,
              toast,
              openPlugins,
              remoteRunner: options?.local ? async () => options.local : undefined,
              syncProblems,
            });
            return undefined;
          }}
        </Show>
        <Toast.Region toaster={toast} />
      </>
    );
  }, root);
  return {
    endpoint,
    setMetadata,
    setConnected,
    openPlugins,
    dispose: () => {
      dispose();
      if (options?.role) vi.unstubAllGlobals();
    },
  };
}

test("the first catalog is quiet; a batch of same-version rebuilds becomes one notice", async () => {
  const view = mount(catalog(""));
  try {
    view.setMetadata(catalog("first", chat, notes, files));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
    view.setMetadata(catalog("next", upgraded(chat), upgraded(notes), upgraded(files)));
    expect(await screen.findByText("3 plugins were updated")).toBeTruthy();
    expect(screen.getAllByText("Chat, Notes, Files").length).toBeGreaterThan(0);
    expect(screen.queryByText("Chat was updated")).toBeNull();
  } finally {
    view.dispose();
  }
});

test.each(["before", "after"])(
  "an own edit reported %s the HTTP result is quiet but unrelated changes still show",
  async (order) => {
    const view = mount(catalog("first", chat, notes));
    try {
      const source = { repo: "example/tools", release: "v2" };
      const installed = { ...upgraded(chat), source };
      let finish!: (result: BatchOutcome) => void;
      const pending = ownPluginEdit(
        view.endpoint,
        { source, ids: ["chat"] },
        () =>
          new Promise<BatchOutcome>((resolve) => {
            finish = resolve;
          }),
      );
      const publish = () => view.setMetadata(catalog("next", installed, upgraded(notes)));
      if (order === "before") publish();
      finish({ ok: true, results: [{ id: "chat", status: "installed", version: "1.0.0" }] });
      await pending;
      if (order === "after") publish();
      expect(await screen.findByText("Notes was updated")).toBeTruthy();
      expect(screen.queryByText("Chat was updated")).toBeNull();
      expect(screen.queryByText("2 plugins were updated")).toBeNull();
    } finally {
      view.dispose();
    }
  },
);

test("a Runner that rejects the new build gets an update notice with a Plugins action", async () => {
  const view = mount(catalog("first", chat), {
    local: { ...catalog("local"), skipped: { chat: "Unsupported plugin artifact version" } },
  });
  try {
    view.setMetadata(
      catalog("next", {
        ...upgraded(chat),
        entries: { local: { entry: "index.js", code: "index.js" } },
      }),
    );
    expect(await screen.findByText("Chat can’t run on this machine")).toBeTruthy();
    expect(screen.getAllByText("Update Tokamaq to use it.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Chat was updated")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Plugins" }));
    await waitFor(() => expect(view.openPlugins).toHaveBeenCalledOnce());
  } finally {
    view.dispose();
  }
});

test("a machine without the server's builds is told so on connect", async () => {
  const withLocal = { ...chat, entries: { local: { entry: "index.js", code: "index.js" } } };
  const view = mount(catalog("first", withLocal), { local: catalog("local") });
  try {
    expect(await screen.findByText("Chat can’t run on this machine")).toBeTruthy();
    expect(screen.getAllByText("Install this server’s build in Plugins settings.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Chat was added")).toBeNull();
  } finally {
    view.dispose();
  }
});

const buildProblem = {
  phase: "build",
  at: 1_767_000_000_000,
  message: "Compiler error\nFull output",
} as const;
const loadProblem = { phase: "load", at: buildProblem.at + 1, message: "Schema change refused" } as const;

test("a problem-only update opens one sticky notice, replaces it in place, and clears it on a good load", async () => {
  const view = mount(catalog("same", chat), { role: "owner" });
  try {
    const wire = Response.json({ ...catalog("same", chat), problems: { chat: buildProblem } });
    view.setMetadata(adaptCatalog(await wire.json()));
    const region = within(await screen.findByRole("region", { name: "Notifications" }));
    expect(await region.findByText("Chat did not build")).toBeTruthy();
    expect(region.getByText("Compiler error")).toBeTruthy();
    expect(region.queryByText(/Full output/)).toBeNull();
    fireEvent.click(region.getByRole("button", { name: "Open Plugins" }));
    expect(view.openPlugins).toHaveBeenCalledOnce();
    expect(region.getByText("Chat did not build")).toBeTruthy();

    view.setMetadata({ ...catalog("same", chat), problems: { chat: loadProblem } });
    expect(await region.findByText("Chat did not load")).toBeTruthy();
    expect(region.queryByText("Chat did not build")).toBeNull();
    expect(region.getAllByRole("button", { name: "Open Plugins" })).toHaveLength(1);

    view.setMetadata({ ...catalog("same", chat), problems: {} });
    await waitFor(() => expect(region.queryByText("Chat did not load")).toBeNull());
  } finally {
    view.dispose();
  }
});

test("an existing problem is shown on connect and persists until the catalog catches up after a drop", async () => {
  const view = mount({ ...catalog("first"), problems: { chat: buildProblem } }, { role: "owner" });
  try {
    const region = within(await screen.findByRole("region", { name: "Notifications" }));
    expect(region.getByText("chat did not build")).toBeTruthy();
    view.setConnected(false);
    await waitFor(() => expect(region.getByText("chat did not build")).toBeTruthy());
    view.setMetadata({ ...catalog("next"), problems: { chat: { ...buildProblem } } });
    view.setConnected(true);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(region.getAllByText("chat did not build")).toHaveLength(1);
    expect(region.getAllByRole("button", { name: "Open Plugins" })).toHaveLength(1);

    view.setMetadata(catalog("next", chat));
    await waitFor(() => expect(region.queryByText("chat did not build")).toBeNull());
    expect(region.queryByRole("button", { name: "Open Plugins" })).toBeNull();
  } finally {
    view.dispose();
  }
});

test("a member of the connected server does not see a problem notice", async () => {
  const view = mount({ ...catalog("first", chat), problems: { chat: buildProblem } }, { role: "member" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    view.setMetadata({ ...catalog("next", chat), problems: { chat: loadProblem } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).toHaveBeenCalledOnce();
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
  } finally {
    view.dispose();
  }
});

test.each(["network failure", "missing role"])("an owner notice retries after a %s", async (failure) => {
  const view = mount(catalog("first", chat), { role: "owner" });
  try {
    const account = vi.mocked(fetch);
    if (failure === "network failure") account.mockRejectedValueOnce(new Error("offline"));
    else account.mockResolvedValueOnce(Response.json({}));
    const withProblem = { ...catalog("same", chat), problems: { chat: buildProblem } };
    view.setMetadata(withProblem);
    await waitFor(() => expect(account).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Chat did not build")).toBeNull();

    view.setMetadata({ ...withProblem });
    expect(await screen.findByText("Chat did not build")).toBeTruthy();
    expect(account).toHaveBeenCalledTimes(2);
  } finally {
    view.dispose();
  }
});

test("a notice formats the preview before choosing the first line and cutting it", async () => {
  const line = "x".repeat(118);
  const message = `\u001b[31m${line}\u001b[0m\rFull output`;
  const view = mount(
    { ...catalog("first", chat), problems: { chat: { ...buildProblem, message } } },
    { role: "owner" },
  );
  try {
    const region = within(await screen.findByRole("region", { name: "Notifications" }));
    expect(region.getByText(line)).toBeTruthy();

    view.setMetadata({
      ...catalog("next", chat),
      problems: { chat: { ...buildProblem, message: `${line}a\u202e\rFull output` } },
    });
    expect(await region.findByText(`${line}a…`)).toBeTruthy();
  } finally {
    view.dispose();
  }
});
