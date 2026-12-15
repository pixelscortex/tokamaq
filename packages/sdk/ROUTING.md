# Client hooks: the routing interface the runtime host supplies

`useQuery`, `useMutation` and `useAction` (`solid.ts`) read and write through one
`QueryCache` (`src/query-cache.ts`). The cache owns sharing, keys, optimistic
projections and the published view. It does not know how a call reaches a
machine. The host tells it through `QueryRouter`.

Function placement and the `on` types come from `PLACEMENT.md`.

## Wiring

```tsx
import { QueryCache, QueryCacheContext, type QueryRouter } from "@tokamaq/sdk/solid";

const cache = new QueryCache(router, { maxRetained: 64 }); // one per window

<ClientContext value={client}>
  <QueryCacheContext value={cache}>{/* plugin views */}</QueryCacheContext>
</ClientContext>;
```

Without `QueryCacheContext`, the hooks build a cache per `TokamaqClient` from
`clientRouter(client)`, so existing shells work unchanged. That router calls
through the client and relies on what the client already does:

| Need                         | Taken from the client                                                             |
| ---------------------------- | --------------------------------------------------------------------------------- |
| Runner target                | `client.subscribe/query/mutation(reference, args, { on })`                        |
| Local Runner                 | `LocalTransport.runner`; without one the query reports `Local Runner unavailable` |
| Published reference          | The client reconciles a `published(...)` reference itself                         |
| Identity or permission reset | `client.cacheEpoch` and `client.onCacheReset`                                      |

The desktop shell supplies the workspace, member, device, plugin build and
authorization generation. Naming this device and omitting `on` share one
subscription. A device or role change clears the cache. A catalog update that
identifies the affected plugins retires their keys and leaves unrelated views
and subscriptions active. A custom transport without an identity API must
stay scoped to one caller and build for its entire lifetime.

## The interface

```ts
interface QueryRouter {
  identity(): { workspace: string; member: string } | null;
  resolve(request: RouteRequest): Route;
  subscribe(route: Route, name: string, args: JsonValue, onEvent: (event: RoutedEvent) => void): () => void;
  mutation(route: Route, name: string, args: JsonValue): Promise<JsonValue>;
  action(route: Route, name: string, args: JsonValue, signal?: ActionSignal): Promise<JsonValue>;
  watch(listener: (change: RouteChange) => void): () => void;
}

interface RouteRequest {
  reference: object; // the reference the plugin passed, for calling through TokamaqClient
  name: string; // wire name, e.g. "code/checkouts:list"
  kind: "query" | "mutation" | "action";
  placement?: "server" | "runner"; // absent on references generated before placement
  on?: "server" | "caller" | MachineId; // what the plugin passed; absent when omitted
}

interface Route {
  target: string; // canonical destination, e.g. "server" or "runner:<machine id>"
  build: string; // build of the plugin serving `name` at that destination
  via: "local" | "relay" | "workspace";
}
```

### `identity()`

The signed-in workspace and member, or `null`. Both are part of every cache
key. While it is `null`, queries report the error `Not signed in` and hold no
value.

### `resolve(request)`

Called on every read of a key, so it must be synchronous, cheap and free of
side effects.

| Request                               | Expected route                                               |
| ------------------------------------- | ------------------------------------------------------------ |
| `placement` absent or `"server"`      | `target: "server"`, `via: "workspace"`                       |
| `"runner"`, `on` absent or `"caller"` | The Runner on this device, `via: "local"`                    |
| `"runner"`, `on: <machine id>`        | That machine; `"local"` if it is this device, else `"relay"` |

- `target` must be the resolved machine, never `"caller"`. Omitting `on` and
  naming this device's own id must give the same `target`, so they share one
  cache entry.
- Throw `RouteUnavailable` when there is no route: a browser with no Runner, an
  unknown machine, a server function given a Runner target. The query reports
  that error. A machine that is known but offline should resolve and then fail
  its subscription with `lost: true`, so the last rows stay visible.
- `build` must change when the plugin is rebuilt at that destination. A result
  from an older build is never shown under a newer one.

