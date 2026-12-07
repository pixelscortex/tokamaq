import { expect, test, vi } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { waitFor } from "@testing-library/dom";

const shell = vi.hoisted(() => ({
  loaded: () => {},
  dispose: vi.fn(),
  hasUnsavedWindowState: vi.fn(() => false),
}));
vi.mock("../src/plugins/views", () => ({
  createPluginShell: () => ({
    connect: () => new Promise<void>((resolve) => (shell.loaded = resolve)),
    dispose: shell.dispose,
    host: { hasUnsavedWindowState: shell.hasUnsavedWindowState },
  }),
}));

import { createSession } from "../src/shell/session";

class FakeSocket extends EventTarget {
  static last: FakeSocket;
  readyState = 1;
  bufferedAmount = 0;
  constructor(public url: URL) {
    super();
    FakeSocket.last = this;
  }
  send() {}
  close(code = 1000, wasClean = false) {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, wasClean }));
  }
}

const endpointAt = (port: number, token: string | null = null) => ({
  http: `http://localhost:${port}`,
  ws: `ws://localhost:${port}/ws`,
  token,
});

function pendingValue<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

test("a close during catalog load reconnects and discovers the new endpoint", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1234)).mockReturnValueOnce(endpointAt(1233));
  await withSession({ getEndpoint }, async (session) => {
    const oldSocket = FakeSocket.last;
    oldSocket.dispatchEvent(new Event("open"));
    await tick();
    const oldCatalog = shell.loaded;
    oldSocket.close(1000);
    oldCatalog();
    await tick();
    expect(session.connection().state).toBe("connecting");
    await tick(250);
    expect(getEndpoint).toHaveBeenCalledTimes(2);
    expect(FakeSocket.last.url.port).toBe("1234");
    FakeSocket.last.dispatchEvent(new Event("open"));
    await tick();
    shell.loaded();
    await tick();
    expect(session.connection()).toMatchObject({ state: "connected", endpoint: endpointAt(1234) });
  });
});

test("a dropped save stays marked until the view reconnects", async () => {
  await withSession({ getEndpoint: () => endpointAt(1233) }, async (session) => {
    FakeSocket.last.dispatchEvent(new Event("open"));
    await tick();
    shell.loaded();
    await tick();
    expect(session.connection().state).toBe("connected");

    shell.hasUnsavedWindowState.mockReturnValueOnce(true);
    FakeSocket.last.close(1012);
    await tick();
    expect(session.connection()).toMatchObject({ state: "connecting", unsavedWindowState: true });

    await tick(250);
    FakeSocket.last.dispatchEvent(new Event("open"));
    await tick();
    expect(session.connection()).toMatchObject({ state: "connecting", unsavedWindowState: true });
    shell.loaded();
    await tick();
    expect(session.connection().state).toBe("connected");
    expect(session.connection()).not.toHaveProperty("unsavedWindowState");
  });
});

async function withSession(
  options: Omit<Parameters<typeof createSession>[0], "routing">,
  run: (session: ReturnType<typeof createSession>, dispose: () => void) => Promise<void>,
) {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  try {
    await createRoot(async (dispose) => {
      try {
        const session = createSession({ routing: {} as never, ...options });
        await tick();
        await run(session, dispose);
      } finally {
        dispose();
      }
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

test("a missing token stops before connecting", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233, ""));
  await withSession({ getEndpoint }, async (session) => {
    await tick(60_000);
    expect(session.connection()).toMatchObject({ state: "failed", needs: "token" });
    expect(getEndpoint).toHaveBeenCalledOnce();
  });
});

test("handshake rejection stops retrying when the server rejects the token", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233, "key"));
  const explain = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({
    reason: "The server no longer accepts this device’s key.",
    needs: "token",
  });
  await withSession({ getEndpoint, explain }, async (session) => {
    FakeSocket.last.close(1006);
    await tick();
    expect(session.connection().state).toBe("connecting");
    // The device is signed out on the server while the window waits to reconnect.
    await tick(250);
    FakeSocket.last.close(1006);
    await tick(60_000);
    expect(session.connection()).toMatchObject({ state: "failed", needs: "token" });
    expect(getEndpoint).toHaveBeenCalledTimes(2);
  });
});

test("an account 401 stops without waiting for a second probe", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233, "key"));
  const request = vi.fn(async () => new Response(null, { status: 401 }));
  const explain = vi.fn(() => new Promise<undefined>((resolve) => setTimeout(resolve, 5_000)));
  vi.stubGlobal("fetch", request);
  await withSession({ displayName: () => "Alice", getEndpoint, explain }, async (session) => {
    FakeSocket.last.dispatchEvent(new Event("open"));
    await tick(60_000);
    expect(session.connection()).toMatchObject({ state: "failed", needs: "token" });
    expect(explain).not.toHaveBeenCalled();
    expect(getEndpoint).toHaveBeenCalledOnce();
  });
});

test("a rejection from a probe already in flight wins over the recovery deadline", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233, "key"));
  const check = pendingValue<{ reason: string; needs: "token" }>();
  const explain = vi.fn(() => check.promise);
  await withSession({ getEndpoint, explain }, async (session) => {
    FakeSocket.last.close(1006);
    await tick(60_000);
    expect(explain).toHaveBeenCalledOnce();
    expect(session.connection().state).toBe("connecting");
    check.resolve({ reason: "Key rejected.", needs: "token" });
    await tick();
    expect(session.connection()).toMatchObject({ state: "failed", needs: "token" });
    expect(getEndpoint).toHaveBeenCalledOnce();
  });
});

