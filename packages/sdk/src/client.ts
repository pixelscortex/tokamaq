// The client is a typed adapter, not a connection manager. In-process and
// WebSocket transports implement the same injected operations; the SDK never
// accesses sockets, timers, console, or other environment-specific globals.
import { functionName, functionPlacement, type FunctionReference, type RunnerTargetOptions } from "./api";
import type { Placement } from "./typed-schema";
import { observePublication, readPublication, type PublicationState } from "./published";
import type { Visibility } from "./visibility";
import type { JsonValue } from "./values";
import { assertJson, jsonSnapshot } from "./values";
import type { ActionOptions, ActionTarget, MachineFailure, MachineId } from "./functions";
import type { ActionSignal } from "./host";
import { isWindowStateFunction } from "./window-state-protocol";

/** An admitted local call did not settle before its old build was closed on reload. */
export class LocalReloadTimeout extends Error {
  constructor() {
    super("Local plugin build retired");
    this.name = "LocalReloadTimeout";
  }
}

/** The runtime and the plugin may each have their own copy of the SDK. */
export function isLocalReloadTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "LocalReloadTimeout";
}

export interface LocalTransport {
  /** A verified device binding, never a fallback to the workspace database. */
  readonly runner?: Pick<ClientTransport, "query" | "mutation" | "subscribe"> & {
    device(name: string): Promise<string>;
    action(name: string, args: JsonValue, signal?: ActionSignal): Promise<JsonValue>;
  };
  action(
    name: string,
    args: JsonValue,
    options?: ActionOptions & { signal?: ActionSignal },
  ): Promise<JsonValue>;
}

/** Terminal errors mean the transport has removed the subscription. A new
 * subscribe call is required to retry; ordinary rerun errors can still recover. */
export type SubscriptionEvent<T> =
  | { value: T; unsynced?: boolean; publication?: PublicationState }
  | { error: Error; terminal?: boolean };

type SessionIdentity = { readonly workspace: string; readonly member: string; readonly device: string };

export interface ClientTransport {
  query(name: string, args: JsonValue): Promise<JsonValue>;
  mutation(name: string, args: JsonValue): Promise<JsonValue>;
  /** Explicit remote routes. Old transports must fail closed instead of silently ignoring a target. */
  runnerCall?(kind: "query" | "mutation", name: string, args: JsonValue, on: MachineId): Promise<JsonValue>;
  subscribeRunner?(name: string, args: JsonValue, onEvent: Observer, on: MachineId): () => void;
  /** An authorization-bearing read must not be bootstrapped from a stale UI cache. */
  subscribeFresh?(name: string, args: JsonValue, onEvent: Observer): () => void;
  cacheBuild?(name: string): string;
  readonly cacheEpoch?: number;
  /** null until authorization, undefined for transports scoped to a single caller by construction. */
  readonly cacheIdentity?: SessionIdentity | null;
  onCacheReset?(listener: (plugins?: readonly string[]) => void): () => void;
  /** Optional for existing custom transports; current native/WebSocket transports implement it. */
  action?(name: string, args: JsonValue, on?: ActionTarget, signal?: ActionSignal): Promise<JsonValue>;
  /**
   * Transport owns initial delivery, update ordering and error delivery. If
   * registration itself throws, it must clean up resources before throwing.
   */
  subscribe(
    name: string,
    args: JsonValue,
    onEvent: (event: SubscriptionEvent<JsonValue>) => void,
  ): () => void;
}

type Observer = (event: SubscriptionEvent<JsonValue>) => void;
type DataRef<K extends "query" | "mutation", A, R, P extends Placement> = FunctionReference<
  K,
  A,
  R,
  Visibility,
  string,
  P
>;
type TargetFor<P extends Placement> = [P] extends ["runner"] ? RunnerTargetOptions : never;

export class TokamaqClient {
  readonly #transport: ClientTransport;
  readonly #localTransport?: LocalTransport;

  constructor(transport: ClientTransport, localTransport?: LocalTransport) {
    this.#transport = transport;
    this.#localTransport = localTransport;
  }

  cacheBuild(name: string): string {
    return this.#transport.cacheBuild?.(name) ?? String(this.cacheEpoch);
  }

  get cacheEpoch(): number {
    return this.#transport.cacheEpoch ?? 0;
  }

  get cacheIdentity() {
    return this.#transport.cacheIdentity;
  }

  get localDevice(): string | undefined {
    return this.#localTransport?.runner ? this.cacheIdentity?.device : undefined;
  }

  onCacheReset(listener: (plugins?: readonly string[]) => void): () => void {
    return this.#transport.onCacheReset?.(listener) ?? (() => {});
  }

