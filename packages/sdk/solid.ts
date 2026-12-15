/** Optional Solid integration lives outside portable src, so backend bundles and
 * their checked ES2022-only type graph never depend on a UI runtime.
 * Hooks read through one window-wide QueryCache: readers of the same key share
 * a subscription, and a key is the identity, build, function, arguments and target. */
import {
  createComponent,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  useContext,
  type Accessor,
  type ContextProviderComponent,
} from "solid-js";
import type { FunctionReference } from "./src/api";
import type { TokamaqClient } from "./src/client";
import { authCaller } from "./src/auth";
import type { ActionTarget, AuthContext, Device, MachineId, User } from "./src/functions";
import type { ActionSignal } from "./src/host";
import { clientRouter, QueryCache, type OptimisticUpdate, type QuerySnapshot } from "./src/query-cache";
import type { Placement } from "./src/typed-schema";
import type { PublicationState } from "./src/published";
import type { Visibility } from "./src/visibility";

export {
  clientRouter,
  QueryCache,
  RouteUnavailable,
  type QueryCacheOptions,
  type QueryIdentity,
  type QueryRouter,
  type Route,
  type RouteChange,
  type RouteRequest,
  type RoutedEvent,
} from "./src/query-cache";

export interface QueryState<T> {
  data: Accessor<T | undefined>;
  loading: Accessor<boolean>;
  error: Accessor<Error | undefined>;
}

type Reference<K extends "query" | "mutation" | "action", A, R, P extends Placement> = FunctionReference<
  K,
  A,
  R,
  Visibility,
  string,
  P
>;
type MaybeAccessor<T> = T | Accessor<T>;
type NoArguments<A> = {} extends A ? unknown : never;
type CallArguments<A> = {} extends A ? [args?: A] : [args: A];

/** A Runner reference may choose its machine. A server reference never takes one. */
export type TargetOptions<P extends Placement> = [P] extends ["runner"]
  ? { readonly on?: MaybeAccessor<MachineId | "caller" | undefined> }
  : { readonly on?: never };
/** Actions declared before placement keep today's `on`, including `"server"`. */
export type ActionTargetOptions<P extends Placement> = [P] extends ["runner"]
  ? TargetOptions<P>
  : [Placement] extends [P]
    ? { readonly on?: MaybeAccessor<ActionTarget | undefined> }
    : { readonly on?: never };
type QueryParameters<A, P extends Placement> = {} extends A
  ? [options?: TargetOptions<P>] | [args: Accessor<A>, options?: TargetOptions<P>]
  : [args: Accessor<A>, options?: TargetOptions<P>];

/** `result()` is the last value for this exact query; the fields are reactive. */
export type QueryResult<T> = Accessor<T | undefined> & {
  /** The first answer is pending and there is no usable value. */
  readonly loading: boolean;
  /** A refresh is running while a previous answer is shown. */
  readonly refreshing: boolean;
  /** The value has not been confirmed for the current connection. */
  readonly stale: boolean;
  /** This window produced the value and the workspace has not caught up. */
  readonly unsynced: boolean;
  /** Delivery of a published result. Ordinary queries have no publication status. */
  readonly publication: PublicationState | undefined;
  readonly error: Error | undefined;
};

/** The projection an optimistic callback edits. Keep the callback pure: it can run again. */
export interface OptimisticCache {
  get<A, R>(
    reference: FunctionReference<"query", A, R>,
    args?: NoInfer<A>,
    options?: { on?: ActionTarget },
  ): R | undefined;
  update<A, R>(reference: FunctionReference<"query", A, R> & NoArguments<A>, updater: (value: R) => R): void;
  update<A, R>(
    reference: FunctionReference<"query", A, R>,
    args: NoInfer<A>,
    updater: (value: R) => R,
    options?: { on?: ActionTarget },
  ): void;
}

export interface Mutation<A, R> {
  /** Resolves after commit. A failure rejects and is also kept in `error`. */
  (...args: CallArguments<A>): Promise<R>;
  /** Show a predicted result until the write is confirmed or refused. */
  optimistic(update: (cache: OptimisticCache, args: A) => void): Mutation<A, R>;
  readonly pending: boolean;
  readonly error: Error | undefined;
}

