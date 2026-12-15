import { LOCAL_RELOAD_GRACE_MS } from "../../sdk/src/protocol";
import { RemoteFunctionError } from "../../sdk/src/call-error";
import {
  authCaller,
  fail,
  type ActionOptions,
  type ActionTarget,
  functionName,
  LocalReloadTimeout,
  type ActionSignal,
  type ClientTransport,
  type JsonValue,
  type LocalTransport,
} from "@tokamaq/sdk";
import { declaresAccessTo } from "../../sdk/src/plugin";
import { WORKER_CAPACITY, WORKER_FRAME_BYTES } from "../../sdk/src/worker-limits";
import { RunnerRoutes, RunnerUnavailable, type OpenRunnerDatabase, type RunnerBinding } from "./local-db";
export { RunnerUnavailable } from "./local-db";

/** How many not-found plugin ids are remembered before the memory is cleared. */
const RECHECK_CAPACITY = 64;

function unavailable(capability: "serverContracts" | "privateFunctions"): never {
  throw new RemoteFunctionError({
    message: `The window Runner cannot use ${capability} through a public workspace session`,
    plugin: "",
    hook: "",
    stage: "runner",
    kind: "runnerCapabilityUnavailable",
    data: capability,
  });
}

export type LocalArtifact = {
  id: string;
  entryHash: string;
  codeHash: string;
};

type RunnerContractRoute =
  | { plugin: string; incompatible: true }
  | {
      plugin: string;
      owner: string;
      own: boolean;
      registration: string;
      build: string;
      unavailable?: string;
    };

type Manifest = {
  plugin: {
    id: string;
    depends?: Readonly<Record<string, string>>;
    optional?: Readonly<Record<string, string>>;
  };
  entries: { local?: { entry: string; code: string } };
  hashes: Readonly<Record<string, string>>;
  publicFunctions?: readonly string[];
  contracts?: readonly {
    name: string;
    on: "caller" | "server";
    declarationHash: string;
    dataMethods?: unknown;
  }[];
  runnerContractRoutes?: Readonly<Record<string, readonly RunnerContractRoute[]>>;
};

export type LaunchLocalWorker = (
  artifact: LocalArtifact,
  receive: (message: JsonValue) => void,
  closed: (reason: string) => void,
  workspace?: string,
  binding?: RunnerBinding,
) => Promise<{
  pointPlans?: boolean;
  send(message: JsonValue): Promise<void>;
  close(): Promise<void>;
  route(id: number, artifact: LocalArtifact): Promise<void>;
  retire(artifact: LocalArtifact): Promise<void>;
}>;

type Continuation = { depth: number; thread: string | null; hookScope?: number; proof?: string | null };
type WindowInvocation = {
  destination: "callerWindowRunner";
  requestId?: number;
  note: Continuation;
  artifact: LocalArtifact;
  ownsHookScope?: boolean;
  hooks?: JsonValue & {
    artifacts: Record<string, LocalArtifact>;
    points?: Record<string, { hooks: { owner: string; name: string; before: boolean }[] }>;
  };
};
type WindowDispatch = { destination: "result"; value: JsonValue } | WindowInvocation;
type WorkerCallContext = {
  continuation?: Continuation;
  signal?: ActionSignal;
};
type ServerConnection = ClientTransport & {
  dispatchWindowAction?(
    name: string,
    args: JsonValue,
    on?: ActionTarget,
    signal?: ActionSignal,
  ): Promise<JsonValue>;
  finishWindowAction?(id: number): void;
  continueLocalCall?(
    kind: "query" | "mutation" | "action",
    name: string,
    args: JsonValue,
    parent: Continuation,
    on?: ActionTarget,
    window?: boolean,
    signal?: ActionSignal,
  ): Promise<JsonValue>;
  readonly serverAddress?: string;
  hookStage?(scope: number, done?: boolean): Promise<JsonValue>;
  plugins(): Promise<JsonValue>;
  onPluginsChanged(callback: (event: { plugins: string[]; catalog: JsonValue }) => void): () => void;
};
type Worker = Awaited<ReturnType<LaunchLocalWorker>>;
type Catalog = {
  plugins: Manifest[];
  functions?: { name: string; kind: string; on?: ActionTarget }[];
};

