import type { ClientTransport, JsonValue, SubscriptionEvent, WebSocketTransport } from "@tokamaq/sdk";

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
  readonly #inner: WebSocketTransport;
  readonly #active = new Map<string, ActiveEntry>();
  readonly #idleOrder: string[] = [];
  readonly #staleValues = new Map<string, JsonValue>();
  readonly #stopPluginListener: () => void;
  #disposed = false;

  constructor(inner: WebSocketTransport) {
    this.#inner = inner;
    this.#stopPluginListener = inner.onPluginsChanged(() => {
      this.#staleValues.clear();
      // Drop idle warm subscriptions so reloaded plugins re-query cleanly.
      for (const key of [...this.#idleOrder]) {
        this.#evictIdle(key);
      }
    });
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
          if (entry && !entry.terminated && entry.observers.has(onEvent)) {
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
        deliveredSynchronously = true;
        if ("value" in event) {
          created.hasValue = true;
          created.lastValue = event.value;
          created.lastError = undefined;
          this.#rememberStale(key, event.value);
        } else {
          created.lastError = event.error;
          if (event.terminal) {
            created.terminated = true;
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
        if (!deliveredSynchronously && !created.terminated && created.observers.has(onEvent)) {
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
    for (const entry of this.#active.values()) {
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
      try {
        entry.stopUpstream();
      } catch {
        // Ignore cleanup errors during disconnect.
      }
    }
    this.#active.clear();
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
      if (this.#disposed) {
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
    this.#removeIdleOrder(entry.key);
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