export interface Action<A, R> {
  (...args: [...CallArguments<A>, options?: { signal?: ActionSignal }]): Promise<R>;
  readonly pending: boolean;
}

/** The shell may supply one cache for every view; otherwise each client gets its own. */
export const QueryCacheContext = createContext<QueryCache | null>(null);
const clientCaches = new WeakMap<TokamaqClient, QueryCache>();

export function useQueryCache(): QueryCache {
  const provided = useContext(QueryCacheContext);
  if (provided) return provided;
  const client = useClient();
  let cache = clientCaches.get(client);
  if (!cache) clientCaches.set(client, (cache = new QueryCache(clientRouter(client))));
  return cache;
}

const failure = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
const target = (options: { readonly on?: unknown } | undefined) => {
  const on = options?.on;
  return (typeof on === "function" ? on() : on) as ActionTarget | undefined;
};

/** @deprecated Pass the reference first; the window supplies its client. */
export function useQuery<A, R>(
  client: TokamaqClient,
  reference: FunctionReference<"query", A, R>,
  args: Accessor<NoInfer<A>>,
): QueryState<R>;
export function useQuery<A, R, P extends Placement>(
  reference: Reference<"query", A, R, P>,
  ...rest: QueryParameters<A, P>
): QueryResult<R>;
export function useQuery(first: unknown, ...rest: unknown[]): unknown {
  // A reference is a frozen object or a lazy path, neither with a callable `subscribe`.
  if (typeof (first as { subscribe?: unknown } | null)?.subscribe === "function")
    return useClientQuery(first as TokamaqClient, rest[0] as never, rest[1] as Accessor<never>);
  const reference = first as FunctionReference<"query", unknown, unknown>;
  const args = typeof rest[0] === "function" ? (rest[0] as Accessor<unknown>) : undefined;
  const options = (args ? rest[1] : rest[0]) as { readonly on?: unknown } | undefined;
  const cache = useQueryCache();

  const [routes, setRoutes] = createSignal(0, { ownedWrite: true });
  onCleanup(cache.watch(() => setRoutes((count) => count + 1)));
  const [held, setHeld] = createSignal<QuerySnapshot | undefined>(undefined, { ownedWrite: true });

  type Input = { args: unknown; on: ActionTarget | undefined; key?: string; error?: Error };
  const input = createMemo<Input>(
    () => {
      routes();
      const current: Input = { args: args ? args() : {}, on: target(options) };
      try {
        current.key = cache.key(reference, current.args, current.on);
      } catch (cause) {
        current.error = failure(cause);
      }
      return current;
    },
    // Equal arguments in a new object keep the subscription they already have.
    { equals: (a, b) => a.key === b.key && a.error?.message === b.error?.message },
  );

  createEffect(input, (current) => {
    if (current.key === undefined) return;
    let lease;
    try {
      lease = cache.acquire(reference, current.args, current.on);
    } catch {
      return; // The next route change resolves the key again.
    }
    setHeld(lease.snapshot());
    const stop = lease.listen(() => setHeld(lease.snapshot()));
    return () => {
      stop();
      lease.release();
    };
  });

  // Read by key, not from the last subscription: after an argument change the
  // previous query's rows are never returned, even before the effect has run.
  const current = createMemo<QuerySnapshot>(() => {
    const { key, error } = input();
    if (key === undefined)
      return {
        key: "",
        value: undefined,
        loading: false,
        refreshing: false,
        stale: false,
        unsynced: false,
        error,
      };
    const snapshot = held();
    return snapshot?.key === key ? snapshot : cache.peek(key);
  });
  return Object.defineProperties(() => current().value, {
    loading: { get: () => current().loading },
    refreshing: { get: () => current().refreshing },
    stale: { get: () => current().stale },
    unsynced: { get: () => current().unsynced },
    publication: { get: () => current().publication },
    error: { get: () => current().error },
  });
}