export class LocalFunctions implements LocalTransport {
  readonly runner: RunnerRoutes;
  get hasActiveRunnerAction() {
    return [...this.direct.values()].some((worker) => worker.active);
  }
  private readonly workers = new Map<string, LocalWorker>();
  private readonly direct = new Map<string, LocalWorker>();
  private readonly draining = new Set<LocalWorker>();
  private readonly unlisten: () => void;
  private generation = 0;
  private catalog: Catalog = { plugins: [] };
  /** The generation `catalog` was read for; -1 before the first read. */
  private loaded = -1;
  /** The catalog read in flight, shared by every call that needs it. */
  private loading?: { generation: number; promise: Promise<void> };
  private authRead?: Promise<JsonValue>;
  private closed = false;
  /**
   * Plugins looked up and not found, with the generation the catalog was
   * read again for. One extra read per plugin and generation, so a caller
   * asking for a plugin that truly has no caller actions cannot flood the
   * connection with catalog pages.
   */
  private readonly rechecked = new Map<string, number>();

  constructor(
    private readonly server: ServerConnection,
    private readonly launch: LaunchLocalWorker,
    private readonly workspace?: string,
    // A desktop attached to a shared server can wait instead of executing its window fallback.
    private readonly waitForConnectedRunner?: () => Promise<boolean>,
    openDatabase?: OpenRunnerDatabase,
  ) {
    this.runner = new RunnerRoutes(
      workspace,
      openDatabase,
      async (plugin) => {
        if (this.waitForConnectedRunner && !(await this.waitForConnectedRunner()))
          throw new RunnerUnavailable("The local Runner is not attached to this workspace");
        return server.query("tokamaq:runnerBinding", { plugin });
      },
      async (name, args, binding, depth, thread, current, signal) => {
        await this.ensureCatalog();
        if (!current()) throw new Error("Runner binding retired");
        const manifest = this.catalog.plugins.find((item) => item.plugin.id === binding.plugin);
        const artifact = manifest && localArtifact(manifest);
        if (!artifact) throw new RunnerUnavailable("No matching local action build");
        return this.invoke(
          name,
          args,
          signal,
          {
            destination: "callerWindowRunner",
            artifact,
            note: { depth, thread },
          },
          binding,
        );
      },
      (plugin) => {
        const worker = this.direct.get(plugin);
        this.direct.delete(plugin);
        void worker?.close("Runner binding retired");
      },
    );
    this.unlisten = server.onPluginsChanged((event) => {
      const generation = ++this.generation;
      if (event?.plugins) this.runner.catalogChanged(event.plugins);
      else this.runner.reset();
      // Catalog notifications may be paged and omit plugin IDs. Reconcile
      // against the complete catalog; a later reload supersedes this read.
      void this.loadCatalog(generation).catch(() => {});
    });
  }

  async action(
    name: string,
    args: JsonValue,
    options?: ActionOptions & { signal?: ActionSignal },
  ): Promise<JsonValue> {
    if (options?.signal?.aborted) throw new Error("Action cancelled");
    if (!this.server.dispatchWindowAction) {
      if (!this.server.action) throw new Error("Transport does not support actions");
      return this.server.action(name, args, options?.on, options?.signal);
    }
    const result = await this.server.dispatchWindowAction(name, args, options?.on, options?.signal);
    const dispatch = result as WindowDispatch;
    if (dispatch.destination !== "callerWindowRunner" || !this.waitForConnectedRunner) {
      return this.finishAction(name, args, result, options?.signal);
    }

    // The fallback response is only a plan. No plugin code has run, so it is
    // safe to release it and ask the server to route again after registration.
    let connected: boolean;
    try {
      connected = await this.waitForConnectedRunner();
    } catch (error) {
      this.releaseWindowAction(dispatch);
      throw error;
    }
    if (!connected) return this.finishAction(name, args, result, options?.signal);
    this.releaseWindowAction(dispatch);
    if (options?.signal?.aborted) throw new Error("Action cancelled");
    if (!this.server.action) throw new Error("Transport does not support actions");
    return this.server.action(name, args, options?.on, options?.signal);
  }

