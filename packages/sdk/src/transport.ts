import { LocalReloadTimeout } from "./client";
import type { ActionSignal } from "./host";
import type { ActionTarget, MachineId } from "./functions";
// Correlation and subscription lifecycle are shared by both transports. Hosts
// provide an ordered native message connection or an already-open WebSocket;
// this module installs no browser/Node globals. Only immutable catalog transfers
// may restart; queries, mutations and actions are never automatically retried.
import { webSocketConnection, type ClientWebSocket } from "./websocket-transport";
import type { ClientTransport, SubscriptionEvent } from "./client";
import type { Event, Request } from "./protocol";
import { MAX_WIRE_MESSAGE_BYTES } from "./protocol";
import { RemoteFunctionError } from "./call-error";
import type { JsonValue } from "./values";

export interface MessageConnection {
  send(request: Request): void;
  listen(onEvent: (event: Event) => void, onClose: (error?: Error) => void): () => void;
  close(): void;
}

export { RemoteFunctionError } from "./call-error";

type Pending = { resolve(value: JsonValue): void; reject(error: Error): void };
type Observer = (event: SubscriptionEvent<JsonValue>) => void;
// Per-connection admission budget, not a catalog/plugin quota. Correlation and
// live observers must remain resident until settlement; paging their state
// would lose ordered outcomes. Catalog/assets use one sequential call per page.
const CAPACITY = 128;
class CatalogRevisionChanged extends Error {
  constructor() {
    super("Plugin generation changed during catalog transfer");
  }
}

function isCatalogPage(
  value: { [key: string]: JsonValue },
  offset: number,
): value is { text: string; revision: string; snapshot?: string; done: boolean; next: number } {
  return (
    typeof value.text === "string" &&
    typeof value.revision === "string" &&
    (value.snapshot === undefined || typeof value.snapshot === "string") &&
    typeof value.done === "boolean" &&
    typeof value.next === "number" &&
    Number.isSafeInteger(value.next) &&
    value.next >= offset &&
    (value.done || value.next !== offset)
  );
}

function assembleCatalog(chunks: string[], revision: string): JsonValue {
  const assembled = JSON.parse(chunks.join("")) as JsonValue;
  if (
    !assembled ||
    typeof assembled !== "object" ||
    Array.isArray(assembled) ||
    assembled.revision !== revision
  )
    throw new CatalogRevisionChanged();
  return assembled;
}

export class InProcessTransport implements ClientTransport {
  private next = 0;
  private closed: Error | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly subscriptions = new Map<number, { observer: Observer; request: Request }>();
  private readonly pluginListeners = new Set<(event: Extract<Event, { type: "pluginchanged" }>) => void>();
  private unlisten: () => void = () => {};

  protected suspended = false;

  constructor(private connection: MessageConnection) {
    this.listen();
  }

  private listen() {
    const stop = this.connection.listen(
      (event) => this.receive(event),
      (error) => this.fail(error ?? new Error("connection closed; mutation outcomes may be unknown")),
    );
    // Some native hosts can report a closed connection synchronously at listen.
    if (this.closed) stop();
    else this.unlisten = stop;
  }