export function useMutation<A, R, P extends Placement>(
  reference: Reference<"mutation", A, R, P>,
  options?: TargetOptions<P>,
): Mutation<A, R> {
  const cache = useQueryCache();
  const build = (optimistic: readonly OptimisticUpdate[]): Mutation<A, R> => {
    const [pending, setPending] = createSignal(0, { ownedWrite: true });
    const [error, setError] = createSignal<Error | undefined>(undefined, { ownedWrite: true });
    const call = async (args?: A) => {
      setPending((count) => count + 1);
      setError(undefined);
      try {
        return (await cache.mutate(reference, args ?? {}, target(options), optimistic)) as R;
      } catch (cause) {
        setError(failure(cause));
        throw cause;
      } finally {
        setPending((count) => count - 1);
      }
    };
    return Object.defineProperties(call as unknown as Mutation<A, R>, {
      optimistic: {
        value: (update: (cache: OptimisticCache, args: A) => void) =>
          build([...optimistic, update as unknown as OptimisticUpdate]),
      },
      pending: { get: () => pending() > 0 },
      error: { get: error },
    });
  };
  return build([]);
}

export function useAction<A, R, P extends Placement>(
  reference: Reference<"action", A, R, P>,
  options?: ActionTargetOptions<P>,
): Action<A, R> {
  const cache = useQueryCache();
  const [pending, setPending] = createSignal(0, { ownedWrite: true });
  const call = async (args?: A, call?: { signal?: ActionSignal }) => {
    setPending((count) => count + 1);
    try {
      return (await cache.act(reference, args ?? {}, target(options), call?.signal)) as R;
    } finally {
      setPending((count) => count - 1);
    }
  };
  return Object.defineProperties(call as unknown as Action<A, R>, { pending: { get: () => pending() > 0 } });
}

function useClientQuery<A, R>(
  client: TokamaqClient,
  reference: FunctionReference<"query", A, R>,
  args: Accessor<NoInfer<A>>,
): QueryState<R> {
  const [data, setData] = createSignal<R | undefined>(undefined, { ownedWrite: true });
  const [loading, setLoading] = createSignal(true, { ownedWrite: true });
  const [error, setError] = createSignal<Error | undefined>(undefined, { ownedWrite: true });

  createEffect(args, (input) => {
    let active = true;
    setData(undefined);
    setError(undefined);
    setLoading(true);
    try {
      const stop = client.subscribe(reference, input, (event) => {
        if (!active) return;
        if ("value" in event) {
          setData(() => event.value);
          setError(undefined);
        } else setError(event.error);
        setLoading(false);
      });
      return () => {
        active = false;
        stop();
      };
    } catch (cause) {
      active = false;
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      setLoading(false);
    }
  });
  return { data, loading, error };
}

type LiveCaller = User & { readonly device: Device };
const ConnectedClient = createContext<TokamaqClient | null>(null);
const CallerContext = createContext<() => LiveCaller>();

const ClientProvider: ContextProviderComponent<TokamaqClient> = (props) => {
  const owner = getOwner();
  const client = props.value;
  let caller: LiveCaller | undefined;
  return createComponent(ConnectedClient, {
    value: client,
    get children() {
      return createComponent(CallerContext, {
        // A read in JSX can re-run. Own the subscription above consumers so
        // they share the object and it lives until the provider is disposed.
        value: () => (caller ??= runWithOwner(owner, () => liveCaller(client))),
        get children() {
          return props.children;
        },
      });
    },
  });
};

/** The shell supplies its already-connected client; plugins never own sockets. */
// Copy Solid's context ID and default value so useContext still reads ConnectedClient.
export const ClientContext = Object.assign(ClientProvider, ConnectedClient);
export function useClient(): TokamaqClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("Plugin UI requires the shell client");
  return client;
}

export const auth = Object.freeze({
  /** Get a live user and device. Reading their fields can suspend until loaded. */
  me(): LiveCaller {
    useClient();
    return useContext(CallerContext)();
  },
});

function liveCaller(client: TokamaqClient): LiveCaller {
  const state = useClientQuery(client, authCaller, () => ({}));
  // The subscription updates the memo when identity arrives. Until then,
  // Solid can show a loading fallback without inventing an id or role.
  const pending = new Promise<AuthContext>(() => {});
  const caller = createMemo<AuthContext>(() => {
    const error = state.error();
    if (error) throw error;
    return state.data() ?? pending;
  });
  return Object.freeze({
    get id() {
      return caller().user.id;
    },
    get name() {
      return caller().user.name;
    },
    get role() {
      return caller().user.role;
    },
    device: Object.freeze({
      get id() {
        return caller().device.id;
      },
      get name() {
        return caller().device.name;
      },
    }),
  });
}