  async query<A, R, P extends Placement = Placement>(
    reference: DataRef<"query", A, R, P>,
    args: NoInfer<A>,
    options?: TargetFor<P>,
  ): Promise<R> {
    const name = publicName(reference);
    const input = jsonSnapshot(args, "args");
    const target = this.target(reference[functionPlacement], options);
    const value = await target.query(name, input);
    assertJson(value, "query result");
    const localName = publicationName(reference);
    if (localName) return (await readPublication(value, this.#localTransport?.runner, localName, input)) as R;
    return value as R;
  }

  async mutation<A, R, P extends Placement = Placement>(
    reference: DataRef<"mutation", A, R, P>,
    args: NoInfer<A>,
    options?: TargetFor<P>,
  ): Promise<R> {
    const target = this.target(reference[functionPlacement], options);
    const value = await target.mutation(publicName(reference), jsonSnapshot(args, "args"));
    assertJson(value, "mutation result");
    return value as R;
  }

  private target(
    placement: Placement | undefined,
    options?: RunnerTargetOptions,
  ): Pick<ClientTransport, "query" | "mutation" | "subscribe"> {
    const on = options?.on;
    if (placement !== "runner") {
      if (on !== undefined) throw new Error("Only Runner functions accept a machine target");
      return this.#transport;
    }
    if (on === undefined || on === "caller" || on === this.localDevice) {
      const runner = this.#localTransport?.runner;
      if (!runner) throw new Error("Local Runner unavailable");
      return runner;
    }
    const transport = this.#transport;
    if (typeof on !== "string" || !on || String(on) === "server")
      throw new Error("Expected a Runner machine ID");
    if (!transport.runnerCall || !transport.subscribeRunner) throw new Error("Runner relay unavailable");
    return {
      query: (name, args) => transport.runnerCall!("query", name, args, on),
      mutation: (name, args) => transport.runnerCall!("mutation", name, args, on),
      subscribe: (name, args, observer) => transport.subscribeRunner!(name, args, observer, on),
    };
  }

  action<A, R>(reference: FunctionReference<"action", A, R>, args: NoInfer<A>): Promise<R>;
  action<A, R>(
    reference: FunctionReference<"action", A, R>,
    args: NoInfer<A>,
    options: ActionOptions & { signal?: ActionSignal },
  ): Promise<R | MachineFailure>;
  async action<A, R>(
    reference: FunctionReference<"action", A, R>,
    args: NoInfer<A>,
    options?: ActionOptions & { signal?: ActionSignal },
  ): Promise<R | MachineFailure> {
    const name = publicName(reference);
    const input = jsonSnapshot(args, "args");
    const placement = reference[functionPlacement];
    const on = options?.on;
    if (placement === "server" && on !== undefined && on !== "server")
      throw new Error("Only Runner functions accept a machine target");
    if (placement === "runner" && on === "server") throw new Error("Expected a Runner machine ID");
    let value;
    if (placement === "runner" && (on === undefined || on === "caller" || on === this.localDevice)) {
      const runner = this.#localTransport?.runner;
      if (!runner) return { failed: true, kind: "noMachine", data: null };
      value = await runner.action(name, input, options?.signal);
    } else if (placement === undefined && this.#localTransport) {
      // v1 actions retain their server-mediated caller dispatch and continuation.
      value = await this.#localTransport.action(name, input, options);
    } else {
      value = await this.#transport.action?.(name, input, on, options?.signal);
    }
    if (value === undefined) throw new Error("Transport does not support actions");
    assertJson(value, "action result");
    return value as R;
  }

  subscribe<A, R, P extends Placement = Placement>(
    reference: DataRef<"query", A, R, P>,
    args: NoInfer<A>,
    onEvent: (event: SubscriptionEvent<NoInfer<R>>) => void,
    options?: TargetFor<P>,
  ): () => void {
    let active = true;
    let registering = true;
    let initialFailure = false;
    let initialError: unknown;
    let stop: () => void;

    const notify = (event: SubscriptionEvent<JsonValue>) => {
      if ("value" in event) {
        try {
          assertJson(event.value, "subscription result");
        } catch (error) {
          onEvent({
            error: error instanceof Error ? error : new Error(String(error)),
          });
          return;
        }
      }
      onEvent(event as SubscriptionEvent<R>);
    };

    try {
      const name = publicName(reference);
      const input = jsonSnapshot(args, "args");
      const target = this.target(reference[functionPlacement], options);
      const localName = publicationName(reference);
      const observer: Observer = (event) => {
        if (!active) return;
        try {
          notify(event);
        } catch (error) {
          if (!registering) throw error;
          // A synchronous observer must not abort transport registration:
          // first capture its disposer, then close and rethrow the original
          // failure. A separate flag also preserves `throw undefined`.
          active = false;
          initialFailure = true;
          initialError = error;
        }
      };
      stop = localName
        ? observePublication(this.#transport, this.#localTransport?.runner, name, localName, input, observer)
        : target.subscribe(name, input, observer);
    } catch (error) {
      active = false;
      throw error;
    } finally {
      registering = false;
    }
    if (initialFailure) {
      try {
        stop();
      } catch {
        /* The observer failure takes precedence over cleanup failures. */
      }
      throw initialError;
    }
    // Closing twice is harmless; late transport events must not reach the UI.
    return () => {
      if (active) {
        active = false;
        stop();
      }
    };
  }
}

function publicName(reference: { readonly [functionName]: string }): string {
  const name = reference[functionName];
  if (isWindowStateFunction(name)) throw new Error("Window state is private to its plugin");
  if (name === "tokamaq:runnerBinding") throw new Error("Runner binding is private to the host");
  return name;
}

function publicationName(reference: { readonly [functionName]: string }): string | undefined {
  if (!("localQuery" in reference)) return;
  const local = reference.localQuery;
  const name = reference[functionName];
  const slash = name.indexOf("/");
  if (
    typeof local !== "string" ||
    slash < 1 ||
    !local.startsWith(name.slice(0, slash + 1)) ||
    isWindowStateFunction(local)
  )
    throw new Error("Published queries must belong to the same plugin");
  return local;
}
