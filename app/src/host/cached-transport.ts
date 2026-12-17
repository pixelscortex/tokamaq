import type {
  ClientTransport,
  JsonValue,
  MachineId,
  SubscriptionEvent,
  WebSocketTransport,
} from "@tokamaq/sdk";
import { authCaller, functionName, type AuthContext } from "@tokamaq/sdk";

type Observer = (event: SubscriptionEvent<JsonValue>) => void;

interface ActiveEntry {
  key: string;
  observers: Set<Observer>;
  stopUpstream: () => void;
  hasValue: boolean;
  lastValue: JsonValue | undefined;
  lastError: Error | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  terminated: boolean;
}

const IDLE_KEEPALIVE_MS = 60_000;
const MAX_IDLE_SUBSCRIPTIONS = 48;
const MAX_STALE_VALUES = 128;

function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function cacheKey(name: string, args: JsonValue): string {
  return `${name}\0${stableStringify(args)}`;
}

/**
 * Wraps a WebSocketTransport with subscription deduplication, a 60s warm keep-alive
 * window, and a bounded stale-while-revalidate value cache. Switching between tabs
 * or recent threads renders in 0ms without firing redundant Cloud round-trips.
 */
export class CachedTransport implements ClientTransport {
  #epoch = 0;
  #build = "";
  #identity: ClientTransport["cacheIdentity"];
  #role?: string;
  #stopIdentity?: () => void;
  readonly #onReset = new Set<(plugins?: readonly string[]) => void>();
  readonly #pluginBuilds = new Map<string, string>();
  readonly #inner: WebSocketTransport;
  readonly #active = new Map<string, ActiveEntry>();
  readonly #detached = new Set<ActiveEntry>();
  readonly #idleOrder: string[] = [];
  readonly #staleValues = new Map<string, JsonValue>();
  readonly #stopPluginListener: () => void;
  #disposed = false;