  private async finishAction(name: string, args: JsonValue, result: JsonValue, signal?: ActionSignal) {
    const dispatch = result as WindowDispatch;
    if (dispatch.destination === "result") return dispatch.value;
    if (dispatch.destination !== "callerWindowRunner") throw new Error("Invalid action destination");

    try {
      return await this.invoke(name, args, signal, dispatch);
    } catch (error) {
      if (error instanceof RunnerUnavailable) return fail("noMachine", null);
      throw error;
    } finally {
      this.releaseWindowAction(dispatch);
    }
  }

  private releaseWindowAction(dispatch: WindowInvocation) {
    if (dispatch.requestId !== undefined && this.server.finishWindowAction)
      this.server.finishWindowAction(dispatch.requestId);
    else if (dispatch.ownsHookScope && dispatch.note.hookScope !== undefined)
      void this.server.hookStage?.(dispatch.note.hookScope, true).catch(() => {});
  }

  private async ensureCatalog() {
    while (!this.closed && this.loaded !== this.generation) {
      await this.loadCatalog(this.generation);
    }
    if (this.closed) throw new Error("Caller actions closed");
  }

  private async invoke(
    name: string,
    args: JsonValue,
    signal: ActionSignal | undefined,
    action: WindowInvocation,
    binding?: RunnerBinding,
  ): Promise<JsonValue> {
    if (!action) throw new Error('local() was removed: rebuild the plugin with action({ on: "caller" })');

    const slash = name.indexOf("/");
    if (slash < 1) throw new Error("Expected a plugin-qualified caller action");
    if (signal?.aborted) throw new Error("Caller action cancelled");
    const id = name.slice(0, slash);
    // Read the catalog once per plugin generation, not once per call: a window
    // making many local calls at once (one per message of a long thread) would
    // otherwise flood its connection with catalog pages and be disconnected.
    if (!binding) await this.ensureCatalog();
    const manifest = this.catalog.plugins.find((entry) => entry.plugin.id === id);
    const artifact = manifest && localArtifact(manifest);
    if (!artifact || !sameArtifact(artifact, action.artifact)) {
      if (binding) throw new RunnerUnavailable("Local action build changed");
      // The caller may know about this plugin before this catalog does: an
      // install or reload answers its request before the "plugins changed"
      // notice reaches this connection. Read the catalog once more before
      // saying the plugin has nothing to run.
      if (this.rechecked.get(id) !== this.generation) {
        if (this.rechecked.size >= RECHECK_CAPACITY) this.rechecked.clear();
        this.rechecked.set(id, ++this.generation);
        return this.invoke(name, args, signal, action);
      }
      return fail("noMachine", null);
    }
    // Never reuse a v1 socket for a v2 direct call. The native side authenticates
    // an entire connection against one member and one build at startup.
    const workers = binding ? this.direct : this.workers;
    let worker = workers.get(id);
    if (worker && !sameArtifact(worker.artifact, artifact)) {
      void worker.close("Local plugin generation retired");
      worker = undefined;
    }
    if (!worker) {
      if (this.workers.size + this.direct.size >= WORKER_CAPACITY)
        throw new Error("Plugin process limit reached");
      const current = new LocalWorker(
        this.launch,
        artifact,
        this.workspace,
        () => this.catalog,
        (catalog, caller, operation, payload, context) =>
          this.serverCall(catalog, caller ?? id, operation, payload, context, binding),
        async (catalog, caller, key, allow, worker) => {
          await this.ensureCatalog();
          return this.contractProviders(catalog, caller ?? id, worker ?? id, key, allow);
        },
        () => {
          if (workers.get(id) === current) {
            workers.delete(id);
            if (binding) this.runner.release(id);
          }
          this.draining.delete(current);
        },
        binding,
      );
      workers.set(id, current);
      worker = current;
    }
    return worker.invoke(name.slice(slash + 1), args, signal, action);
  }

