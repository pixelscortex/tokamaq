import { RemoteFunctionError, WebSocketTransport, type InProcessTransport } from "@tokamaq/sdk";
import { socketProtocols } from "./auth";

/** A running local action is independent of the window's workspace socket.
 * Keep the UI and its verified local IPC attached through a brief interruption.
 * Every other disconnect uses the shell's ordinary teardown and retry path. */
export function runnerReconnect(
  initial: WebSocket,
  key: string,
  active: () => boolean,
  verify: (probe: InProcessTransport) => Promise<boolean>,
  lost: (event: CloseEvent) => void,
) {
  let socket = initial;
  let disposed = false;
  let reconnecting = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let delay = 250;

  function stop() {
    disposed = true;
    clearTimeout(deadline);
    clearTimeout(retry);
    socket.close();
  }

  function end(event: CloseEvent) {
    if (disposed) return;
    stop();
    lost(event);
  }

  function watch(current: WebSocket) {
    // Listen before the SDK, which normally treats socket loss as terminal.
    const pause = () => {
      if (disposed || current !== socket || (!reconnecting && !active())) return false;
      transport.suspendWorkspace();
      return true;
    };
    current.addEventListener("error", pause, { once: true });
    current.addEventListener(
      "close",
      (event) => {
        if (disposed || current !== socket) return;
        if (event.code === 4001 || !pause()) return end(event);
        reconnecting = true;
        deadline ??= setTimeout(() => end(event), 45_000);
        retry = setTimeout(() => replace(event), delay);
        delay = Math.min(delay * 2, 3000);
      },
      { once: true },
    );
  }

  function replace(previous: CloseEvent) {
    if (disposed) return;
    try {
      socket = new WebSocket(initial.url, socketProtocols(key));
    } catch {
      return end(previous);
    }
    const candidate = socket;
    watch(candidate);
    const timeout = setTimeout(() => candidate.close(), 10_000);
    candidate.addEventListener("close", () => clearTimeout(timeout), { once: true });
    candidate.addEventListener(
      "open",
      async () => {
        if (disposed || candidate !== socket) return;
        try {
          const accepted = await transport.resumeWorkspace(candidate, verify);
          if (disposed || candidate !== socket || candidate.readyState !== 1) return;
          if (!accepted) return end(previous);
          clearTimeout(deadline);
          deadline = undefined;
          reconnecting = false;
          delay = 250;
        } catch (error) {
          if (disposed || candidate !== socket) return;
          if (error instanceof RemoteFunctionError) return end(previous);
          candidate.close();
        } finally {
          clearTimeout(timeout);
        }
      },
      { once: true },
    );
  }

  watch(initial);
  const transport = new WebSocketTransport(initial);
  return { transport, stop };
}