  constructor(inner: WebSocketTransport, workspace?: string, onIdentityChange?: () => void) {
    this.#inner = inner;
    this.#stopPluginListener = inner.onPluginsChanged(({ plugins, catalog }) => {
      const { revision } = catalog as { revision?: string };
      if (!plugins.length && revision && revision === this.#build) return;
      // A paged notice may not contain the new revision. Never resume against
      // the previous generation in that case.
      this.#build = typeof revision === "string" ? revision : "";
      this.#invalidate(plugins.length ? plugins : undefined);
    });
    if (workspace) {
      this.#identity = null;
      this.#stopIdentity = inner.subscribe(authCaller[functionName], {}, (event) => {
        const auth = "value" in event ? (event.value as unknown as AuthContext) : null;
        const before = this.#identity;
        const after =
          auth?.user?.id && auth?.device?.id
            ? { workspace, member: auth.user.id, device: auth.device.id }
            : null;
        if (
          before?.member === after?.member &&
          before?.device === after?.device &&
          this.#role === auth?.user?.role
        )
          return;
        this.#identity = after;
        this.#role = auth?.user?.role;
        if (before) onIdentityChange?.();
        this.#invalidate();
      });
    }
  }

  #invalidate(plugins?: readonly string[]) {
    const changed = plugins && new Set(plugins);
    const affected = (key: string) => !changed || changed.has(key.split("/", 1)[0]!);
    if (changed) {
      for (const id of changed) this.#pluginBuilds.delete(id);
    } else this.#pluginBuilds.clear();
    for (const key of this.#staleValues.keys()) if (affected(key)) this.#staleValues.delete(key);
    for (const entry of this.#active.values()) {
      if (!affected(entry.key)) continue;
      entry.hasValue = false;
      entry.lastValue = undefined;
      entry.lastError = undefined;
      // The server skips snapshots it already sent on this upstream, so a
      // remounted view would wait forever. Detach the entry: current observers
      // keep their live upstream, new subscribers open a fresh one.
      if (entry.observers.size > 0) {
        this.#detached.add(entry);
        this.#active.delete(entry.key);
      }
    }
    for (const key of [...this.#idleOrder]) if (affected(key)) this.#evictIdle(key);
    this.#reset(plugins);
  }

  get cacheIdentity() {
    return this.#identity;
  }

  matches(auth: AuthContext) {
    return Boolean(
      this.#identity &&
      auth?.user?.id === this.#identity.member &&
      auth?.device?.id === this.#identity.device &&
      auth?.user?.role === this.#role,
    );
  }

  /** The catalog revision covers all plugin builds, including dependencies. */
  cacheBuild(name?: string) {
    if (!name) return this.#build;
    const owner = name.split("/", 1)[0]!;
    if (!this.#pluginBuilds.has(owner)) this.#pluginBuilds.set(owner, this.#build);
    return this.#pluginBuilds.get(owner)!;
  }

  setBuild(revision: string) {
    if (revision === this.#build) return;
    this.#build = revision;
    this.#invalidate();
  }

  get cacheEpoch() {
    return this.#epoch;
  }

  onCacheReset(listener: (plugins?: readonly string[]) => void) {
    this.#onReset.add(listener);
    return () => {
      this.#onReset.delete(listener);
    };
  }

  #reset(plugins?: readonly string[]) {
    if (!plugins) this.#epoch++;
    for (const listener of this.#onReset) {
      try {
        listener(plugins);
      } catch {
        /* One plugin cannot prevent another from dropping protected values. */
      }
    }
  }

  // Keep the workspace cache out of targeted reads and producer authorization.
  // These must never reuse another device's result or an old grant.
  runnerCall(kind: "query" | "mutation", name: string, args: JsonValue, on: MachineId) {
    return this.#inner.runnerCall(kind, name, args, on);
  }

  subscribeRunner(name: string, args: JsonValue, observer: Observer, on: MachineId) {
    return this.#inner.subscribeRunner(name, args, observer, on);
  }

  subscribeFresh(name: string, args: JsonValue, observer: Observer) {
    return this.#inner.subscribe(name, args, observer);
  }

  query(name: string, args: JsonValue): Promise<JsonValue> {
    return this.#inner.query(name, args);
  }

  mutation(name: string, args: JsonValue): Promise<JsonValue> {
    return this.#inner.mutation(name, args);
  }

  action(
    name: string,
    args: JsonValue,
    on?: Parameters<NonNullable<ClientTransport["action"]>>[2],
    signal?: Parameters<NonNullable<ClientTransport["action"]>>[3],
  ): Promise<JsonValue> {
    return this.#inner.action(name, args, on, signal);
  }

  subscribe(name: string, args: JsonValue, onEvent: Observer): () => void {
    const key = cacheKey(name, args);
    const entry = this.#active.get(key);

    if (entry && !entry.terminated) {
      this.#cancelIdle(entry);
      entry.observers.add(onEvent);
      const snapshot = entry.hasValue
        ? ({ value: entry.lastValue as JsonValue } as const)
        : entry.lastError
          ? ({ error: entry.lastError } as const)
          : null;
      if (snapshot) {
        queueMicrotask(() => {
          if (
            !entry.terminated &&
            entry.observers.has(onEvent) &&
            ("value" in snapshot
              ? entry.hasValue && entry.lastValue === snapshot.value
              : entry.lastError === snapshot.error)
          ) {
            onEvent(snapshot);
          }
        });
      }
      return this.#disposerFor(entry, onEvent);
    }

    const created: ActiveEntry = {
      key,
      observers: new Set([onEvent]),
      stopUpstream: () => {},
      hasValue: false,
      lastValue: undefined,
      lastError: undefined,
      idleTimer: undefined,
      terminated: false,
    };

    if (this.#staleValues.has(key)) {
      const stale = this.#staleValues.get(key) as JsonValue;
      created.hasValue = true;
      created.lastValue = stale;
    }

    let deliveredSynchronously = false;
    this.#active.set(key, created);
    try {
      created.stopUpstream = this.#inner.subscribe(name, args, (event) => {
        if (created.terminated) return;
        deliveredSynchronously = true;
        if ("value" in event) {
          created.hasValue = true;
          created.lastValue = event.value;
          created.lastError = undefined;
          if (this.#active.get(key) === created) this.#rememberStale(key, event.value);
        } else {
          if (this.#active.get(key) === created) this.#staleValues.delete(key);
          created.hasValue = false;
          created.lastValue = undefined;
          created.lastError = event.error;
          if (event.terminal) {
            created.terminated = true;
            this.#detached.delete(created);
            this.#cancelIdle(created);
            if (this.#active.get(key) === created) this.#active.delete(key);
          }
        }
        for (const observer of [...created.observers]) {
          observer(event);
        }
      });
    } catch (error) {
      if (this.#active.get(key) === created) this.#active.delete(key);
      throw error;
    }

    // Paint cached value on a microtask (outside Solid's owned render scope) while
    // the fresh upstream subscription attaches.
    if (!deliveredSynchronously && created.hasValue && created.observers.has(onEvent)) {
      const staleSnapshot = created.lastValue as JsonValue;
      queueMicrotask(() => {
        if (
          !deliveredSynchronously &&
          created.hasValue &&
          !created.terminated &&
          created.observers.has(onEvent)
        ) {
          onEvent({ value: staleSnapshot });
        }
      });
    }

    return this.#disposerFor(created, onEvent);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopPluginListener();
    this.#stopIdentity?.();
    this.#identity = null;
    this.#reset();
    this.#onReset.clear();
    for (const entry of [...this.#active.values(), ...this.#detached]) {
      entry.terminated = true;
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
      try {
        entry.stopUpstream();
      } catch {
        // Ignore cleanup errors during disconnect.
      }
    }
    this.#active.clear();
    this.#detached.clear();
    this.#idleOrder.length = 0;
    this.#staleValues.clear();
  }

  #disposerFor(entry: ActiveEntry, observer: Observer): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.observers.delete(observer);
      if (entry.observers.size > 0 || entry.terminated) return;
      if (this.#disposed || this.#active.get(entry.key) !== entry) {
        this.#teardown(entry);
        return;
      }
      this.#markIdle(entry);
    };
  }

  #markIdle(entry: ActiveEntry): void {
    this.#removeIdleOrder(entry.key);
    this.#idleOrder.push(entry.key);
    entry.idleTimer = setTimeout(() => {
      this.#evictIdle(entry.key);
    }, IDLE_KEEPALIVE_MS);
    while (this.#idleOrder.length > MAX_IDLE_SUBSCRIPTIONS) {
      const oldest = this.#idleOrder[0];
      if (!oldest) break;
      this.#evictIdle(oldest);
    }
  }

  #cancelIdle(entry: ActiveEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.#active.get(entry.key) === entry) this.#removeIdleOrder(entry.key);
  }

  #removeIdleOrder(key: string): void {
    const idx = this.#idleOrder.indexOf(key);
    if (idx !== -1) this.#idleOrder.splice(idx, 1);
  }

  #evictIdle(key: string): void {
    this.#removeIdleOrder(key);
    const entry = this.#active.get(key);
    if (!entry || entry.observers.size > 0) return;
    this.#teardown(entry);
  }

  #teardown(entry: ActiveEntry): void {
    entry.terminated = true;
    this.#detached.delete(entry);
    this.#cancelIdle(entry);
    if (this.#active.get(entry.key) === entry) {
      this.#active.delete(entry.key);
    }
    try {
      entry.stopUpstream();
    } catch {
      // Ignore cleanup errors on closed sockets.
    }
  }

  #rememberStale(key: string, value: JsonValue): void {
    this.#staleValues.delete(key);
    this.#staleValues.set(key, value);
    if (this.#staleValues.size > MAX_STALE_VALUES) {
      const oldest = this.#staleValues.keys().next().value;
      if (oldest !== undefined) this.#staleValues.delete(oldest);
    }
  }
}