### `subscribe(route, name, args, onEvent)`

```ts
type RoutedEvent =
  | { value: JsonValue; unsynced?: boolean; publication?: PublicationState }
  | { error: Error; terminal?: boolean; lost?: boolean };
```

- Deliver the first answer and every later one in order. Delivering
  synchronously inside `subscribe` is allowed.
- `lost: true` means the route failed, not the function: a closed socket, an
  offline machine, a relay timeout. The cache keeps the last value and marks it
  stale.
- An error without `lost` is the function's own answer. The cache **clears the
  value**. This is how lost access to one record reaches the screen, so send
  permission failures this way.
- `terminal: true` means the subscription is gone. The cache subscribes again
  only on `reconnected`, `revoked`, `identity`, or when a new reader arrives.
- The returned function ends the subscription. The cache ignores events after
  it, so the host does not have to fence late replies.

### `mutation(route, name, args)` and `action(...)`

The promise resolves after commit and rejects with the reason.

**Ordering requirement:** every subscription update caused by a mutation must be
delivered before that mutation's promise resolves. The workspace server already
does this. A relayed Runner mutation has to keep it. The cache drops the
optimistic projection when the promise settles; if the confirmed update arrives
later, the row flickers back for a moment.

`via` tells the host whether a network trip is involved. The cache does not
branch on it; plugins decide whether to add `.optimistic(...)`.

### `watch(listener)`

```ts
type RouteChange =
  | { type: "identity" }
  | { type: "revoked"; target?: string; name?: string }
  | { type: "disconnected"; target?: string }
  | { type: "reconnected"; target?: string }
  | { type: "routes" };
```

| Change         | Send it when                                                      | What the cache does                                                                             |
| -------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `identity`     | Sign-out, another member, another workspace or Space              | Clears every value and pending projection before readers run again. Drops retained results.     |
| `revoked`      | Access to a target or function was withdrawn                      | Clears matching values and subscribes again for the current answer.                             |
| `disconnected` | A connection dropped (`target` omitted: all of them)              | Ends matching subscriptions, keeps values, marks them stale.                                    |
| `reconnected`  | The connection is usable again                                    | Subscribes again. `refreshing` is true; the value is replaced only when the new answer arrives. |
| `routes`       | `resolve` may answer differently: Runner attached, plugin rebuilt | Readers resolve again. A changed key releases the old subscription and starts a new one.        |

Update the value `identity()` returns **before** sending `identity`. Every
change also makes readers resolve again, so `routes` is only needed when none of
the others applies.

## Published results

`published(local, shared)` produces one reference. `TokamaqClient` reconciles
the two reads before notifying the cache. A raw shared query and a published
reference are different cache keys even when they use the same arguments.

- The workspace query returns `{ key, version, value, producer? }` or `null`.
  It authorizes the attempt. Include the producer device ID only for a caller
  allowed to read that device's preview.
- The Runner query adds `writer`, the ID of the actual published row. A
  separate private draft may hold the complete text. The Runner uses the
  synced row ID to check for durable rejection, including after a restart.
- For the same key and producer, a newer local result appears immediately.
  The cache reports `publication: "pending"` and `unsynced: true`. The workspace
  takes over at an equal or newer **visible** version, reporting `"accepted"`.
  An acknowledgement alone does not change the view.
- On `publicationRejected`, the client restores the authorized shared value,
  reports `"rejected"` and fences late local events for that attempt. On
  revocation or a different attempt, it drops the old preview. A private
  preview is never retained after the last reader releases it.

## Connection lifetime

During an active direct Runner action, the desktop keeps local IPC and the
window mounted for up to 45 seconds of workspace socket loss. It checks the
same member, device, role and plugin catalog on the replacement connection
before restoring live subscriptions. Sign-out, mismatched credentials or a
different catalog retire the session. Pending actions and mutations are never
replayed. Delivery of opted-in rows has its own durable Runner outbox.

The query cache itself is in memory. It does not provide offline workspace
queries, a local copy of all shared data, or automatic call retries.