  private loadCatalog(generation: number) {
    if (this.loading?.generation === generation) return this.loading.promise;
    const promise = this.refresh(generation);
    this.loading = { generation, promise };
    void promise.catch(() => {
      if (this.loading?.promise === promise) this.loading = undefined;
    });
    return promise;
  }

  private async refresh(generation: number) {
    const retirePrevious = this.runner.captureRetirements();
    const catalog = (await this.server.plugins()) as unknown as Catalog;
    const { plugins } = catalog;
    const workers = [...this.workers.values()];
    // Both legacy and direct sockets can hold leases on routed providers.
    const holders = [...workers, ...this.direct.values()];
    // Retire only after the process connection is ready to receive the frame.
    await Promise.allSettled(holders.map((worker) => worker.ready));
    if (this.closed || generation !== this.generation) return;
    const previous = this.catalog;
    this.catalog = catalog;
    const artifacts = new Map(plugins.map((manifest) => [manifest.plugin.id, localArtifact(manifest)]));
    const next = new Map(plugins.map((manifest) => [manifest.plugin.id, manifest]));
    for (const old of previous.plugins) {
      const current = next.get(old.plugin.id);
      // A bounded notice may omit changed IDs. Check the actual manifest
      // and artifact hashes, never the workspace-wide revision or URLs.
      if (
        !current ||
        JSON.stringify([old.plugin, old.hashes]) !== JSON.stringify([current.plugin, current.hashes])
      )
        retirePrevious(old.plugin.id);
    }
    for (const worker of workers) {
      const id = worker.artifact.id;
      if (this.workers.get(id) !== worker) continue;
      const change = worker.catalogChange(artifacts);
      if (change) {
        this.workers.delete(id);
        this.draining.add(worker);
        worker.drain();
      }
    }
    // Routed providers may have been used without opening their own socket.
    // Retire releases those leases; the Runner still holds any admitted call.
    for (const manifest of previous.plugins) {
      const old = localArtifact(manifest);
      if (!old) continue;
      if (!sameArtifact(old, artifacts.get(old.id)))
        for (const worker of holders) void worker.retireArtifact(old).catch(() => {});
    }
    this.loaded = generation;
  }

  private contractProviders(
    catalog: Catalog,
    caller: string,
    worker: string,
    payload: JsonValue,
    allow: (owner: string, name: string, registration: string, artifact: LocalArtifact) => void,
  ): JsonValue {
    const { name, owner } = payload as { name: string; owner?: string };
    if (owner !== undefined && owner !== caller)
      throw new Error("Only the defining plugin can list contract providers");
    const definingPlugin = catalog.plugins.find(({ plugin }) => plugin.id === caller);
    const declaration = definingPlugin?.contracts?.find((key) => key.name === name && key.on === "caller");
    if (!declaration) throw new Error(`Unknown local contract: ${caller}/${name}`);
    if (declaration.dataMethods !== true)
      throw new Error(
        `Local contract ${caller}/${name} is not all plain data; QuickJS requires dataMethods: true. Rebuild or update this plugin.`,
      );
    const current = this.catalog.plugins.find(({ plugin }) => plugin.id === caller);
    const compatible = current?.contracts?.some(
      (key) =>
        key.name === name && key.on === "caller" && key.declarationHash === declaration.declarationHash,
    );
    const routes = compatible ? (current?.runnerContractRoutes?.[name] ?? []) : [];
    const own = (definingPlugin?.runnerContractRoutes?.[name] ?? []).filter(
      (route) => route.plugin === caller,
    );
    const providers = routes.filter((route) => route.plugin !== caller);
    const index = routes.findIndex((route) => route.plugin === caller);
    providers.splice(Math.max(0, index), 0, ...own);
    return providers.map((route) => {
      if ("incompatible" in route) return route;
      const [entryHash, codeHash] = route.build.split(":");
      allow(route.owner, name, route.registration, { id: route.plugin, entryHash, codeHash });
      return { ...route, own: route.plugin === worker };
    });
  }

