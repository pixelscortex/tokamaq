import { isTauri } from "@tauri-apps/api/core";
import { LocalFunctions } from "../../../packages/runtime/js/local";
import { launchLocalWorker } from "../host/local";
import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import { TokamaqClient, WebSocketTransport } from "@tokamaq/sdk";
import { socketProtocols } from "../host/auth";
import { endpoint, setRemoteRunner, waitRemoteRunner } from "../host/endpoint";
import { syncDisplayName } from "../host/identity";
import type { ServerEndpoint } from "../plugins/adapter";
import { createPluginShell, type PluginRouting, type PluginShell } from "../plugins/views";

// Matches DEVICE_SIGNED_OUT in packages/server/src/websocket.rs.
const DEVICE_SIGNED_OUT = 4001;

export type Connection =
  | { state: "connecting" }
  | { state: "connected"; client: TokamaqClient; plugins: PluginShell; endpoint: ServerEndpoint }
  /** `token`: the server wants a (new) access token before it lets this window in. */
  | { state: "failed"; reason: string; needs?: "token" };

export interface Session {
  connection: Accessor<Connection>;
  retry(): void;
}

export interface SessionOptions {
  routing: PluginRouting;
  getEndpoint?: () => ServerEndpoint | Promise<ServerEndpoint>;
  /**
   * Which server the endpoint belongs to. When it changes, the session drops the old
   * connection (its socket and plugin UI) and connects to the new one.
   */
  server?: Accessor<string>;
  /** The selected server was joined from this desktop. */
  remote?: () => boolean;
  displayName?: () => string | undefined;
  /** Says why a connection failed when the server can tell more than the socket can. */
  explain?: (endpoint: ServerEndpoint) => Promise<{ reason: string; needs?: "token" } | undefined>;
}

export function createSession(options: SessionOptions): Session {
  const [connection, setConnection] = createSignal<Connection>({ state: "connecting" }, { ownedWrite: true });
  let attempt = 0;
  let disposed = false;
  let close = () => {};
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let delay = 250;
  let reason = "";
  let detail = "";

  const disconnect = () => {
    attempt++;
    close();
    close = () => {};
  };
  const resetBackoff = () => {
    clearTimeout(retryTimer);
    clearTimeout(deadline);
    deadline = undefined;
    delay = 250;
    detail = "";
  };

  const desktop = isTauri();
  const clearRemote = () => {
    if (desktop) void setRemoteRunner(null).catch(() => {});
  };
  const fail = (reason: string, needs?: "token") => {
    disconnect();
    setConnection({ state: "failed", reason: detail ? `${reason} ${detail}` : reason, needs });
    resetBackoff();
    if (needs) clearRemote();
  };

  async function connect() {
    const current = attempt;
    setConnection({ state: "connecting" });
    let supplied: ServerEndpoint | undefined;
    let closed: CloseEvent | undefined;
    try {
      const workspaceKey = options.server?.();
      const displayName = options.displayName?.();
      const remote = options.remote?.();
      supplied = await (options.getEndpoint ?? endpoint)();
      if (current !== attempt) return;
      // An empty token is a server that needs one and has none saved; null needs none.
      if (supplied.token === "") {
        fail("This server needs an access token.", "token");
        return;
      }

      const url = new URL(supplied.ws);
      const socket = new window.WebSocket(url, socketProtocols(supplied.token));
      const timeout = setTimeout(() => socket.close(), 10_000);
      close = () => {
        clearTimeout(timeout);
        socket.close();
      };
      // Browsers dispatch close after an error, even if the handshake never opened.
      // Keep that event so the failure includes the close code and clean flag.
      let didOpen = false;
      const lost = new Promise<never>((_resolve, reject) => {
        socket.addEventListener(
          "close",
          (event) => {
            closed = event;
            reject(new Error(didOpen ? "The server closed the connection." : `No answer from ${url.host}.`));
          },
          { once: true },
        );
      });
      const opened = new Promise<void>((resolve) => {
        socket.addEventListener(
          "open",
          () => {
            didOpen = true;
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
      });
      await Promise.race([opened, lost]);
      if (current !== attempt) return;

      const transport = new WebSocketTransport(socket);
      // Legacy access tokens may open a window without identifying an issued device.
      const key = desktop && remote && /^[a-f0-9]{64}$/i.test(supplied.token ?? "") ? supplied.token : null;
      const local = desktop
        ? new LocalFunctions(
            transport,
            launchLocalWorker,
            url.origin + url.pathname,
            key ? prepareRemoteRunner(supplied.http, key) : undefined,
          )
        : undefined;
      const client = new TokamaqClient(transport, local);
      const closeTransport = () => {
        void local?.close();
        transport.close();
      };
      close = closeTransport;
      const plugins = createPluginShell(client, supplied, transport, options.routing, workspaceKey);
      close = () => {
        plugins.dispose();
        closeTransport();
      };
      await Promise.race([syncDisplayName(supplied, displayName), lost]);
      if (current !== attempt) return;
      await Promise.race([plugins.connect(), lost]);
      if (current !== attempt) return;

      resetBackoff();
      setConnection({ state: "connected", client, plugins, endpoint: supplied });
      await lost;
    } catch (cause) {
      await connectionLost(current, cause, supplied, closed);
    }
  }

  async function connectionLost(
    current: number,
    cause: unknown,
    supplied?: ServerEndpoint,
    closed?: CloseEvent,
  ) {
    if (current !== attempt) return;
    if (closed) detail = `(WebSocket code ${closed.code}, wasClean: ${closed.wasClean}.)`;
    if (closed?.code === DEVICE_SIGNED_OUT) {
      fail("This device was signed out.", "token");
      return;
    }
    disconnect();
    const pending = attempt;
    setConnection({ state: "connecting" });
    reason = message(cause);
    deadline ??= setTimeout(() => fail(reason), 60_000);

    const explained = supplied && (await options.explain?.(supplied).catch(() => undefined));
    if (pending !== attempt) return;
    if (explained?.needs === "token") {
      fail(explained.reason, "token");
      return;
    }
    reason = explained?.reason ?? reason;
    retryTimer = setTimeout(() => void connect(), delay);
    delay = Math.min(delay * 2, 3_000);
  }

  const retry = () => {
    if (disposed) return;
    disconnect();
    resetBackoff();
    void untrack(connect);
  };
  const reconcile = () => {
    // Native can outlive the webview. Clear first even if the next socket never opens.
    clearRemote();
    retry();
  };
  if (options.server) createEffect(options.server, reconcile);
  else reconcile();
  onCleanup(() => {
    disposed = true;
    disconnect();
    resetBackoff();
  });
  return { connection, retry };
}

function prepareRemoteRunner(origin: string, key: string) {
  const attachment = setRemoteRunner({ origin, key }).catch(() => undefined);
  return async () => {
    const revision = await attachment;
    if (revision === null) return false;
    if (revision !== undefined && (await waitRemoteRunner(revision).catch(() => undefined)) === "registered")
      return true;
    throw new Error("The Runner hasn’t connected to this server yet. Try again in a moment.");
  };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
