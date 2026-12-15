import type { ClientTransport, LocalTransport, SubscriptionEvent } from "./client";
import type { JsonValue } from "./values";
import { functionKind, functionName, functionPlacement, type FunctionReference } from "./api";

/** Both readers describe a single *authorized attempt*, not a whole thread. */
export interface PublishedValue<T> {
  readonly key: string;
  readonly version: number;
  readonly producer?: string;
  readonly value: T;
}

/** The durable publication fence belongs to a sync row, not to the view key.
 * A draft may live in a different, private table. Never send this ID to other windows. */
export interface LocalPublishedValue<T> extends PublishedValue<T> {
  readonly writer: string;
}

export type PublicationState = "pending" | "accepted" | "rejected";

type Reader<A, T, O extends string, P extends "runner" | "server"> = FunctionReference<
  "query",
  A,
  (P extends "runner" ? LocalPublishedValue<T> : PublishedValue<T>) | null,
  "public",
  O,
  P
>;

/** Bind a Runner's read to a separately authorized workspace read.
 * The transport owns observation and reconciliation; neither query calls the other.
 */
export function published<A, T, O extends string, B extends NoInfer<A>>(
  local: Reader<A, T, O, "runner">,
  shared: Reader<B, NoInfer<T>, NoInfer<O>, "server"> & ([A] extends [B] ? unknown : never),
): FunctionReference<"query", A, T | null, "public", O, "server"> & { readonly localQuery: string } {
  const localQuery = local[functionName];
  const owner = localQuery.split("/", 1)[0];
  if (
    !owner ||
    !localQuery.includes("/") ||
    !shared[functionName].startsWith(owner + "/") ||
    local[functionKind] !== "query" ||
    shared[functionKind] !== "query" ||
    local[functionPlacement] !== "runner" ||
    shared[functionPlacement] !== "server"
  ) {
    throw new Error("published() requires a Runner query and a server query from the same plugin");
  }
  // The result type is carried only at compile time. The transport unwraps the
  // chosen version before returning it to the caller.
  return Object.freeze({ ...shared, localQuery }) as unknown as FunctionReference<
    "query",
    A,
    T | null,
    "public",
    O,
    "server"
  > & { readonly localQuery: string };
}

type Version = { key: string; version: number; value: JsonValue; producer?: string; writer?: string };

function publicationRejected(error: unknown) {
  return error instanceof Error && error.message === "publicationRejected";
}

function envelope(value: JsonValue, local = false): Version | null {
  if (value === null) return null;
  if (
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.key !== "string" ||
    !value.key ||
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    value.version < 0 ||
    (local && (typeof value.writer !== "string" || !value.writer)) ||
    (value.producer !== undefined && typeof value.producer !== "string") ||
    !Object.hasOwn(value, "value")
  )
    throw new Error("Invalid published query result");
  return value as Version;
}

export async function readPublication(
  value: JsonValue,
  runner: LocalTransport["runner"],
  name: string,
  args: JsonValue,
): Promise<JsonValue> {
  const saved = envelope(value);
  if (!saved) return null;
  if (!runner || !saved.producer || (await runner.device(name)) !== saved.producer) return saved.value;
  try {
    const current = envelope(await runner.query(name, args), true);
    if (
      current?.key === saved.key &&
      (!current.producer || current.producer === saved.producer) &&
      current.version > saved.version
    )
      return current.value;
  } catch (error) {
    if (!publicationRejected(error)) throw error;
  }
  return saved.value;
}

/** The workspace names the permitted attempt and writer. Only that device can
 * overlay its own newer local result. Delivery acknowledgements never choose
 * what to paint: a shared subscription may still be one transaction behind. */
export function observePublication(
  workspace: ClientTransport,
  runner: LocalTransport["runner"],
  name: string,
  localName: string,
  args: JsonValue,
  emit: (event: SubscriptionEvent<JsonValue>) => void,
): () => void {
  let generation = 0;
  let saved: Version | null = null;
  let visible: Version | null = null;
  let pending = false;
  let rejected = false;
  let writer: string | undefined;
  let stopLocal: (() => void) | undefined;
  const reset = () => {
    generation++;
    stopLocal?.();
    stopLocal = undefined;
    visible = saved = null;
    pending = false;
    rejected = false;
    writer = undefined;
  };
  const restore = (refused: boolean) => {
    if (!saved) return;
    if (refused) {
      rejected = true;
      generation++;
      stopLocal?.();
      stopLocal = undefined;
    }
    visible = saved;
    pending = false;
    emit({ value: saved.value, unsynced: false, publication: rejected ? "rejected" : "accepted" });
  };
  const accept = (next: Version, local = false) => {
    if (
      visible &&
      (next.version < visible.version || (next.version === visible.version && (local || !pending)))
    )
      return;
    visible = next;
    pending = local;
    emit({
      value: next.value,
      unsynced: pending,
      publication: rejected ? "rejected" : local ? "pending" : "accepted",
    });
  };
  const follow = async (target: NonNullable<typeof runner>, producer: string) => {
    const current = generation;
    try {
      if ((await target.device(localName)) !== producer || current !== generation) return;
      const release = target.subscribe(localName, args, (event) => {
        if (current !== generation || !saved) return;
        if ("error" in event) {
          // A lost local grant must not keep private pending output on screen.
          restore(publicationRejected(event.error));
          return;
        }
        let next;
        try {
          next = envelope(event.value, true);
        } catch (error) {
          emit({ error: asError(error) });
          return;
        }
        // The producer can delete its temporary draft as soon as the server
        // commits. The matching workspace subscription may still be in flight.
        // Only a rejection, lost grant or authoritative workspace change fences it.
        if (!next) return;
        if (next.key !== saved.key || (next.producer && next.producer !== producer)) return;
        writer ??= next.writer;
        if (next.writer === writer) accept(next, true);
      });
      if (current !== generation) release();
      else stopLocal = release;
    } catch (error) {
      // The authorized workspace result remains usable without local IPC.
      if (current === generation && publicationRejected(error)) restore(true);
    }
  };
  const observe = workspace.subscribeFresh ?? workspace.subscribe;
  const stop = observe.call(workspace, name, args, (event) => {
    if ("error" in event) {
      reset();
      emit({ value: null });
      emit(event);
      return;
    }
    let next;
    try {
      next = envelope(event.value);
    } catch (error) {
      reset();
      emit({ value: null });
      emit({ error: asError(error) });
      return;
    }
    if (!next) {
      reset();
      emit({ value: null });
      return;
    }
    const changed = next.key !== saved?.key || next.producer !== saved.producer;
    if (changed) reset();
    if (saved && saved.version > next.version) return;
    saved = next;
    if (changed && runner && next.producer) void follow(runner, next.producer);
    accept(next);
  });
  return () => {
    reset();
    stop();
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
