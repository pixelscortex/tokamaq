import type {
  ActionSignal,
  AuthContext,
  ClientTransport,
  JsonValue,
  LocalTransport,
  SubscriptionEvent,
} from "@tokamaq/sdk";
import { WORKER_CAPACITY } from "../../sdk/src/worker-limits";

/** Connecting to the local Runner failed before any call was admitted. */
export class RunnerUnavailable extends Error {}

/** Issued by the signed-in workspace for one attached Runner. Never derived
 * from a machine id, a cached plugin result, or a caller-supplied path. */
export interface RunnerBinding {
  auth: AuthContext;
  plugin: string;
  build: string | null;
  actions: string[];
  proof: string;
}

export type OpenRunnerDatabase = (
  workspace: string,
  binding: RunnerBinding,
  disconnected: () => void,
) => Promise<ClientTransport & { close(): void }>;

type Bound = Awaited<ReturnType<OpenRunnerDatabase>>;
type Runner = NonNullable<LocalTransport["runner"]>;
type Slot = {
  grant?: Promise<RunnerBinding>;
  admitted?: boolean;
  opening?: Promise<Bound>;
  connection?: Bound;
};

function pluginOf(name: string) {
  const slash = name.indexOf("/");
  if (slash < 1) throw new Error("Expected a plugin-qualified Runner function");
  return name.slice(0, slash);
}

/** Session-owned. One grant and at most one DB socket per plugin, shared by
 * queries, mutations, subscriptions and the direct action dispatch path. */
export class RunnerRoutes implements Runner {
  private readonly slots = new Map<string, Slot>();
  private closed = false;

  constructor(
    private readonly workspace: string | undefined,
    private readonly open: OpenRunnerDatabase | undefined,
    private readonly authorize: (plugin: string) => Promise<JsonValue>,
    private readonly invoke: (
      name: string,
      args: JsonValue,
      binding: RunnerBinding,
      depth: number,
      thread: string | null,
      current: () => boolean,
      signal?: ActionSignal,
    ) => Promise<JsonValue>,
    private readonly retire: (plugin: string) => void,
  ) {}

  private slot(plugin: string): Slot {
    if (this.closed) throw new Error("Local Runner session closed");
    const active = this.slots.get(plugin);
    if (active) return active;
    if (this.slots.size >= WORKER_CAPACITY) throw new Error("Runner binding capacity exceeded");
    const slot: Slot = {};
    this.slots.set(plugin, slot);
    return slot;
  }

  private grant(plugin: string, slot: Slot): Promise<RunnerBinding> {
    if (slot.grant) return slot.grant;
    const grant: Promise<RunnerBinding> = this.authorize(plugin).then((value) => {
      if (this.slots.get(plugin) !== slot) throw new Error("Runner binding retired");
      if (slot.grant !== grant) return this.grant(plugin, slot);
      const binding = value as unknown as RunnerBinding;
      if (
        !binding ||
        binding.plugin !== plugin ||
        !binding.auth?.user?.id ||
        !binding.auth?.device?.id ||
        typeof binding.proof !== "string" ||
        !Array.isArray(binding.actions)
      )
        throw new Error("Invalid Runner binding");
      return binding;
    });
    slot.grant = grant;
    void grant.catch(() => {
      if (slot.grant !== grant) return;
      slot.grant = undefined;
      if (!slot.admitted && !slot.connection) this.release(plugin, slot);
    });
    return grant;
  }

  private async database(name: string): Promise<Bound> {
    const plugin = pluginOf(name);
    const slot = this.slot(plugin);
    if (!slot.opening) {
      slot.opening = this.grant(plugin, slot).then(async (binding) => {
        if (!binding.build || !this.workspace || !this.open) throw new Error("Runner database unavailable");
        const client = await this.open(this.workspace, binding, () => this.release(plugin, slot));
        if (this.slots.get(plugin) !== slot) {
          client.close();
          throw new Error("Runner binding retired");
        }
        return (slot.connection = client);
      });
      void slot.opening.catch(() => {
        slot.opening = undefined;
        slot.grant = undefined;
        if (!slot.admitted) this.release(plugin, slot);
      });
    }
    return slot.opening;
  }

  async device(name: string) {
    const plugin = pluginOf(name);
    return (await this.grant(plugin, this.slot(plugin))).auth.device.id;
  }

  async query(name: string, args: JsonValue) {
    return (await this.database(name)).query(name, args);
  }

  async mutation(name: string, args: JsonValue) {
    return (await this.database(name)).mutation(name, args);
  }

  async action(
    name: string,
    args: JsonValue,
    signal?: ActionSignal,
    parent?: { depth: number; thread: string | null },
  ) {
    if (signal?.aborted) throw new Error("Action cancelled");
    // The native caller supplies ancestry. Preserve the same maximum as worker::MAX_CALL_DEPTH.
    const depth = parent ? parent.depth + 1 : 0;
    if (!Number.isSafeInteger(depth) || depth < 0 || depth > 15)
      throw new Error("Runner action depth exceeded");
    const plugin = pluginOf(name);
    const slot = this.slot(plugin);
    try {
      const binding = await this.grant(plugin, slot);
      if (!binding.actions.includes(name))
        throw new Error("Runner action is not authorized for direct dispatch");
      if (this.slots.get(plugin) !== slot) throw new Error("Runner binding retired");
      slot.admitted = true;
      return await this.invoke(
        name,
        args,
        binding,
        depth,
        parent?.thread ?? null,
        () => this.slots.get(plugin) === slot,
        signal,
      );
    } catch (error) {
      if (error instanceof RunnerUnavailable) {
        this.release(plugin, slot);
        return { failed: true, kind: "noMachine", data: null };
      }
      throw error;
    }
  }

  subscribe(name: string, args: JsonValue, emit: (event: SubscriptionEvent<JsonValue>) => void) {
    let active = true;
    let stop: (() => void) | undefined;
    void this.database(name)
      .then((db) => {
        if (!active) return;
        stop = db.subscribe(name, args, (event) => {
          if (active) emit(event);
        });
      })
      .catch((cause) => {
        if (active)
          emit({ error: cause instanceof Error ? cause : new Error(String(cause)), terminal: true });
      });
    return () => {
      active = false;
      stop?.();
    };
  }

  release(plugin: string, expected?: Slot) {
    const slot = this.slots.get(plugin);
    if (!slot || (expected && slot !== expected)) return;
    this.slots.delete(plugin);
    slot.connection?.close();
    this.retire(plugin);
  }

  /** Reconciliation may discover IDs omitted by a paged notice. Only retire
   * bindings that precede the catalog read, never their replacements. */
  captureRetirements() {
    const previous = new Map(this.slots);
    return (plugin: string) => {
      const slot = previous.get(plugin);
      if (slot) this.release(plugin, slot);
    };
  }

  /** Existing sockets are authorized for their build. A new socket must
   * present the proof issued after the latest catalog change. */
  catalogChanged(plugins: readonly string[]) {
    const changed = new Set(plugins);
    for (const [id, slot] of this.slots) {
      if (changed.has(id)) this.release(id, slot);
      else slot.grant = undefined;
    }
  }

  reset() {
    for (const id of this.slots.keys()) this.release(id);
  }

  close() {
    this.closed = true;
    this.reset();
  }
}
