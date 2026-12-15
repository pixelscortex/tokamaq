import { afterEach, expect, test, vi } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { waitFor } from "@testing-library/dom";

// Each plugin shell stands for one server's plugin UI: its routes, views and loader.
const native = vi.hoisted(() => ({ desktop: false, setRemote: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => native.desktop, invoke: native.invoke }));
vi.mock("../src/host/endpoint", async (original) => ({
  ...(await original<typeof import("../src/host/endpoint")>()),
  setRemoteRunner: native.setRemote,
}));

const shells = vi.hoisted(() => [] as { server: string; disposed: boolean }[]);
vi.mock("../src/plugins/views", () => ({
  createPluginShell: (_client: unknown, endpoint: { http: string }) => {
    const shell = { server: endpoint.http, disposed: false };
    shells.push(shell);
    return {
      connect: async () => {},
      dispose: () => (shell.disposed = true),
      views: () => [],
      host: { hasUnsavedWindowState: () => false },
    };
  },
}));

import { createServers } from "../src/host/servers";
import { ACCOUNT_STORAGE_KEY, clearPlatformAccount, savePlatformAccount } from "../src/host/cloud";
import { createSession } from "../src/shell/session";

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  constructor(
    public url: URL,
    public protocols?: string[],
  ) {
    super();
    FakeSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send() {}
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve));
const endpointFor = (server: string) => ({
  http: `http://${server}.test`,
  ws: `ws://${server}.test/ws`,
  token: `${server}-token`,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeSocket.all = [];
  shells.length = 0;
  native.desktop = false;
  native.setRemote.mockReset();
  native.invoke.mockReset();
});

test("switching servers back and forth keeps one socket and retires the old plugin UI", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  await createRoot(async (dispose) => {
    const [server, setServer] = createSignal("a");
    let current = "a";
    const session = createSession({
      routing: {} as never,
      server,
      getEndpoint: () => endpointFor(current),
    });
    const select = (next: string) => {
      current = next;
      setServer(next);
      flush();
    };
    flush();
    const latest = () => FakeSocket.all.at(-1)!;
    const connectedTo = async (name: string) => {
      await waitFor(() => expect(latest().url.host).toBe(`${name}.test`));
      latest().open();
      await waitFor(() => expect(session.connection().state).toBe("connected"));
      flush();
      const connection = session.connection();
      expect(connection.state === "connected" && connection.endpoint.http).toBe(`http://${name}.test`);
    };

    await connectedTo("a");
    expect(latest().url.search).toBe("");
    expect(latest().protocols).toEqual(["tokamaq", "tokamaq.bearer.a-token"]);
    select("b");
    await connectedTo("b");
    // Back to a while b's replacement is still opening: the half-open socket closes too.
    select("a");
    await waitFor(() => expect(latest().url.host).toBe("a.test"));
    select("b");
    await connectedTo("b");

    const open = FakeSocket.all.filter((socket) => socket.readyState !== 3);
    expect(open.map((socket) => socket.url.host)).toEqual(["b.test"]);
    expect(shells.filter((shell) => !shell.disposed).map((shell) => shell.server)).toEqual(["http://b.test"]);
    expect(shells).toHaveLength(3);

    // A socket from a server left behind cannot report into the current session.
    FakeSocket.all[0]!.dispatchEvent(new Event("close"));
    await tick();
    flush();
    expect(session.connection().state).toBe("connected");

    dispose();
    flush();
    expect(FakeSocket.all.every((socket) => socket.readyState === 3)).toBe(true);
    expect(shells.every((shell) => shell.disposed)).toBe(true);
  });
});

test("a server with no saved token fails at once and asks for one, without a socket", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  await createRoot(async (dispose) => {
    const session = createSession({
      routing: {} as never,
      server: () => "origin",
      getEndpoint: () => ({ ...endpointFor("origin"), token: "" }),
    });
    flush();
    await waitFor(() => expect(session.connection().state).toBe("failed"));
    expect(session.connection()).toMatchObject({ needs: "token" });
    expect(FakeSocket.all).toHaveLength(0);
    dispose();
  });
});

test("the desktop clears an inherited target at startup and clears again on switching during backoff", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  native.desktop = true;
  native.setRemote.mockResolvedValue(1);
  await createRoot(async (dispose) => {
    const [server, setServer] = createSignal("a");
    const session = createSession({
      routing: {} as never,
      server,
      remote: () => server() === "a",
      getEndpoint: () => endpointFor(server()),
    });
    const latest = () => FakeSocket.all.at(-1)!;
    flush();
    await waitFor(() => expect(latest().url.host).toBe("a.test"));
    expect(native.setRemote.mock.calls).toEqual([[null]]);
    latest().close(1006);
    await tick();
    flush();
    expect(session.connection().state).toBe("connecting");
    setServer("local");
    flush();
    await waitFor(() => expect(latest().url.host).toBe("local.test"));
    expect(native.setRemote.mock.calls).toEqual([[null], [null]]);
    dispose();
  });
});

