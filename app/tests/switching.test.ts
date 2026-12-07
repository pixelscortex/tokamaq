import { afterEach, expect, test, vi } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { waitFor } from "@testing-library/dom";

// Each plugin shell stands for one server's plugin UI: its routes, views and loader.
const native = vi.hoisted(() => ({ desktop: false, setRemote: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => native.desktop }));
vi.mock("../src/host/endpoint", async (original) => ({
  ...(await original<typeof import("../src/host/endpoint")>()),
  setRemoteRunner: native.setRemote,
}));

const shells = vi.hoisted(() => [] as { server: string; disposed: boolean }[]);
vi.mock("../src/plugins/views", () => ({
  createPluginShell: (_client: unknown, endpoint: { http: string }) => {
    const shell = { server: endpoint.http, disposed: false };
    shells.push(shell);
    return { connect: async () => {}, dispose: () => (shell.disposed = true), views: () => [] };
  },
}));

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
  vi.unstubAllGlobals();
  FakeSocket.all = [];
  shells.length = 0;
  native.desktop = false;
  native.setRemote.mockReset();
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
      await waitFor(() => expect(FakeSocket.all).toHaveLength(count));
      latest().open();
      await waitFor(() => {
        flush();
        expect(session.connection().state).toBe("connected");
      });
    };
    await ready(1);
    latest().close(1006);
    expect(native.setRemote.mock.calls).toEqual([[null], [{ origin: "http://a.test", key }]]);
    await ready(2);
    latest().close(4001);
    await waitFor(() => expect(native.setRemote).toHaveBeenCalledTimes(4));
    expect(native.setRemote).toHaveBeenLastCalledWith(null);
    dispose();
  });
});