test.each(["dispose", "switch"] as const)("%s ignores a late endpoint", async (action) => {
  const [server, setServer] = createSignal("first");
  const pending = pendingValue<ReturnType<typeof endpointAt>>();
  const getEndpoint = vi.fn(() => (server() === "first" ? pending.promise : endpointAt(1234)));
  await withSession({ getEndpoint, server }, async (session, dispose) => {
    const old = FakeSocket.last;
    if (action === "dispose") dispose();
    else {
      setServer("second");
      await tick();
    }
    const current = FakeSocket.last;
    pending.resolve(endpointAt(1233));
    await tick();
    expect(FakeSocket.last).toBe(current);
    if (action === "dispose") {
      expect(current).toBe(old);
      expect(getEndpoint).toHaveBeenCalledOnce();
    } else {
      expect(current.url.port).toBe("1234");
      current.dispatchEvent(new Event("open"));
      await tick();
      shell.loaded();
      await tick();
      expect(session.connection().state).toBe("connected");
    }
  });
});

test.each(["dispose", "switch"] as const)("%s ignores a late auth probe", async (action) => {
  const [server, setServer] = createSignal("first");
  const getEndpoint = vi.fn(() => endpointAt(server() === "first" ? 1233 : 1234));
  const pending = pendingValue<{ reason: string; needs: "token" }>();
  const explain = vi.fn(() => pending.promise);
  await withSession({ getEndpoint, server, explain }, async (session, dispose) => {
    FakeSocket.last.close(1006);
    await tick();
    expect(explain).toHaveBeenCalledOnce();
    if (action === "dispose") dispose();
    else {
      setServer("second");
      await tick();
      FakeSocket.last.dispatchEvent(new Event("open"));
      await tick();
      shell.loaded();
      await tick();
    }
    pending.resolve({ reason: "Key rejected.", needs: "token" });
    await tick(60_000);
    expect(session.connection().state).toBe(action === "dispose" ? "connecting" : "connected");
    expect(getEndpoint).toHaveBeenCalledTimes(action === "dispose" ? 1 : 2);
  });
});

test("a device sign-out close stops without another attempt", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233));
  await withSession({ getEndpoint }, async (session) => {
    FakeSocket.last.close(4001, true);
    await tick(60_000);
    expect(session.connection()).toEqual({
      state: "failed",
      reason: "This device was signed out. (WebSocket code 4001, wasClean: true.)",
      needs: "token",
    });
    expect(getEndpoint).toHaveBeenCalledOnce();
  });
});

test("disposing during backoff cancels the next connection", async () => {
  const getEndpoint = vi.fn(() => endpointAt(1233));
  await withSession({ getEndpoint }, async (_session, dispose) => {
    FakeSocket.last.close(1006);
    await tick();
    dispose();
    await tick(60_000);
    expect(getEndpoint).toHaveBeenCalledOnce();
  });
});

test("switching servers cancels the old backoff", async () => {
  const [server, setServer] = createSignal("first");
  const getEndpoint = vi.fn(() => endpointAt(server() === "first" ? 1233 : 1234));
  await withSession({ getEndpoint, server }, async (session) => {
    FakeSocket.last.close(1006);
    await tick();
    setServer("second");
    flush();
    await tick();
    expect(FakeSocket.last.url.port).toBe("1234");
    FakeSocket.last.dispatchEvent(new Event("open"));
    await tick();
    shell.loaded();
    await tick(60_000);
    expect(session.connection().state).toBe("connected");
    expect(getEndpoint).toHaveBeenCalledTimes(2);
  });
});

test("a persistent outage gives up after one minute and keeps the socket close detail", async () => {
  const getEndpoint = vi
    .fn(async (): Promise<ReturnType<typeof endpointAt>> => {
      throw new Error("Runner is not ready.");
    })
    .mockResolvedValueOnce(endpointAt(1233));
  await withSession({ getEndpoint }, async (session) => {
    FakeSocket.last.close(1006);
    await tick();
    await tick(249);
    expect(getEndpoint).toHaveBeenCalledOnce();
    await tick(1);
    expect(getEndpoint).toHaveBeenCalledTimes(2);
    await tick(499);
    expect(getEndpoint).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(getEndpoint).toHaveBeenCalledTimes(3);
    await tick(60_000 - 751);
    expect(session.connection().state).toBe("connecting");
    await tick(1);
    expect(session.connection()).toMatchObject({
      state: "failed",
      reason: "Runner is not ready. (WebSocket code 1006, wasClean: false.)",
    });
    const attempts = getEndpoint.mock.calls.length;
    await tick(60_000);
    expect(getEndpoint).toHaveBeenCalledTimes(attempts);
  });
});

test("connect sends the saved display name before loading plugins", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const request = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ id: "alice", name: "Alice", role: "member" }),
  );
  vi.stubGlobal("fetch", request);
  try {
    await createRoot(async (dispose) => {
      const session = createSession({
        routing: {} as never,
        displayName: () => "Alicia",
        getEndpoint: () => ({ http: "https://example.test", ws: "wss://example.test/ws", token: "invite" }),
      });
      await waitFor(() => expect(String(FakeSocket.last.url)).toContain("example.test"));
      FakeSocket.last.dispatchEvent(new Event("open"));
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(request.mock.calls[1]![1]).toMatchObject({
        method: "POST",
        body: JSON.stringify({ name: "Alicia" }),
      });
      shell.loaded();
      await waitFor(() => {
        flush();
        expect(session.connection().state).toBe("connected");
      });
      dispose();
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