test("a transient window close keeps the desktop attached, while sign-out clears the target", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  native.desktop = true;
  native.setRemote.mockResolvedValue(1);
  await createRoot(async (dispose) => {
    const key = "a".repeat(64);
    const session = createSession({
      routing: {} as never,
      remote: () => true,
      getEndpoint: () => ({ ...endpointFor("a"), token: key }),
    });
    const latest = () => FakeSocket.all.at(-1)!;
    const ready = async (count: number) => {
      await advance();
      expect(FakeSocket.all).toHaveLength(count);
      latest().open();
      await advance();
      expect(session.connection().state).toBe("connected");
    };
    await ready(1);
    latest().close(1006);
    expect(native.setRemote.mock.calls).toEqual([[null], [{ origin: "http://a.test", key }]]);
    await advance(250);
    await ready(2);
    latest().close(4001);
    await advance();
    expect(native.setRemote).toHaveBeenCalledTimes(4);
    expect(native.setRemote).toHaveBeenLastCalledWith(null);
    dispose();
  });
});

test("This Mac discovers a new Runner port and token after the stale handshake fails", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  native.desktop = true;
  native.setRemote.mockResolvedValue(null);
  const before = endpointFor("old");
  const after = { ...endpointFor("new"), http: "http://new.test:4141", ws: "ws://new.test:4141/ws" };
  native.invoke.mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(after);
  const explain = vi.fn().mockResolvedValue({ reason: "Stale key rejected.", needs: "token" });

  await createRoot(async (dispose) => {
    try {
      const session = createSession({ routing: {} as never, server: () => "local", explain });
      await advance();
      FakeSocket.all[0]!.open();
      await advance();
      expect(session.connection()).toMatchObject({ state: "connected", endpoint: before });

      FakeSocket.all[0]!.close(1012);
      await advance(250);
      expect(FakeSocket.all[1]!.protocols).toContain("tokamaq.bearer.old-token");
      FakeSocket.all[1]!.close(1006);
      await advance(500);
      const replacement = FakeSocket.all[2]!;
      expect(replacement.url.port).toBe("4141");
      expect(replacement.protocols).toContain("tokamaq.bearer.new-token");
      replacement.open();
      await advance();

      expect(session.connection()).toMatchObject({ state: "connected", endpoint: after });
      expect(explain).not.toHaveBeenCalled();
      expect(native.invoke.mock.calls).toEqual(Array.from({ length: 3 }, () => ["tokamaq_endpoint"]));
    } finally {
      dispose();
    }
  });
});

async function advance(ms = 0) {
  flush();
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

test("signing out in another window retires the workspace UI, socket and native Runner together", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  native.desktop = true;
  native.setRemote.mockResolvedValue(1);
  localStorage.clear();
  await createRoot(async (dispose) => {
    const url = "https://cloud.example";
    savePlatformAccount({ platformUrl: url, user: { id: "a", email: "a@test", name: "A" }, token: "login" });
    const servers = createServers({ local: () => endpointFor("local") });
    const remote = servers.save({
      name: "A",
      address: "https://a.test",
      token: "abc.def.ghi",
      displayName: "A",
      platform: { userId: "a", url, workspaceId: "one" },
    });
    servers.select(remote.id);
    flush();
    const session = createSession({
      routing: {} as never,
      server: () => servers.current().id,
      remote: () => servers.current().kind === "remote",
      getEndpoint: () => servers.endpointOf(servers.current()),
    });
    await advance();
    const first = FakeSocket.all[0]!;
    first.open();
    await advance();
    expect(session.connection().state).toBe("connected");
    expect(native.setRemote).toHaveBeenLastCalledWith({ origin: "https://a.test", key: "abc.def.ghi" });
    clearPlatformAccount();
    window.dispatchEvent(new StorageEvent("storage", { key: ACCOUNT_STORAGE_KEY }));
    await advance();
    expect(first.readyState).toBe(3);
    expect(shells[0]!.disposed).toBe(true);
    expect(native.setRemote).toHaveBeenLastCalledWith(null);
    expect(FakeSocket.all.at(-1)?.url.host).toBe("local.test");
    dispose();
    localStorage.clear();
  });
});