  /** Keep only observation registrations across a temporary desktop outage.
   * Never retry a call: its result may have been lost after the commit. */
  protected suspend() {
    if (this.closed || this.suspended) return;
    this.suspended = true;
    this.unlisten();
    const error = new Error("Workspace disconnected; mutation outcomes may be unknown");
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  protected resume(connection: MessageConnection) {
    if (this.closed || !this.suspended) throw new Error("Workspace session retired");
    this.connection = connection;
    this.suspended = false;
    this.listen();
    for (const { request } of this.subscriptions.values()) this.send(request);
  }

  query(name: string, args: JsonValue): Promise<JsonValue> {
    return this.call("query", name, args);
  }

  mutation(name: string, args: JsonValue): Promise<JsonValue> {
    return this.call("mutation", name, args);
  }

  runnerCall(kind: "query" | "mutation", name: string, args: JsonValue, on: MachineId): Promise<JsonValue> {
    return this.control((id) => ({ type: "runnerdb", kind, id, name, args, on }));
  }

  subscribeRunner(name: string, args: JsonValue, observer: Observer, on: MachineId): () => void {
    return this.observe((id) => ({ type: "runnerdb", kind: "subscribe", id, name, args, on }), observer);
  }

  action(name: string, args: JsonValue, on?: ActionTarget, signal?: ActionSignal): Promise<JsonValue> {
    return this.sendAction(name, args, on, signal);
  }

  dispatchWindowAction(
    name: string,
    args: JsonValue,
    on?: ActionTarget,
    signal?: ActionSignal,
  ): Promise<JsonValue> {
    return this.sendAction(name, args, on, signal, true);
  }

  finishWindowAction(id: number): void {
    try {
      this.send({ type: "cancelaction", id });
    } catch {
      // Closing the session also releases its continuation.
    }
  }

  private async sendAction(
    name: string,
    args: JsonValue,
    on?: ActionTarget,
    signal?: ActionSignal,
    window?: true,
  ): Promise<JsonValue> {
    return this.control(
      (id) => ({
        type: "action",
        id,
        name,
        args,
        ...(window && { window, hookPlans: true, pointPlans: true }),
        ...(on === undefined ? {} : { on }),
      }),
      signal,
    );
  }

  /** Forward the continuation supplied by the Runner on its private socket. */
  async continueLocalCall(
    kind: "query" | "mutation" | "action",
    name: string,
    args: JsonValue,
    parent: { depth: number; thread: string | null; hookScope?: number; proof?: string | null },
    on?: ActionTarget,
    window?: boolean,
    signal?: ActionSignal,
  ): Promise<JsonValue> {
    return this.control(
      (id) => ({
        type: "localcall",
        id,
        name,
        args,
        kind,
        depth: parent.depth,
        thread: parent.thread,
        ...(parent.proof ? { proof: parent.proof } : {}),
        ...(parent.hookScope === undefined ? {} : { hookScope: parent.hookScope }),
        ...(window ? { window, hookPlans: true, pointPlans: true } : {}),
        ...(on === undefined ? {} : { on }),
      }),
      signal,
    );
  }

  hookStage(scope: number, done?: boolean): Promise<JsonValue> {
    return this.control((id) => ({ type: "hookstage", id, scope, done }));
  }

  async plugins(): Promise<JsonValue> {
    // A reload may retire any page already in flight. Discard the whole partial
    // transfer and pin a fresh first page, with bounded retries under churn.
    // Pages from different snapshots cannot be combined; endless churn must
    // surface as a transient generation error rather than spin forever.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.catalog();
      } catch (error) {
        if (
          attempt >= 2 ||
          !(
            error instanceof CatalogRevisionChanged ||
            (error instanceof Error && error.message === "Plugin generation changed")
          )
        )
          throw error;
      }
    }
  }

  private async catalog(): Promise<JsonValue> {
    let value = await this.control((id) => ({ type: "plugins", id }));
    const chunks: string[] = [];
    let offset = 0;
    let revision: string | undefined;
    let snapshot: string | undefined;
    for (;;) {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid catalog page");
      // Accept older hosts and structural test transports with a full catalog.
      if (Array.isArray(value.plugins)) {
        if (revision !== undefined) throw new CatalogRevisionChanged();
        return value;
      }
      if (!isCatalogPage(value, offset)) throw new Error("Invalid catalog page");
      if (revision === undefined) {
        revision = value.revision;
        snapshot = value.snapshot ?? revision;
      } else if (value.revision !== revision || (value.snapshot ?? value.revision) !== snapshot) {
        throw new CatalogRevisionChanged();
      }
      chunks.push(value.text);
      if (value.done) return assembleCatalog(chunks, revision);
      offset = value.next;
      const pinned = snapshot ?? revision;
      value = await this.control((id) => ({ type: "pluginspage", id, revision: pinned, offset }));
    }
  }

  async pluginAsset(plugin: string, name: string, revision: string): Promise<string> {
    let offset = 0;
    const chunks: string[] = [];
    for (;;) {
      const value = await this.control((id) => ({ type: "pluginasset", id, plugin, name, revision, offset }));
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        typeof value.text !== "string" ||
        typeof value.next !== "number" ||
        typeof value.done !== "boolean" ||
        !Number.isSafeInteger(value.next) ||
        value.next < offset ||
        (!value.done && value.next === offset)
      )
        throw new Error("Invalid plugin asset chunk");
      chunks.push(value.text);
      offset = value.next;
      if (value.done) return chunks.join("");
    }
  }

  onPluginsChanged(listener: (event: Extract<Event, { type: "pluginchanged" }>) => void): () => void {
    this.pluginListeners.add(listener);
    return () => {
      this.pluginListeners.delete(listener);
    };
  }

  private control(request: (id: number) => Request, signal?: ActionSignal): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) throw new Error("Action cancelled");
      if (this.pending.size >= CAPACITY) throw new Error("client call capacity exceeded");
      const id = this.id();
      const cancel = () => this.finishWindowAction(id);
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      this.pending.set(id, {
        resolve(value) {
          cleanup();
          resolve(value);
        },
        reject(error) {
          cleanup();
          reject(error);
        },
      });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        this.send(request(id));
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        throw error;
      }
    });
  }

  private id(): number {
    if (this.closed) throw this.closed;
    // IDs must remain exact across JSON numbers and native u64 correlation;
    // paging cannot extend one numeric identifier beyond that representation.
    if (this.next === Number.MAX_SAFE_INTEGER) throw new Error("request IDs exhausted");
    return ++this.next;
  }

  private send(request: Request): void {
    if (this.closed) throw this.closed;
    if (this.suspended) {
      if (request.type === "unsubscribe") return;
      if (request.type !== "subscribe" && !(request.type === "runnerdb" && request.kind === "subscribe")) {
        this.pending.delete(request.id);
        throw new Error("Workspace disconnected");
      }
    }
    // Reject only this operation before admission. UTF-8, not JS code units,
    // determines the native/WebSocket message size (QuickJS has no TextEncoder).
    const text = JSON.stringify(request);
    let bytes = 0;
    for (const char of text) {
      const code = char.codePointAt(0)!;
      bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    // A data invocation is one atomic JSON value under the existing protocol;
    // splitting it would change admission/transaction semantics. Plugin catalog
    // and asset transfers already page around this per-message bound.
    if (bytes > MAX_WIRE_MESSAGE_BYTES) {
      const error = new Error("request too large (1 MiB limit)");
      this.pending.get(request.id)?.reject(error);
      this.pending.delete(request.id);
      this.subscriptions.delete(request.id);
      throw error;
    }
    if (this.suspended) return;
    try {
      this.connection.send(request);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.fail(failure);
      throw failure;
    }
  }

  private call(type: "query" | "mutation", name: string, args: JsonValue): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      if (this.pending.size >= CAPACITY) throw new Error("client call capacity exceeded");
      const id = this.id();
      this.pending.set(id, { resolve, reject });
      this.send({ type, id, name, args });
    });
  }

  subscribe(name: string, args: JsonValue, observer: Observer): () => void {
    return this.observe((id) => ({ type: "subscribe", id, name, args }), observer);
  }

  private observe(request: (id: number) => Request, observer: Observer): () => void {
    if (this.subscriptions.size >= CAPACITY) throw new Error("client subscription capacity exceeded");
    const id = this.id();
    const registration = request(id);
    this.subscriptions.set(id, { observer, request: registration });
    try {
      this.send(registration);
    } catch (error) {
      this.subscriptions.delete(id);
      throw error;
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscriptions.delete(id);
      if (!this.closed) {
        try {
          this.send({ type: "unsubscribe", id });
        } catch {
          // send already failed/closed the stream and rejected pending calls.
          // Disposal must remain safe when native retirement races this send,
          // otherwise one cleanup failure can strand other Solid subscriptions.
        }
      }
    };
  }

  private receive(event: Event): void {
    if (this.closed) return;
    if (event.type === "pluginchanged") {
      for (const listener of this.pluginListeners) {
        try {
          listener(event);
        } catch {
          /* isolate window/plugin observers */
        }
      }
      return;
    }
    if (event.type === "unsubscribed") return;
    const result = event.result;
    if (event.type === "response") {
      const pending = this.pending.get(event.id);
      if (pending) {
        this.pending.delete(event.id);
        if ("Ok" in result) pending.resolve(result.Ok);
        else
          pending.reject(
            event.error?.kind === "LocalReloadTimeout" && event.error.stage === "runner"
              ? new LocalReloadTimeout()
              : new RemoteFunctionError(event.error ? { ...event.error, message: result.Err } : result.Err),
          );
        return;
      }
    }
    // Registration errors use response; query rerun errors use subscription.
    const observer = this.subscriptions.get(event.id)?.observer;
    if (observer) {
      if (event.type === "response") this.subscriptions.delete(event.id);
      this.notify(
        observer,
        "Ok" in result
          ? { value: result.Ok }
          : {
              error: new RemoteFunctionError(
                event.error ? { ...event.error, message: result.Err } : result.Err,
              ),
              terminal: event.type === "response",
            },
      );
    }
  }

  private notify(observer: Observer, event: SubscriptionEvent<JsonValue>): void {
    // A throwing observer must not break stream processing and strand unrelated
    // calls, especially the mutation reply behind this update. Observers should
    // handle their own application failures; transport never retries callbacks.
    try {
      observer(event);
    } catch {
      /* isolate application callbacks */
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = error;
    this.unlisten();
    this.pluginListeners.clear();
    const observers = [...this.subscriptions.values()];
    this.subscriptions.clear();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    try {
      this.connection.close();
    } finally {
      for (const { observer } of observers) this.notify(observer, { error, terminal: true });
    }
  }

  close(): void {
    this.fail(new Error("client closed; mutation outcomes may be unknown"));
  }
}

export class WebSocketTransport extends InProcessTransport {
  readonly serverAddress?: string;

  constructor(socket: ClientWebSocket) {
    super(webSocketConnection(socket));
    if (socket.url) this.serverAddress = socket.url;
  }

  /** Host-only: called before the socket's terminal event reaches listeners. */
  suspendWorkspace() {
    this.suspend();
  }

  /** No plugin request reaches the replacement until the host checks its
   * identity and plugin generation on that exact socket. */
  async resumeWorkspace(socket: ClientWebSocket, verify: (probe: InProcessTransport) => Promise<boolean>) {
    if (!this.suspended || socket.url !== this.serverAddress) throw new Error("Wrong workspace connection");
    const connection = webSocketConnection(socket);
    const probe = new InProcessTransport({ ...connection, close: () => {} });
    try {
      if (!(await verify(probe))) return false;
    } finally {
      probe.close();
    }
    if (socket.readyState !== 1) throw new Error("Workspace disconnected during verification");
    this.resume(connection);
    return true;
  }
}
export type { ClientWebSocket } from "./websocket-transport";