  private async serverCall(
    catalog: Catalog,
    callerId: string,
    operation: string,
    payload: JsonValue,
    { continuation, signal }: WorkerCallContext,
    binding?: RunnerBinding,
  ) {
    if (operation === "hook.stage") {
      if (!this.server.hookStage || typeof payload !== "number")
        throw new Error("Runner hook scope unavailable");
      return this.server.hookStage(payload);
    }
    if (operation === "auth.current") {
      if (binding) return binding.auth as unknown as JsonValue;
      // A burst of routed calls need the same caller. Share only the read in
      // flight so the workspace queue is not filled with duplicate replies.
      return (this.authRead ??= this.server.query(authCaller[functionName], {}).finally(() => {
        this.authRead = undefined;
      }));
    }
    if (
      operation === "functions.list" ||
      operation === "functions.call" ||
      operation === "callerGrant.mint" ||
      operation === "callerGrant.revoke"
    ) {
      if (!continuation?.proof || !this.server.continueLocalCall)
        throw new Error("An active caller action is required");
      const call = payload as { name?: string; args?: JsonValue };
      const target =
        operation === "functions.call"
          ? this.catalog.functions?.find((fn) => fn.name === call.name)
          : undefined;
      const kind = target?.kind === "action" || target?.kind === "mutation" ? target.kind : "query";
      const window = kind === "action" && this.server.dispatchWindowAction !== undefined;
      const result = await this.server.continueLocalCall(
        kind,
        "tokamaq:callerOperation",
        { plugin: callerId, operation, payload },
        continuation,
        undefined,
        window,
        kind === "action" ? signal : undefined,
      );
      return window ? this.finishAction(call.name!, call.args!, result, signal) : result;
    }
    if (operation === "machines.list") {
      if (!continuation || !this.server.continueLocalCall)
        throw new Error("Server transport cannot continue a Runner call");
      return this.server.continueLocalCall(
        "query",
        "tokamaq:callerMachines",
        { plugin: callerId },
        continuation,
      );
    }
    if (operation.startsWith("storage.")) return this.storageCall(callerId, operation, payload, continuation);
    if (operation === "contract.list") unavailable("serverContracts");
    if (operation !== "plugin.call") throw new Error(`Unknown Runner host operation: ${operation}`);

    const {
      name,
      args,
      on,
      kind: requested,
    } = payload as {
      name: string;
      args: JsonValue;
      on?: ActionTarget;
      kind?: "query" | "mutation" | "action";
    };
    const slash = typeof name === "string" ? name.indexOf("/") : -1;
    if (slash < 1) throw new Error("Expected a plugin-qualified server function");
    const id = name.slice(0, slash);
    if (!catalog.functions?.some((fn) => fn.name === name)) unavailable("privateFunctions");
    if (id !== callerId) {
      // The session can call more functions than a plugin declares. Preserve
      // the plugin's dependency and public export boundary on this bridge.
      const caller = catalog.plugins.find((entry) => entry.plugin.id === callerId)?.plugin;
      const target = this.catalog.plugins.find((entry) => entry.plugin.id === id);
      if (
        !caller ||
        !declaresAccessTo(caller, id) ||
        !target?.publicFunctions?.includes(name.slice(slash + 1))
      )
        throw new Error(`Plugin ${callerId} cannot call ${name}`);
    }
    // Use client dispatch even for the same plugin: the server checks the
    // requested kind and keeps internal functions out of this session's API.
    const kind = requested ?? this.catalog.functions?.find((fn) => fn.name === name)?.kind;
    if (binding) {
      // The local binding is not a workspace continuation. Calls that
      // intentionally cross owners have only the public window's authority.
      if (on !== undefined) throw new Error("Direct actions cannot retarget nested calls");
      if (kind === "query" || kind === "mutation") return this.server[kind](name, args);
      if (kind === "action" && continuation) {
        // The target plugin needs its own grant and worker. Never reuse this
        // plugin's proof as authority for another plugin's action.
        return this.runner.action(name, args, signal, continuation);
      }
      throw new Error(`Missing call continuation for ${name}`);
    }
    if ((kind === "query" || kind === "mutation" || kind === "action") && continuation) {
      if (!this.server.continueLocalCall) throw new Error("Server transport cannot continue a Runner call");
      const window = kind === "action" && this.server.dispatchWindowAction !== undefined;
      const result = await this.server.continueLocalCall(
        kind,
        name,
        args,
        continuation,
        on,
        window,
        kind === "action" ? signal : undefined,
      );
      return window ? this.finishAction(name, args, result, signal) : result;
    }
    throw new Error(`Missing call continuation for ${name}`);
  }

