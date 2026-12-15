// One window-wide cache behind useQuery, useMutation and useAction. It owns
// subscription sharing, the cache key, optimistic projections and the published
// view; the host supplies routing through QueryRouter (see ../ROUTING.md).
// Portable ES2022: no timers, DOM or UI runtime, so it can be tested without one.
import { functionKind, functionName, functionPlacement } from "./api";
import { isRemoteFunctionError } from "./call-error";
import type { TokamaqClient } from "./client";
import type { ActionTarget, FunctionKind } from "./functions";
import type { ActionSignal } from "./host";
import type { Placement } from "./typed-schema";
import type { PublicationState } from "./published";
import { jsonSnapshot, type JsonValue } from "./values";

/** Whose results these are. A change of either field clears protected results. */
export interface QueryIdentity {
  readonly workspace: string;
  readonly member: string;
}

/** A resolved destination. `target` and `build` are part of the cache key. */
export interface Route {
  /** Canonical destination, for example `server` or `runner:<machine id>`. Never the unresolved `caller`. */
  readonly target: string;
  /** Build of the plugin that serves the function there. */
  readonly build: string;
  /** `local` needs no network trip; `relay` reaches another machine through the workspace. */
  readonly via: "local" | "relay" | "workspace";
}

export interface RouteRequest {
  /** The reference the plugin passed, for a host that calls through TokamaqClient. */
  readonly reference: { readonly [functionName]: string };
  readonly name: string;
  readonly kind: FunctionKind;
  /** Absent on references generated before placement existed; treat as the server. */
  readonly placement?: Placement;
  readonly on?: ActionTarget;
}

export type RoutedEvent =
  | { readonly value: JsonValue; readonly unsynced?: boolean; readonly publication?: PublicationState }
  | {
      readonly error: Error;
      /** The subscription is gone; a new subscribe call is needed. */
      readonly terminal?: boolean;
      /** The route failed, not the function: keep the last answer and mark it stale. */
      readonly lost?: boolean;
    };

export type RouteChange =
  /** Sign-out, another member or another workspace. */
  | { readonly type: "identity" }
  | { readonly type: "plugins"; readonly ids: readonly string[] }
  /** Access was withdrawn. No target or name means everything. */
  | { readonly type: "revoked"; readonly target?: string; readonly name?: string }
  | { readonly type: "disconnected"; readonly target?: string }
  | { readonly type: "reconnected"; readonly target?: string }
  /** `resolve` may now answer differently: a Runner attached or left, or a plugin was rebuilt. */
  | { readonly type: "routes" };

export interface QueryRouter {
  /** `null` while nobody is signed in. */
  identity(): QueryIdentity | null;
  /** Synchronous and free of side effects. Throws RouteUnavailable when the target cannot be reached. */
  resolve(request: RouteRequest): Route;
  subscribe(route: Route, name: string, args: JsonValue, onEvent: (event: RoutedEvent) => void): () => void;
  /** Updates caused by the write must be delivered before this promise resolves. */
  mutation(route: Route, name: string, args: JsonValue): Promise<JsonValue>;
  action(route: Route, name: string, args: JsonValue, signal?: ActionSignal): Promise<JsonValue>;
  watch(listener: (change: RouteChange) => void): () => void;
}

export class RouteUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteUnavailable";
  }
}

export interface QuerySnapshot {
  readonly key: string;
  readonly value: JsonValue | undefined;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly stale: boolean;
  /** The producing window is ahead of the workspace copy. */
  readonly unsynced: boolean;
  readonly publication?: PublicationState;
  readonly error: Error | undefined;
}

export interface QueryLease {
  readonly key: string;
  snapshot(): QuerySnapshot;
  listen(listener: () => void): () => void;
  release(): void;
}

type Reference = { readonly [functionName]: string };
type Target = ActionTarget | undefined;