  private storageCall(callerId: string, operation: string, payload: JsonValue, continuation?: Continuation) {
    if (operation === "storage.origin") {
      if (!this.server.serverAddress) throw new Error("Window storage requires a server HTTP origin");
      const parsed = new URL(this.server.serverAddress);
      const prefix = parsed.pathname.match(/^(\/w\/[A-Za-z0-9_-]+)(?:\/|$)/)?.[1] ?? "";
      return `${parsed.origin}${prefix}`;
    }
    switch (operation) {
      case "storage.get":
      case "storage.byPath":
      case "storage.list":
      case "storage.url":
      case "storage.upload":
        if (!continuation?.proof || !this.server.continueLocalCall)
          throw new Error("Window storage requires an active server action continuation");
        return this.server.continueLocalCall(
          operation === "storage.upload" ? "mutation" : "query",
          "tokamaq:callerStorage",
          { plugin: callerId, operation, payload },
          continuation,
        );
      default:
        throw new Error(`Unknown Runner host operation: ${operation}`);
    }
  }

  async close() {
    this.closed = true;
    this.unlisten();
    this.generation++;
    const workers = [...this.workers.values(), ...this.direct.values(), ...this.draining];
    this.runner.close();
    this.workers.clear();
    this.draining.clear();
    await Promise.allSettled(workers.map((worker) => worker.close("Local plugin generation retired")));
  }
}

function localArtifact(manifest: Manifest): LocalArtifact | undefined {
  const entry = manifest.entries.local;
  if (!entry) return;
  const entryHash = manifest.hashes[entry.entry];
  const codeHash = manifest.hashes[entry.code];
  if (entryHash && codeHash) return { id: manifest.plugin.id, entryHash, codeHash };
}

function sameArtifact(a: LocalArtifact, b: LocalArtifact | undefined) {
  return a.entryHash === b?.entryHash && a.codeHash === b.codeHash;
}

function routeKey(plugin: string, owner: string, name: string, registration: string) {
  return JSON.stringify([plugin, owner, name, registration]);
}

class LocalWorker {
  private readonly endpoint: Promise<Worker>;
  private readonly calls = new Map<
    number,
    {
      finish(error: Error | string | undefined, value?: JsonValue): void;
      cancelled: boolean;
      signal?: ActionSignal;
      providers: Set<string>;
      routes: Map<string, LocalArtifact>;
      catalog: Catalog;
    }
  >();
  private next = 0;
  private closing?: Promise<void>;
  private draining = false;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private invoking = 0;
  get active() {
    return this.invoking !== 0;
  }

  constructor(
    launch: LaunchLocalWorker,
    readonly artifact: LocalArtifact,
    workspace: string | undefined,
    private readonly catalog: () => Catalog,
    private readonly serverCall: (
      catalog: Catalog,
      caller: string | undefined,
      op: string,
      payload: JsonValue,
      context: WorkerCallContext,
    ) => Promise<JsonValue>,
    private readonly contractProviders: (
      catalog: Catalog,
      caller: string | undefined,
      key: JsonValue,
      allow: (owner: string, name: string, registration: string, artifact: LocalArtifact) => void,
      worker?: string,
    ) => Promise<JsonValue>,
    private readonly retire: () => void,
    private readonly binding?: RunnerBinding,
  ) {
    this.endpoint = launch(
      artifact,
      (message) => {
        void this.receive(message).catch((error) => this.close(String(error)));
      },
      (reason) => {
        void this.close(reason);
      },
      workspace,
      binding,
    );
  }

  get ready() {
    return this.endpoint;
  }

  async invoke(name: string, args: JsonValue, signal: ActionSignal | undefined, action: WindowInvocation) {
    const catalog = this.catalog();
    this.invoking++;
    try {
      return await this.call(name, args, catalog, signal, action);
    } finally {
      this.invoking--;
      this.finishDraining();
    }
  }

  private async call(
    name: string,
    args: JsonValue,
    catalog: Catalog,
    signal: ActionSignal | undefined,
    action: WindowInvocation,
  ) {
    let endpoint: Worker;
    try {
      endpoint = await this.endpoint;
    } catch (error) {
      void this.close(String(error));
      throw error;
    }
    if (!endpoint.pointPlans && action.hooks?.points) {
      for (const [point, stages] of Object.entries(action.hooks.points)) {
        const hook = stages.hooks[0];
        if (!hook) continue;
        throw new RemoteFunctionError({
          message: `The Runner cannot run hook ${hook.owner}/${hook.name} at point ${name}#${point}`,
          plugin: hook.owner,
          hook: hook.name,
          point,
          stage: hook.before ? "pointBefore" : "pointAfter",
          kind: "hookRunnerUnavailable",
          data: null,
        });
      }
    }
    if (this.closing) throw new Error("Plugin process retired");
    if (this.draining) throw new Error("Local plugin build retired");
    if (signal?.aborted) throw new Error("Caller action cancelled");
    if (this.calls.size >= WORKER_CAPACITY) throw new Error("Plugin process invocation limit reached");
    const id = ++this.next;
    const invocation = {
      type: "invoke",
      id,
      fn: name,
      args,
      action: true,
      note: action.note,
      ...(action.hooks === undefined ? {} : { hooks: action.hooks }),
    };
    if (new TextEncoder().encode(JSON.stringify(invocation)).length >= WORKER_FRAME_BYTES)
      throw new Error("Caller action arguments exceed 1 MiB");
    return new Promise<JsonValue>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        call.cancelled = true;
        // A handler can ignore abort; close the connection if it
        // cannot finish cooperative cleanup before the deadline.
        timer = setTimeout(() => {
          void this.close("Caller action cancellation timed out");
        }, 1000);
        void endpoint.send({ type: "cancel", id }).catch((error) => this.close(String(error)));
      };
      const call = {
        cancelled: false,
        signal,
        providers: new Set(Object.keys(action.hooks?.artifacts ?? {})),
        routes: new Map<string, LocalArtifact>(),
        catalog,
        finish: (error: Error | string | undefined, value?: JsonValue) => {
          clearTimeout(timer);
          this.calls.delete(id);
          signal?.removeEventListener("abort", cancel);
          if (error !== undefined || call.cancelled)
            reject(error instanceof Error ? error : new Error(error ?? "Caller action cancelled"));
          else resolve(value!);
        },
      };
      this.calls.set(id, call);
      signal?.addEventListener("abort", cancel, { once: true });
      void endpoint.send(invocation).catch((error) => this.close(String(error)));
    });
  }

  private async receive(message: JsonValue) {
    if (this.closing) return;
    const frame = message as {
      type: string;
      id: number;
      call: number;
      name: string;
      plugin?: string;
      nativeCaller?: LocalArtifact;
      payload: JsonValue;
      continuation?: Continuation;
      error?: string;
      details?: ConstructorParameters<typeof RemoteFunctionError>[0] | null;
      value: JsonValue;
    };
    if (frame.type === "result") {
      const error = frame.details ? new RemoteFunctionError(frame.details) : frame.error;
      this.calls.get(frame.id)?.finish(error, frame.value);
    } else if (frame.type === "op") {
      const call = this.calls.get(frame.call);
      if (!call || call.cancelled) return;
      let response: JsonValue;
      try {
        // A nested direct action runs on the outer socket, but owns its
        // contracts. Only a bound Runner can assert its verified build.
        if (frame.nativeCaller !== undefined) {
          const plugin = call.catalog.plugins.find((item) => item.plugin.id === frame.plugin);
          if (
            !this.binding ||
            !plugin ||
            frame.nativeCaller.id !== frame.plugin ||
            !sameArtifact(frame.nativeCaller, localArtifact(plugin))
          ) {
            throw new Error("Unrecognized native Runner build");
          }
        } else if (frame.plugin !== undefined && !call.providers.has(frame.plugin))
          throw new Error("Local provider is not active in this invocation");
        const worker = await this.endpoint;
        if (frame.name === "local.contract.call" || frame.name === "local.contract.describe") {
          const { plugin, owner, name, registration, method } = frame.payload as {
            plugin: string;
            owner: string;
            name: string;
            registration: string;
            method?: string;
          };
          const route = call.routes.get(routeKey(plugin, owner, name, registration));
          if (
            (frame.plugin ?? this.artifact.id) !== owner ||
            !route ||
            (frame.name === "local.contract.call" && !method)
          )
            throw new Error(`Invalid local contract route for ${owner}/${name}.${method ?? "describe"}`);
          if (this.calls.get(frame.call) === call && !call.cancelled) {
            call.providers.add(plugin);
            await worker.route(frame.id, route);
          }
          return;
        }
        const value =
          frame.name === "local.contracts"
            ? await this.contractProviders(
                call.catalog,
                frame.plugin,
                frame.payload,
                (owner, name, registration, artifact) => {
                  call.routes.set(routeKey(artifact.id, owner, name, registration), artifact);
                },
                frame.nativeCaller?.id,
              )
            : await this.serverCall(call.catalog, frame.plugin, frame.name, frame.payload, {
                continuation: frame.continuation,
                signal: call.signal,
              });
        response = {
          type: "opResult",
          id: frame.id,
          value,
        };
        if (new TextEncoder().encode(JSON.stringify(response)).length >= WORKER_FRAME_BYTES)
          throw new Error("Server result exceeds the plugin process's 1 MiB limit");
      } catch (error) {
        response = {
          type: "opResult",
          id: frame.id,
          error:
            error instanceof RemoteFunctionError && error.kind
              ? {
                  message: error.message,
                  plugin: error.plugin ?? "",
                  hook: error.hook ?? "",
                  stage: error.stage ?? "",
                  kind: error.kind,
                  data: error.data ?? null,
                }
              : String(error).slice(0, 8192),
        };
      }
      if (this.calls.get(frame.call) === call && !call.cancelled) await (await this.endpoint).send(response);
    } else if (frame.type !== "log") {
      throw new Error("Invalid plugin process message");
    }
  }

  catalogChange(artifacts: ReadonlyMap<string, LocalArtifact | undefined>) {
    return !sameArtifact(this.artifact, artifacts.get(this.artifact.id));
  }

  drain() {
    this.draining = true;
    if (this.invoking > 0) {
      // Give this build's admitted calls a bounded chance to settle on reload.
      const retired = "Local plugin build retired";
      this.reloadTimer = setTimeout(() => void this.close(new LocalReloadTimeout()), LOCAL_RELOAD_GRACE_MS);
      void this.endpoint.then((worker) => worker.retire(this.artifact)).catch(() => this.close(retired));
    }
    this.finishDraining();
  }

  private finishDraining() {
    if (!this.draining || this.invoking !== 0) return;
    void this.close("Local plugin build retired", true);
  }

  async retireArtifact(artifact: LocalArtifact) {
    if (this.draining && artifact.id === this.artifact.id && sameArtifact(artifact, this.artifact)) return;
    await (await this.endpoint).retire(artifact);
  }

  close(reason: Error | string, retire = false) {
    if (!this.closing) {
      clearTimeout(this.reloadTimer);
      this.closing = this.endpoint
        .then(async (worker) => {
          if (retire) await worker.retire(this.artifact).catch(() => {});
          await worker.close();
        })
        .catch(() => {});
      this.retire();
      for (const call of this.calls.values()) call.finish(reason);
    }
    return this.closing;
  }
}