/** The projection handed to an optimistic callback. It never writes to a database. */
export interface OptimisticView {
  /** The current projected value, or `undefined` when nothing readable is cached. */
  get(reference: Reference, args?: unknown, options?: { on?: ActionTarget }): JsonValue | undefined;
  /** Skipped when nothing readable is cached, so a prediction cannot reveal a record. */
  update(reference: Reference, updater: (value: never) => unknown): void;
  update(
    reference: Reference,
    args: unknown,
    updater: (value: never) => unknown,
    options?: { on?: ActionTarget },
  ): void;
}

export type OptimisticUpdate = (cache: OptimisticView, args: never) => void;

export interface QueryCacheOptions {
  /** Unmounted results kept for an instant reopen. Oldest are dropped first. */
  maxRetained?: number;
}

interface Source {
  has: boolean;
  value: JsonValue | undefined;
  unsynced: boolean;
  publication?: PublicationState;
  error: Error | undefined;
  lost: boolean;
  awaiting: boolean;
  fresh: boolean;
}

const emptySource = (): Source => ({
  has: false,
  value: undefined,
  unsynced: false,
  publication: undefined,
  error: undefined,
  lost: false,
  awaiting: false,
  fresh: false,
});

const asError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
    .join(",")}}`;
}

function same(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return canonical(a) === canonical(b);
}

class Entry {
  consumers = 0;
  readonly listeners = new Set<() => void>();
  readonly shared = emptySource();
  confirmed: { has: boolean; value: JsonValue | undefined } = { has: false, value: undefined };
  view: { has: boolean; value: JsonValue | undefined } = { has: false, value: undefined };
  current: QuerySnapshot;
  private live = false;
  private generation = 0;
  private stops: (() => void)[] = [];

  constructor(
    private readonly cache: QueryCache,
    readonly key: string,
    readonly scope: string,
    readonly name: string,
    readonly args: JsonValue,
    readonly route: Route,
  ) {
    this.current = this.describe();
  }

  on(target: string | undefined, name?: string): boolean {
    return (
      (target === undefined || this.route.target === target) && (name === undefined || this.name === name)
    );
  }

  start(): void {
    if (this.live) return;
    this.live = true;
    const generation = ++this.generation;
    this.listen(this.shared, this.route, generation);
    this.settle();
  }

  private listen(source: Source, route: Route, generation: number): void {
    source.awaiting = true;
    const receive = (event: RoutedEvent) => {
      // A reply from a released or replaced subscription never reaches a reader.
      if (generation !== this.generation) return;
      source.awaiting = false;
      if ("value" in event) {
        Object.assign(source, {
          has: true,
          value: event.value,
          unsynced: event.unsynced ?? false,
          publication: event.publication,
          error: undefined,
          lost: false,
          fresh: true,
        });
      } else if (event.lost) {
        Object.assign(source, { error: event.error, lost: true, fresh: false });
      } else {
        // The function itself answered with a failure. Its previous value is
        // no longer an authorized answer, which is how lost access arrives.
        Object.assign(source, {
          has: false,
          value: undefined,
          unsynced: false,
          publication: undefined,
          error: event.error,
          lost: false,
          fresh: false,
        });
      }
      this.settle();
    };
    try {
      const stop = this.cache.router.subscribe(route, this.name, this.args, receive);
      if (generation === this.generation) this.stops.push(stop);
      else stop();
    } catch (cause) {
      receive({ error: asError(cause), terminal: true, lost: true });
    }
  }

  stop(): void {
    if (!this.live) return;
    this.live = false;
    this.generation++;
    for (const stop of this.stops.splice(0)) {
      try {
        stop();
      } catch {
        // A closed connection has already dropped the subscription.
      }
    }
    Object.assign(this.shared, { awaiting: false, fresh: false });
    this.publish();
  }

  restart(): void {
    this.stop();
    this.start();
  }

  clear(): void {
    Object.assign(this.shared, emptySource(), { awaiting: this.shared.awaiting });
    this.settle();
  }

  private settle(): void {
    this.confirmed = { has: this.shared.has, value: this.shared.value };
    this.cache.project(this);
  }

  show(has: boolean, value: JsonValue | undefined): void {
    // Keep the previous object when a projection produced an equal value.
    if (has !== this.view.has || !same(value, this.view.value)) this.view = { has, value };
    this.publish();
  }

  private describe(): QuerySnapshot {
    const has = this.view.has;
    const error = this.shared.error;
    const awaiting = this.shared.awaiting;
    return {
      key: this.key,
      value: has ? this.view.value : undefined,
      loading: !has && error === undefined && (awaiting || !this.live),
      refreshing: has && this.shared.awaiting,
      stale: has && !this.shared.fresh,
      unsynced: has && this.shared.unsynced,
      publication: has ? this.shared.publication : undefined,
      error,
    };
  }

  private publish(): void {
    const next = this.describe();
    const previous = this.current;
    if (
      next.value === previous.value &&
      next.loading === previous.loading &&
      next.refreshing === previous.refreshing &&
      next.stale === previous.stale &&
      next.unsynced === previous.unsynced &&
      next.publication === previous.publication &&
      next.error === previous.error
    )
      return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }
}

interface Overlay {
  readonly name: string;
  readonly on: Target;
  run(view: OptimisticView): void;
}

export class QueryCache {
  readonly router: QueryRouter;
  private readonly entries = new Map<string, Entry>();
  private overlays: Overlay[] = [];
  private readonly watchers = new Set<() => void>();
  private readonly maxRetained: number;
  private readonly unwatch: () => void;

  constructor(router: QueryRouter, options: QueryCacheOptions = {}) {
    this.router = router;
    this.maxRetained = options.maxRetained ?? 64;
    this.unwatch = router.watch((change) => this.changed(change));
  }

  /** Throws when nobody is signed in or the target cannot be reached. */
  key(reference: Reference, args: unknown, on?: ActionTarget): string {
    return this.locate(reference, args, on).key;
  }

  /** What a reader may see for a key before its subscription has reported. */
  peek(key: string): QuerySnapshot {
    return (
      this.entries.get(key)?.current ?? {
        key,
        value: undefined,
        loading: true,
        refreshing: false,
        stale: false,
        unsynced: false,
        error: undefined,
      }
    );
  }

  acquire(reference: Reference, args: unknown, on?: ActionTarget): QueryLease {
    const located = this.locate(reference, args, on);
    let entry = this.entries.get(located.key);
    if (!entry) {
      entry = new Entry(this, located.key, located.scope, located.name, located.args, located.route);
      this.entries.set(located.key, entry);
    }
    const held = entry;
    held.consumers++;
    held.start();
    let active = true;
    const listeners = new Set<() => void>();
    return {
      key: held.key,
      snapshot: () => held.current,
      listen(listener) {
        held.listeners.add(listener);
        listeners.add(listener);
        return () => {
          held.listeners.delete(listener);
          listeners.delete(listener);
        };
      },
      release: () => {
        if (!active) return;
        active = false;
        for (const listener of listeners) held.listeners.delete(listener);
        if (--held.consumers > 0) return;
        held.stop();
        if (this.entries.get(held.key) !== held) return;
        this.entries.delete(held.key);
        // A publication can be refused while nobody is watching. Only retain
        // a workspace-confirmed value, never a private preview.
        if (!held.confirmed.has || held.current.unsynced) return;
        // Re-inserting moves it behind every older retained result.
        this.entries.set(held.key, held);
        this.trim();
      },
    };
  }

  async mutate(
    reference: Reference,
    args: unknown,
    on?: ActionTarget,
    optimistic: readonly OptimisticUpdate[] = [],
  ): Promise<JsonValue> {
    const { name, input, route } = this.route(reference, "mutation", args, on);
    let overlay: Overlay | undefined;
    if (optimistic.length) {
      overlay = { name, on, run: (view) => optimistic.forEach((update) => update(view, input as never)) };
      // A broken prediction fails here, before anything is sent or shown.
      overlay.run(this.projection(this.confirmedValues(), on));
      this.overlays.push(overlay);
      this.project();
    }
    try {
      return await this.router.mutation(route, name, input);
    } finally {
      // Accepted: the confirmed result already contains the change. Rejected or
      // lost: only this prediction goes; the others are applied again.
      if (overlay && this.overlays.includes(overlay)) {
        this.overlays = this.overlays.filter((other) => other !== overlay);
        this.project();
      }
    }
  }

  act(reference: Reference, args: unknown, on?: ActionTarget, signal?: ActionSignal): Promise<JsonValue> {
    const { name, input, route } = this.route(reference, "action", args, on);
    return this.router.action(route, name, input, signal);
  }

  /** Called when keys may resolve differently, so readers can look again. */
  watch(listener: () => void): () => void {
    this.watchers.add(listener);
    return () => {
      this.watchers.delete(listener);
    };
  }

  dispose(): void {
    this.unwatch();
    for (const entry of this.entries.values()) entry.stop();
    this.entries.clear();
    this.overlays = [];
    this.watchers.clear();
  }

  /** Recompute what readers see: every pending prediction over confirmed values. */
  project(changed?: Entry): void {
    if (!this.overlays.length) {
      for (const entry of changed ? [changed] : this.entries.values())
        entry.show(entry.confirmed.has, entry.confirmed.value);
      return;
    }
    let values = this.confirmedValues();
    for (const overlay of this.overlays) {
      const attempt = new Map(values);
      try {
        overlay.run(this.projection(attempt, overlay.on));
        values = attempt;
      } catch {
        // A prediction that no longer applies is skipped whole.
      }
    }
    for (const entry of this.entries.values()) entry.show(values.has(entry.key), values.get(entry.key));
  }

  private confirmedValues(): Map<string, JsonValue | undefined> {
    const values = new Map<string, JsonValue | undefined>();
    for (const entry of this.entries.values())
      if (entry.confirmed.has) values.set(entry.key, entry.confirmed.value);
    return values;
  }

  private projection(values: Map<string, JsonValue | undefined>, inherited?: ActionTarget): OptimisticView {
    const find = (reference: Reference, args: unknown, on?: ActionTarget) => {
      // A prediction for a write on one Runner reads that Runner's results.
      const placement = (reference as { [functionPlacement]?: Placement })[functionPlacement];
      const target = on ?? (placement === "runner" ? inherited : undefined);
      try {
        const key = this.key(reference, args ?? {}, target);
        return values.has(key) ? key : undefined;
      } catch {
        return undefined;
      }
    };
    return {
      get: (reference, args, options) => {
        const key = find(reference, args, options?.on);
        return key === undefined ? undefined : values.get(key);
      },
      update: (
        reference: Reference,
        second: unknown,
        third?: ((value: never) => unknown) | { on?: ActionTarget },
        fourth?: { on?: ActionTarget },
      ) => {
        const direct = typeof second === "function";
        const updater = (direct ? second : third) as (value: JsonValue | undefined) => unknown;
        const key = find(reference, direct ? {} : second, (direct ? undefined : fourth)?.on);
        if (key !== undefined) values.set(key, jsonSnapshot(updater(values.get(key)), "optimistic value"));
      },
    };
  }

  private route(reference: Reference, kind: FunctionKind, args: unknown, on: Target) {
    const name = reference[functionName];
    const placement = (reference as { [functionPlacement]?: Placement })[functionPlacement];
    const input = jsonSnapshot(args ?? {}, "args");
    const route = this.router.resolve({
      reference,
      name,
      kind: (reference as { [functionKind]?: FunctionKind })[functionKind] ?? kind,
      ...(placement ? { placement } : {}),
      ...(on === undefined ? {} : { on }),
    });
    return { name, input, route };
  }

  private locate(reference: Reference, args: unknown, on: Target) {
    const identity = this.router.identity();
    if (!identity) throw new RouteUnavailable("Not signed in");
    const { name, input, route } = this.route(reference, "query", args, on);
    const scope = JSON.stringify([identity.workspace, identity.member]);
    const key = JSON.stringify([
      identity.workspace,
      identity.member,
      route.build,
      name,
      route.target,
      "localQuery" in reference ? reference.localQuery : null,
      canonical(input),
    ]);
    return { key, scope, name, args: input, route };
  }

  private trim(): void {
    let retained = 0;
    for (const entry of this.entries.values()) if (!entry.consumers) retained++;
    for (const [key, entry] of this.entries) {
      if (retained <= this.maxRetained) break;
      if (entry.consumers) continue;
      this.entries.delete(key);
      retained--;
    }
  }

  private changed(change: RouteChange): void {
    if (change.type === "identity") {
      const identity = this.router.identity();
      const scope = identity && JSON.stringify([identity.workspace, identity.member]);
      this.overlays = [];
      for (const [key, entry] of this.entries) {
        // Cleared before any reader runs again, not when the view next renders.
        entry.stop();
        entry.clear();
        if (!entry.consumers || entry.scope !== scope) this.entries.delete(key);
        else entry.start();
      }
    } else if (change.type === "plugins") {
      const changed = new Set(change.ids);
      const before = this.overlays.length;
      this.overlays = this.overlays.filter((overlay) => !changed.has(overlay.name.split("/", 1)[0]!));
      for (const [key, entry] of this.entries) {
        if (!changed.has(entry.name.split("/", 1)[0]!)) continue;
        entry.stop();
        entry.clear();
        this.entries.delete(key);
      }
      if (before !== this.overlays.length) this.project();
    } else if (change.type === "revoked") {
      for (const [key, entry] of this.entries) {
        if (!entry.on(change.target, change.name)) continue;
        entry.stop();
        entry.clear();
        if (entry.consumers) entry.start();
        else this.entries.delete(key);
      }
    } else if (change.type === "disconnected") {
      // The answers stay, but they are no longer confirmed for this connection.
      for (const entry of this.entries.values()) if (entry.on(change.target)) entry.stop();
    } else if (change.type === "reconnected") {
      for (const entry of this.entries.values())
        if (entry.consumers && entry.on(change.target)) entry.restart();
    }
    for (const watcher of this.watchers) watcher();
  }
}

/**
 * Routing through the window's client, which already knows its workspace
 * connection, local Runner and relay. The client also reconciles a published
 * reference itself, so these routes never carry `local`.
 */
export function clientRouter(client: TokamaqClient): QueryRouter {
  type ClientRoute = Route & { readonly reference: Reference; readonly on?: ActionTarget };
  const options = (route: ClientRoute) => (route.on === undefined ? undefined : { on: route.on });
  return {
    identity: () => {
      const session = client.cacheIdentity;
      if (session === null) return null;
      // The generation also fences role and device changes for the same member.
      return {
        workspace: session?.workspace ?? "",
        member: JSON.stringify([session?.member, session?.device, client.cacheEpoch ?? 0]),
      };
    },
    resolve({ reference, name, kind, placement, on }): ClientRoute {
      const runner = placement === "runner";
      if (!runner && kind !== "action" && on !== undefined)
        throw new RouteUnavailable("Only Runner functions accept a machine target");
      if (runner && on === "server") throw new RouteUnavailable("Expected a Runner machine ID");
      const local = on === undefined || on === "caller" || on === client.localDevice;
      return {
        target: runner
          ? `runner:${local ? (client.localDevice ?? "caller") : on}`
          : kind === "action"
            ? String(on ?? "default")
            : "server",
        build: client.cacheBuild?.(name) ?? "",
        via: runner ? (local ? "local" : "relay") : "workspace",
        reference,
        ...(on === undefined ? {} : { on }),
      };
    },
    subscribe: (route: ClientRoute, _name, args, onEvent) =>
      client.subscribe(
        route.reference as never,
        args as never,
        (event) =>
          onEvent(
            "value" in event
              ? { value: event.value as JsonValue, unsynced: event.unsynced, publication: event.publication }
              : { error: event.error, terminal: event.terminal, lost: !isRemoteFunctionError(event.error) },
          ),
        options(route) as never,
      ),
    mutation: (route: ClientRoute, _name, args) =>
      client.mutation(route.reference as never, args as never, options(route) as never),
    action: (route: ClientRoute, _name, args, signal) =>
      client.action(route.reference as never, args as never, {
        ...options(route),
        ...(signal ? { signal } : {}),
      }) as Promise<JsonValue>,
    watch: (listener) =>
      client.onCacheReset?.((ids) => listener(ids ? { type: "plugins", ids } : { type: "identity" })) ??
      (() => {}),
  };
}
