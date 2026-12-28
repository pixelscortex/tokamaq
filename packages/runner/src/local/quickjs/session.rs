use super::{
    Artifact, Host, Lease, Leases, Pool, StartError, TURN_CAPACITY, frame_id, lock, too_many_turns,
};
use crate::local::{Request, receive, send};
use axum::extract::ws::WebSocket;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};
use tokamaq_telemetry::tracing::Instrument as _;
use tokamaq_worker::{
    CHAT_THREAD_ID_PREFIX, MAX_CALL_DEPTH, WORKER_CAPACITY, WORKER_FRAME_BYTES, next_call_depth,
};
use tokio::{
    sync::{Semaphore, mpsc, oneshot, watch},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct Peer {
    host: Arc<Host>,
    call: u64,
    channel: Option<u64>,
}

impl Peer {
    async fn request(&self, payload: Value) -> Result<Value, String> {
        let response = self.host.peer(self.call, self.channel, payload).await?;
        if let Some(error) = response["error"].as_str() {
            return Err(error.into());
        }
        Ok(json!({"value":response["value"]}))
    }
}

struct Channel {
    provider: watch::Sender<Option<Peer>>,
    closed: CancellationToken,
}

#[derive(Default)]
struct ChannelCalls {
    open: HashMap<u64, Arc<Channel>>,
    reaping: VecDeque<(u64, Peer)>,
}

type Channels = Mutex<ChannelCalls>;

// The forwarding capability exists only while the original routed call is
// active. It holds neither a new identity nor a route to another build.
struct OpenChannel<'a> {
    channels: &'a Channels,
    id: u64,
    channel: Arc<Channel>,
}

impl Drop for OpenChannel<'_> {
    fn drop(&mut self) {
        self.channel.closed.cancel();
        lock(self.channels).open.remove(&self.id);
    }
}

impl OpenChannel<'_> {
    fn keep_program_control(&self) {
        let Some(peer) = self.channel.provider.borrow().clone() else {
            return;
        };
        // The result ends messaging. Keep only a bounded native stop target
        // in the owning invocation while its provider's programs are reaped.
        let mut calls = lock(self.channels);
        if calls.reaping.len() == WORKER_CAPACITY {
            calls.reaping.pop_front();
        }
        calls.reaping.push_back((self.id, peer));
    }
}

enum Invocation<'a> {
    Root,
    WindowAction {
        plan: &'a server::RunnerHookPlan,
        continuation: &'a Value,
    },
    Ordinary {
        upstream: Option<&'a server::RunnerActionUpstream>,
    },
    Linked {
        origin: Peer,
        channel: &'a Channel,
        upstream: Option<&'a server::RunnerActionUpstream>,
    },
}

enum Reply {
    Result(Value),
    Route(Arc<Lease>),
    Here,
}

enum Target {
    Own(Artifact),
    Other(String),
}

struct Pending {
    target: Option<Target>,
    answer: oneshot::Sender<Reply>,
}

struct Bridge {
    parents: Vec<(String, String)>,
    budget: engine::HookBudget,
    grant: Option<Arc<crate::local::database::Grant>>,
    leases: Arc<Leases>,
    retiring: CancellationToken,
    source_retiring: Option<CancellationToken>,
    upstream: Upstream,
}

enum Upstream {
    Window(Arc<WindowUpstream>),
    Embedded(server::RunnerActionUpstream),
}

struct WindowUpstream {
    output: mpsc::Sender<Value>,
    next: AtomicU64,
    slots: Semaphore,
    pending: Mutex<HashMap<u64, Pending>>,
}

impl Bridge {
    fn window_scope(&self) -> Self {
        let Upstream::Window(window) = &self.upstream else {
            unreachable!("window connection")
        };
        Self {
            parents: self.parents.clone(),
            budget: self.budget.clone(),
            grant: self.grant.clone(),
            leases: self.leases.clone(),
            retiring: self.retiring.clone(),
            source_retiring: None,
            upstream: Upstream::Window(window.clone()),
        }
    }

    fn child(&self, parent: String, hash: String, lease: &Lease) -> Self {
        let mut next = self.window_scope();
        next.parents.push((parent, hash));
        next.retiring = lease.retiring.clone();
        next
    }

    async fn revoked(&self, plugin: &str) {
        if let Some(grant) = &self.grant {
            if let Ok(scope) = grant.scope(plugin) {
                scope.cancelled().await;
            }
        } else {
            std::future::pending::<()>().await;
        }
    }

    fn authorize(&self, build: &Artifact, message: &mut Value) -> Result<Self, String> {
        let mut invocation = self.window_scope();
        if let Some(original) = &self.grant {
            let grant = self.leases.pool.databases.for_invocation(
                &self.leases.workspace,
                original,
                &build.id,
            )?;
            let name = message["fn"].as_str().ok_or("Missing action name")?;
            grant.allow_action(build, name)?;
            if !message["hooks"].is_null() {
                return Err("Direct action cannot supply a hook plan".into());
            }
            // The continuation for a direct root originates
            // in the native host, never in the window.
            message.as_object_mut().expect("invoke").remove("note");
            invocation.grant = Some(grant);
        }
        Ok(invocation)
    }

    async fn retired(&self) {
        if let Some(source) = &self.source_retiring {
            tokio::select! {
                () = source.cancelled() => {}
                () = self.retiring.cancelled() => {}
            }
        } else {
            self.retiring.cancelled().await;
        }
    }

    fn retire(&self, current: &Artifact, artifact: Value) {
        let Ok(retired) = serde_json::from_value::<Artifact>(artifact) else {
            return; // Invalid retirement frames cannot affect admitted calls.
        };
        if &retired == current {
            self.retiring.cancel();
        }
        self.leases.retire(&retired);
    }
}

impl WindowUpstream {
    fn new(output: mpsc::Sender<Value>) -> Self {
        Self {
            output,
            next: AtomicU64::new(0),
            slots: Semaphore::new(WORKER_CAPACITY),
            pending: Mutex::default(),
        }
    }

    async fn request(&self, mut frame: Value, root: u64, here: &Artifact) -> Result<Reply, String> {
        let (answer, receive) = oneshot::channel();
        let target = match frame["name"].as_str() {
            Some("local.contract.call" | "local.contract.describe") => {
                let id = frame["payload"]["plugin"]
                    .as_str()
                    .ok_or("Missing local contract provider")?;
                Some(if id == here.id {
                    Target::Own(here.clone())
                } else {
                    Target::Other(id.to_owned())
                })
            }
            _ => None,
        };
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let _slot = self
            .slots
            .acquire()
            .await
            .map_err(|_| "Plugin process connection closed")?;
        lock(&self.pending).insert(id, Pending { target, answer });
        let _operation = Operation { window: self, id };
        frame["id"] = json!(id);
        frame["call"] = json!(root);
        self.output
            .send(json!({"type":"message", "message":frame}))
            .await
            .map_err(|_| "Plugin process connection closed")?;
        receive
            .await
            .map_err(|_| "Plugin process operation closed".into())
    }

    fn answer(&self, id: u64, reply: Reply) {
        if let Some(pending) = lock(&self.pending).remove(&id) {
            let _ = pending.answer.send(reply);
        }
    }

    fn route(&self, leases: &Leases, id: &Value, artifact: Value) {
        let Ok(id) = frame_id(id).and_then(|id| {
            (id != 0)
                .then_some(id)
                .ok_or_else(|| "zero operation id".into())
        }) else {
            let recovered = id
                .as_str()
                .and_then(|text| text.parse::<u64>().ok())
                .filter(|&id| id > 0 && id < (1 << 53));
            eprintln!("Invalid local contract route frame: expected a numeric operation ID");
            if let Some(id) = recovered {
                self.answer(
                    id,
                    Reply::Result(json!({"error":"Invalid local contract route operation ID"})),
                );
            }
            return;
        };
        let Some(pending) = lock(&self.pending).remove(&id) else {
            return; // The invocation may have ended.
        };
        let reply = match (serde_json::from_value::<Artifact>(artifact), pending.target) {
            (Ok(build), Some(Target::Own(current))) if build == current => Reply::Here,
            (Ok(build), Some(Target::Other(target))) if build.id == target => {
                leases.get(&build).map_or_else(
                    |error| Reply::Result(json!({"error":error, "unavailable":true})),
                    Reply::Route,
                )
            }
            (Ok(_), _) => Reply::Result(
                json!({"error":"Local contract route does not match its host operation"}),
            ),
            (Err(error), _) => {
                Reply::Result(json!({"error":format!("Invalid local contract route: {error}")}))
            }
        };
        let _ = pending.answer.send(reply);
    }
}

struct Operation<'a> {
    window: &'a WindowUpstream,
    id: u64,
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        lock(&self.window.pending).remove(&self.id);
    }
}

pub(crate) async fn connection(
    socket: &mut WebSocket,
    pool: &Pool,
    build: Artifact,
    workspace: String,
    grant: Option<Arc<crate::local::database::Grant>>,
) -> Result<(), String> {
    let (output, mut outgoing) = mpsc::channel(WORKER_CAPACITY);
    if workspace.len() > 2048 {
        return Err("Invalid plugin process workspace".into());
    }
    let window = Arc::new(WindowUpstream::new(output));
    let bridge = Arc::new(Bridge {
        parents: Vec::new(),
        budget: engine::HookBudget::default(),
        grant,
        leases: Arc::new(Leases::new(pool, workspace.into())),
        retiring: CancellationToken::new(),
        source_retiring: None,
        upstream: Upstream::Window(window.clone()),
    });
    let mut active = HashMap::<u64, CancellationToken>::new();
    let mut calls = JoinSet::new();
    bridge.leases.get(&build)?;
    send(
        socket,
        json!({"type":"started","routed":true,"pointPlans":true}),
    )
    .await?;
    loop {
        tokio::select! {
            () = bridge.revoked(&build.id) => return Err("Runner binding expired".into()),
            () = pool.stopping.cancelled() => return Ok(()),
            // The window is the authority on the remote workspace catalog.
            request = receive(socket) => match request? {
                Some(Request::Write { mut message }) => {
                    if serde_json::to_vec(&message).map_err(|e| e.to_string())?.len() >= WORKER_FRAME_BYTES {
                        return Err("Plugin process message exceeds 1 MiB".into());
                    }
                    let id = frame_id(&message["id"])?;
                    match message["type"].as_str() {
                        Some("invoke") if message.get("contract").is_none() => {
                            let invocation = bridge.authorize(&build, &mut message)?;
                            if message["action"] != true {
                                send(socket, result(id, Some("local() was removed: rebuild the plugin with action({ on: \"caller\" })"), Value::Null)).await?;
                                continue;
                            }
                            if active.contains_key(&id) {
                                return Err("Duplicate plugin process invocation".into());
                            }
                            if active.len() >= WORKER_CAPACITY {
                                send(socket, result(id, Some("Plugin process invocation capacity exceeded"), Value::Null)).await?;
                                continue;
                            }
                            match bridge.leases.get(&build) {
                                Ok(lease) => {
                                    let cancel = CancellationToken::new();
                                    active.insert(id, cancel.clone());
                                    calls.spawn(root_call(pool.clone(), invocation, id, lease, message, cancel));
                                }
                                Err(error) => send(socket, result(id, Some(&error), Value::Null)).await?,
                            }
                        }
                        Some("opResult") => window.answer(id, Reply::Result(message)),
                        Some("cancel") => {
                            if let Some(cancel) = active.get(&id) {
                                cancel.cancel();
                            }
                        }
                        _ => return Err("Invalid plugin process request".into()),
                    }
                }
                Some(Request::Route { id, artifact }) => window.route(&bridge.leases, &id, artifact),
                Some(Request::Retire { artifact }) => bridge.retire(&build, artifact),
                Some(Request::Load { .. }) => return Err("Plugin processes do not load other plugins".into()),
                Some(Request::Close) | None => return Ok(()),
                Some(Request::Start { .. } | Request::Bind { .. }) => return Err("Plugin process already started".into()),
            },
            Some(frame) = outgoing.recv() => send(socket, frame).await?,
            Some(completed) = calls.join_next() => {
                let (id, response) = completed.map_err(|error| error.to_string())?;
                active.remove(&id);
                send(socket, root_result(id, response)).await?;
            }
        }
    }
}

pub(crate) async fn action(
    pool: Pool,
    leases: Arc<Leases>,
    action: server::RunnerAction,
) -> Result<Value, engine::CallError> {
    let hook = action.name.starts_with("@hook/");
    let unavailable = |error: String| {
        if hook {
            server::runner_action_artifact_unavailable()
        } else {
            error.into()
        }
    };
    let _slot = pool
        .actions
        .try_acquire()
        .map_err(|_| unavailable("Runner action capacity exceeded".into()))?;
    let artifact = Artifact {
        id: action.plugin,
        entry_hash: action.entry_hash,
        code_hash: action.code_hash,
    };
    let lease = leases.get(&artifact).map_err(unavailable)?;
    let connected = action.upstream.is_connected();
    let bridge = Bridge {
        parents: Vec::new(),
        budget: engine::HookBudget::default(),
        grant: pool.databases.current(&leases.workspace),
        leases,
        retiring: lease.retiring.clone(),
        source_retiring: Some(action.retiring),
        upstream: Upstream::Embedded(action.upstream),
    };
    let host = if hook {
        stage_host(&pool, &lease).await?
    } else {
        match pool.start_or_reuse(&lease.build, &lease.slot, false).await {
            Ok(host) => host,
            Err(StartError::Artifact(reason)) if connected => {
                return Ok(json!({
                    "failed":true,
                    "kind":"runnerArtifactMismatch",
                    "data":{"plugin":artifact.id, "message":reason},
                }));
            }
            Err(error) => return Err(error.message(&artifact.id).into()),
        }
    };
    let frame = json!({
        "type":"invoke", "fn":action.name, "args":action.args, "admittedAction":true,
    });
    let result = tokio::select! {
        () = pool.stopping.cancelled() => return Err("Runner stopped".into()),
        result = run(&pool, &bridge, 1, &host, frame, std::slice::from_ref(&artifact.id), Invocation::Root) => result?,
    };
    action_value(result)
}

async fn root_call(
    pool: Pool,
    mut bridge: Bridge,
    root: u64,
    lease: Arc<Lease>,
    frame: Value,
    cancel: CancellationToken,
) -> (u64, Result<Value, String>) {
    bridge.budget = engine::HookBudget::default();
    let label = format!("Plugin {} caller action cancelled", lease.build.id);
    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => Err(label),
        response = invoke_root(&pool, &bridge, root, &lease, frame) => response,
    };
    (root, response)
}

fn result(id: u64, error: Option<&str>, value: Value) -> Value {
    json!({"type":"message","message":{"type":"result","id":id,"error":error,"value":value}})
}

fn root_result(id: u64, response: Result<Value, String>) -> Value {
    match response {
        Ok(mut frame) => {
            frame["id"] = json!(id);
            json!({"type":"message", "message":frame})
        }
        Err(error) => result(id, Some(&error), Value::Null),
    }
}

async fn invoke_root(
    pool: &Pool,
    bridge: &Bridge,
    root: u64,
    lease: &Arc<Lease>,
    mut frame: Value,
) -> Result<Value, String> {
    let name = format!(
        "{}/{}",
        lease.build.id,
        frame["fn"].as_str().ok_or("Missing action name")?
    );
    let (plan, mut continuation) = root_action_frame(bridge, &name, &mut frame);
    let _slot = pool
        .actions
        .try_acquire()
        .map_err(|_| "Runner action capacity exceeded")?;
    let id = &lease.build.id;
    let ancestors = std::slice::from_ref(id);
    let host = pool.host(&lease.build, &lease.slot, false).await?;
    if plan.is_null() {
        return run(
            pool,
            bridge,
            root,
            &host,
            frame,
            ancestors,
            Invocation::Root,
        )
        .await;
    }

    let plan: server::RunnerHookPlan =
        serde_json::from_value(plan).map_err(|error| error.to_string())?;
    let args = frame["args"].take();
    if bridge.grant.is_some() {
        continuation = plan.direct_note(&continuation, &args);
        frame["threadId"] = continuation["thread"].clone();
    }
    let value = plan
        .invoke(
            &name,
            args,
            &continuation,
            |artifact, name, input, note| {
                window_hook(
                    WindowStage {
                        pool,
                        bridge,
                        root,
                        owner: id,
                        proof: continuation["proof"].as_str(),
                    },
                    artifact,
                    name,
                    input,
                    note,
                )
            },
            |args| async {
                frame["args"] = args;
                let result = run(
                    pool,
                    bridge,
                    root,
                    &host,
                    frame,
                    ancestors,
                    Invocation::WindowAction {
                        plan: &plan,
                        continuation: &continuation,
                    },
                )
                .await?;
                action_value(result)
            },
        )
        .await;
    Ok(match value {
        Ok(value) => json!({"type":"result","value":value}),
        Err(error) => json!({"type":"result","error":error.message,"details":error.details}),
    })
}

fn root_action_frame(bridge: &Bridge, name: &str, frame: &mut Value) -> (Value, Value) {
    let mut plan = frame["hooks"].take();
    let continuation = frame["note"].clone();
    if let Some(fields) = frame.as_object_mut() {
        fields.remove("hooks");
        fields.remove("hookScope");
        fields.remove("windowProof");
        fields.remove("threadId");
        fields.remove("admittedAction");
        // The socket checks the legacy marker at admission. Internal frames
        // distinguish root and linked calls by their invocation kind.
        fields.remove("action");
        if let Some(note) = fields.remove("note") {
            fields.insert("actionDepth".into(), note["depth"].clone());
            fields.insert("hookScope".into(), note["hookScope"].clone());
            fields.insert("windowProof".into(), note["proof"].clone());
            fields.insert("threadId".into(), note["thread"].clone());
        } else {
            fields.remove("actionDepth");
        }
    }
    if let Some(grant) = &bridge.grant {
        // The native grant, never a JS message, determines which hooks run.
        plan = grant.hook_plans.get(name).cloned().unwrap_or(Value::Null);
        if !bridge.parents.is_empty() {
            frame["admittedAction"] = json!(true);
        }
    }
    (plan, continuation)
}

struct WindowStage<'a> {
    pool: &'a Pool,
    bridge: &'a Bridge,
    root: u64,
    owner: &'a str,
    proof: Option<&'a str>,
}

async fn stage_host(pool: &Pool, lease: &Lease) -> Result<Arc<Host>, engine::CallError> {
    match pool.start_or_reuse(&lease.build, &lease.slot, false).await {
        Ok(host) => Ok(host),
        Err(StartError::Artifact(_)) => Err(server::runner_action_artifact_unavailable()),
        Err(error) => Err(error.message(&lease.build.id).into()),
    }
}

fn hook_artifact_error(pool: &Pool, artifact: &Artifact, error: &str) -> engine::CallError {
    use crate::artifact::artifact_folder;
    match artifact_folder(
        &pool.plugins,
        &artifact.id,
        &artifact.entry_hash,
        &artifact.code_hash,
    ) {
        Err(_) => server::runner_action_artifact_unavailable(),
        _ => error.into(),
    }
}

async fn window_hook(
    route: WindowStage<'_>,
    artifact: Value,
    name: String,
    input: Value,
    note: Value,
) -> Result<Value, engine::CallError> {
    let WindowStage {
        pool,
        bridge,
        root,
        owner,
        proof,
    } = route;
    let artifact: Artifact = serde_json::from_value(artifact)
        .map_err(|_| server::runner_action_artifact_unavailable())?;
    let lease = bridge.leases.get(&artifact)?;
    let child;
    let bridge = if let Some(grant) = &bridge.grant {
        if !bridge.budget.take() {
            return Err(engine::CallError {
                message: "delegated module count budget exceeded".into(),
                details: None,
                limit: Some(engine::CallLimit::Modules),
                kind: None,
            });
        }
        let target = input["target"].as_str().ok_or("Missing hook target")?;
        let action = target.split('#').next().ok_or("Missing hook owner")?;
        let parent = grant.artifact(owner)?;
        child = bridge.child(action.to_owned(), parent.code_hash, &lease);
        &child
    } else {
        bridge
    };
    if let Some(scope) = note["hookScope"].as_u64()
        && let Upstream::Window(window) = &bridge.upstream
    {
        let reply = window
            .request(
                json!({"type":"op","name":"hook.stage","payload":scope}),
                root,
                &artifact,
            )
            .await?;
        match reply {
            Reply::Result(value) if value["value"] == true => {}
            Reply::Result(value) if value["value"] == false => {
                return Err(engine::CallError {
                    message: "delegated module count budget exceeded".into(),
                    details: None,
                    limit: Some(engine::CallLimit::Modules),
                    kind: None,
                });
            }
            _ => return Err("Runner hook scope unavailable".into()),
        }
    }
    let host = stage_host(pool, &lease).await?;
    host.action_ops
        .get_or_init(|| WindowActionOps::new(pool, &host.build))
        .as_ref()
        .map_err(|error| hook_artifact_error(pool, &artifact, error))?;
    let ancestors = [owner.to_owned(), artifact.id];
    let frame = json!({
        "type":"invoke","fn":name,"args":input,"admittedAction":true,
        "threadId":note["thread"],"hookScope":note["hookScope"],"windowProof":proof,"actionDepth":note["depth"].as_u64().unwrap_or(1).saturating_sub(1),
    });
    action_value(
        run(
            pool,
            bridge,
            root,
            &host,
            frame,
            &ancestors,
            Invocation::Root,
        )
        .await?,
    )
}

fn action_value(mut result: Value) -> Result<Value, engine::CallError> {
    if let Some(error) = result["error"].as_str().map(str::to_owned) {
        let mut details = result
            .get_mut("details")
            .filter(|v| v.is_object())
            .map(Value::take);
        if let Some(details) = &mut details {
            details["message"] = json!(error);
        }
        return Err(engine::CallError {
            message: error,
            details,
            limit: None,
            kind: None,
        });
    }
    Ok(result["value"].take())
}

fn open_channel<'a>(channels: &'a Channels, id: u64, frame: &Value) -> Option<OpenChannel<'a>> {
    if frame["name"] != "local.contract.call"
        || frame["channel"] != true
        || !frame["plugin"].is_null()
    {
        return None;
    }
    let channel = Arc::new(Channel {
        provider: watch::channel(None).0,
        closed: CancellationToken::new(),
    });
    lock(channels).open.insert(id, channel.clone());
    Some(OpenChannel {
        channels,
        id,
        channel,
    })
}

async fn in_operation(
    route: &CallRoute<'_>,
    here: &Peer,
    channels: &Channels,
    invocation: &Invocation<'_>,
    frame: Value,
    opening: Option<OpenChannel<'_>>,
    cancel: Option<CancellationToken>,
) -> Option<Result<Value, String>> {
    let work = async {
        match frame["name"].as_str() {
            Some(
                "local.contract.peer" | "local.contract.close" | "local.contract.stopPrograms",
            ) => peer_operation(channels, invocation, frame).await,
            Some("point.stage")
                if let Invocation::WindowAction { plan, continuation } = invocation =>
            {
                here.host.authorize(&frame["plugin"])?;
                let result = plan
                    .invoke_point(
                        frame["payload"].clone(),
                        continuation,
                        |artifact, name, input, note| {
                            Box::pin(window_hook(
                                WindowStage {
                                    pool: route.pool,
                                    bridge: route.bridge,
                                    root: route.root,
                                    owner: &here.host.build.id,
                                    proof: route.window_proof,
                                },
                                artifact,
                                name,
                                input,
                                note,
                            ))
                        },
                    )
                    .await;
                Ok(match result {
                    Ok(value) => json!({"value":value}),
                    Err(error) => {
                        json!({"error":error.details.unwrap_or_else(|| json!(error.message))})
                    }
                })
            }
            _ => route.operation(here, frame, opening, invocation).await,
        }
    };
    if let Some(cancel) = cancel {
        tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            response = work => Some(response),
        }
    } else {
        Some(work.await)
    }
}

pub(super) struct WindowActionOps {
    operations: engine::OpRegistry,
    env: Arc<server::ActionEnvironment>,
}

impl WindowActionOps {
    fn new(pool: &Pool, artifact: &Artifact) -> Result<Self, String> {
        let (root, (_, manifest)) = match crate::artifact::artifact_folder(
            &pool.plugins,
            &artifact.id,
            &artifact.entry_hash,
            &artifact.code_hash,
        ) {
            Ok(found) => (pool.plugins.as_path(), found),
            Err(crate::artifact::ArtifactError::Missing(plugin)) => {
                if let Some(dir) = crate::artifact::cache_dir(&pool.cache_root, artifact)
                    && dir.is_dir()
                    && let Ok(found) = crate::artifact::artifact_folder(
                        &dir,
                        &artifact.id,
                        &artifact.entry_hash,
                        &artifact.code_hash,
                    )
                {
                    (pool.cache_root.as_path(), found)
                } else {
                    return Err(crate::artifact::ArtifactError::Missing(plugin).to_string());
                }
            }
            Err(error) => return Err(error.to_string()),
        };
        let manifest = serde_json::from_value(manifest)
            .map_err(|error| format!("Invalid plugin manifest: {error}"))?;
        let env = Arc::new(server::ActionEnvironment::from_manifest(root, &manifest));
        let mut operations = engine::OpRegistry::new();
        env.register(&mut operations)
            .map_err(|error| error.to_string())?;
        Ok(Self { env, operations })
    }
}

/// Time one action. A linked call is an open channel, so it lasts as long as
/// the conversation it carries, e.g. an agent turn.
async fn run(
    pool: &Pool,
    bridge: &Bridge,
    root: u64,
    host: &Arc<Host>,
    frame: Value,
    ancestors: &[String],
    invocation: Invocation<'_>,
) -> Result<Value, String> {
    let kind = match &invocation {
        Invocation::Linked { .. } => "channel",
        _ => "action",
    };
    let plugin = host.build.id.clone();
    // A contract call names its target instead of a function.
    let contract = &frame["contract"];
    let function = [&contract["method"], &contract["name"], &frame["fn"]]
        .into_iter()
        .find_map(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let span = tokamaq_telemetry::plugin_span(kind, &plugin, &function);
    let mut result = Box::pin(
        run_call(pool, bridge, root, host, frame, ancestors, invocation).instrument(span.clone()),
    )
    .await;
    let failure = match &mut result {
        Err(error) => Some(error.clone()),
        Ok(frame) => {
            // Callers get the message only.
            let stack = frame
                .as_object_mut()
                .and_then(|frame| frame.remove("stack"));
            frame["error"]
                .as_str()
                .map(|error| match stack.as_ref().and_then(Value::as_str) {
                    Some(stack) => format!("{error}\n{stack}"),
                    None => error.to_owned(),
                })
        }
    };
    match failure {
        Some(error) => {
            tokamaq_telemetry::plugin_failure(&span, kind, &plugin, &function, &error);
        }
        None => tokamaq_telemetry::plugin_outcome(&span, "ok"),
    }
    result
}

async fn run_call(
    pool: &Pool,
    bridge: &Bridge,
    root: u64,
    host: &Arc<Host>,
    mut frame: Value,
    ancestors: &[String],
    invocation: Invocation<'_>,
) -> Result<Value, String> {
    let mut call = match host.begin(&mut frame).await {
        Ok(call) => call,
        Err(error) => return Err(host.call_error(error).await),
    };
    let here = Peer {
        host: host.clone(),
        call: call.id,
        channel: None,
    };
    let channels = Channels::default();
    let route = CallRoute::new(pool, bridge, root, host, ancestors, &frame, &invocation)?;
    let mut operations = FuturesUnordered::new();
    let mut pending = HashMap::<u64, CancellationToken>::new();
    let mut notify_retirement = matches!(
        invocation,
        Invocation::Root | Invocation::WindowAction { .. }
    );
    if let Invocation::Linked { channel, .. } = &invocation {
        channel.provider.send_replace(Some(here.clone()));
    }
    loop {
        tokio::select! {
            () = bridge.retired(), if notify_retirement => {
                notify_retirement = false;
                host.send(&json!({"type":"retire", "id":call.id})).await?;
            }
            frame = call.next() => {
                let frame = frame?;
                if frame["type"] == "result" {
                    return Ok(route.redact_result(host, frame));
                }
                // A crashed or cancelled caller drops its nested work.
                let id = frame_id(&frame["id"])?;
                if frame["type"] == "opCancel" {
                    if let Some(cancel) = pending.get(&id) {
                        cancel.cancel();
                    }
                    continue;
                }
                let cancel = if frame["cancellable"] == true {
                    let cancel = CancellationToken::new();
                    if pending.insert(id, cancel.clone()).is_some() {
                        return Err("Duplicate cancellable local host operation".into());
                    }
                    Some(cancel)
                } else {
                    None
                };
                let opening = open_channel(&channels, id, &frame);
                let work = in_operation(&route, &here, &channels, &invocation, frame, opening, cancel);
                operations.push(async move { (id, work.await) });
            }
            Some((id, response)) = operations.next() => {
                pending.remove(&id);
                let mut reply = match response {
                    Some(Ok(reply)) => reply,
                    Some(Err(error)) => json!({"error":error}),
                    // Return the SDK's operation slot only after the Runner has
                    // consumed the operation and dropped its nested work.
                    None => json!({"error":"Local contract call cancelled"}),
                };
                reply["id"] = json!(id);
                reply["type"] = json!("opResult");
                if let Err(error) = host.send(&reply).await {
                    return Err(host.call_error(error).await);
                }
            }
        }
    }
}

async fn peer_operation(
    channels: &Channels,
    invocation: &Invocation<'_>,
    mut frame: Value,
) -> Result<Value, String> {
    let method = frame["name"].as_str();
    let close = method == Some("local.contract.close");
    let stop = method == Some("local.contract.stopPrograms");
    let mut payload = frame["payload"].take();
    let fields = payload
        .as_object_mut()
        .ok_or("Invalid local contract channel request")?;
    if !close
        && !stop
        && (!fields.get("method").is_some_and(Value::is_string) || !fields.contains_key("args"))
    {
        return Err("Invalid local contract channel message".into());
    }
    let remote = fields.remove("channel").unwrap_or_default();
    if remote.is_null()
        && !close
        && !stop
        && let Invocation::Linked { origin, .. } = invocation
    {
        return origin.request(payload).await;
    }
    let id = frame_id(&remote)?;
    let (channel, reaping) = {
        let calls = lock(channels);
        let reaping = stop
            .then(|| calls.reaping.iter().find(|(call, _)| *call == id))
            .flatten()
            .map(|(_, peer)| peer.clone());
        (calls.open.get(&id).cloned(), reaping)
    };
    if let Some(peer) = reaping {
        peer.host.stop_programs(peer.call).await?;
        return Ok(json!({"value":null}));
    }
    let Some(channel) = channel else {
        return if stop {
            Ok(json!({"value":null}))
        } else {
            Err("Local contract channel ended".into())
        };
    };
    if close {
        channel.closed.cancel();
        return Ok(json!({"value":null}));
    }
    let mut provider = channel.provider.subscribe();
    if stop {
        let peer = tokio::select! {
            biased;
            result = provider.wait_for(Option::is_some) => result.ok().and_then(|peer| peer.clone()),
            () = channel.closed.cancelled() => None,
        };
        if let Some(peer) = peer {
            peer.host.stop_programs(peer.call).await?;
        }
        return Ok(json!({"value":null}));
    }
    tokio::select! {
        () = channel.closed.cancelled() => Err("Local contract channel ended".into()),
        response = async {
            let peer = provider.wait_for(Option::is_some).await
                .map_err(|_| "Local contract channel ended")?.clone()
                .ok_or("Local contract channel ended")?;
            peer.request(payload).await
        } => response,
    }
}

fn contains_string(value: &Value, needle: &str) -> bool {
    match value {
        Value::String(value) => value == needle,
        Value::Array(values) => values.iter().any(|value| contains_string(value, needle)),
        Value::Object(fields) => fields.values().any(|value| contains_string(value, needle)),
        _ => false,
    }
}

fn contract_target_name(plugin: &str, target: &Value) -> String {
    match target["method"].as_str() {
        Some(method) => format!("plugin {plugin}/{method}"),
        None => format!("plugin {plugin} contract {}", target["name"]),
    }
}

enum CallUpstream<'a> {
    Window {
        connection: &'a WindowUpstream,
        action_ops: Option<&'a WindowActionOps>,
    },
    Embedded(&'a server::RunnerActionUpstream),
}

struct CallRoute<'a> {
    scope: String,
    action: Option<&'a str>,
    pool: &'a Pool,
    bridge: &'a Bridge,
    root: u64,
    ancestors: &'a [String],
    thread: OnceLock<String>,
    action_depth: usize,
    hook_scope: Option<u64>,
    window_proof: Option<&'a str>,
    args: &'a Value,
    upstream: CallUpstream<'a>,
}

impl<'a> CallRoute<'a> {
    fn new(
        pool: &'a Pool,
        bridge: &'a Bridge,
        root: u64,
        host: &'a Host,
        ancestors: &'a [String],
        frame: &'a Value,
        invocation: &Invocation<'a>,
    ) -> Result<Self, String> {
        let upstream = match (&bridge.upstream, invocation) {
            (Upstream::Embedded(upstream), Invocation::Root) => CallUpstream::Embedded(upstream),
            (Upstream::Embedded(_), Invocation::WindowAction { .. }) => {
                return Err("Unexpected window action hook plan".into());
            }
            (
                Upstream::Embedded(_),
                Invocation::Ordinary { upstream } | Invocation::Linked { upstream, .. },
            ) => CallUpstream::Embedded(upstream.ok_or("Missing embedded Runner operation scope")?),
            (Upstream::Window(connection), _) => {
                let action_ops = matches!(
                    invocation,
                    Invocation::Root | Invocation::WindowAction { .. }
                )
                .then(|| {
                    host.action_ops
                        .get_or_init(|| WindowActionOps::new(pool, &host.build))
                        .as_ref()
                })
                .transpose()
                .map_err(Clone::clone)?;
                CallUpstream::Window {
                    connection,
                    action_ops,
                }
            }
        };
        Ok(Self {
            scope: uuid::Uuid::new_v4().to_string(),
            action: frame["fn"].as_str(),
            pool,
            bridge,
            root,
            ancestors,
            thread: frame["threadId"]
                .as_str()
                .map_or_else(OnceLock::new, |id| OnceLock::from(id.to_owned())),
            args: &frame["args"],
            hook_scope: frame["hookScope"].as_u64(),
            window_proof: frame["windowProof"].as_str(),
            action_depth: frame["actionDepth"]
                .as_u64()
                .and_then(|depth| usize::try_from(depth).ok())
                .filter(|&depth| depth <= MAX_CALL_DEPTH)
                .unwrap_or_default(),
            upstream,
        })
    }

    fn redact_result(&self, host: &Host, mut frame: Value) -> Value {
        if let Some(error) = frame["error"].as_str() {
            match self.upstream {
                CallUpstream::Embedded(upstream) if upstream.is_connected() => {
                    if let Some(Ok(ops)) = host.action_ops.get() {
                        frame["error"] = json!(ops.env.redact(error.to_owned()));
                    }
                }
                CallUpstream::Embedded(upstream) => {
                    frame["error"] = json!(upstream.redact(error.to_owned()))
                }
                CallUpstream::Window {
                    action_ops: Some(ops),
                    ..
                } => frame["error"] = json!(ops.env.redact(error.to_owned())),
                CallUpstream::Window {
                    action_ops: None, ..
                } => {
                    if let Some(Ok(ops)) = host.action_ops.get() {
                        frame["error"] = json!(ops.env.redact(error.to_owned()));
                    }
                }
            }
        }

        frame
    }

    async fn storage_op(
        &self,
        here: &Artifact,
        frame: &Value,
        name: &str,
        payload: Value,
    ) -> Result<Value, String> {
        match self.upstream {
            CallUpstream::Embedded(upstream) => upstream
                .dispatch(name, payload)
                .await
                .map_err(|error| error.message),
            CallUpstream::Window { connection, .. } => {
                let mut request = json!({
                    "type": "op", "name": name, "payload": payload,
                });
                if let Some(plugin) = frame["plugin"].as_str() {
                    request["plugin"] = json!(plugin);
                }
                if let Some(caller) = frame.get("nativeCaller") {
                    request["nativeCaller"] = caller.clone();
                }
                self.attach_continuation(&mut request, false);
                match connection.request(request, self.root, here).await? {
                    Reply::Result(value) if value["error"].is_null() => Ok(value["value"].clone()),
                    Reply::Result(value) => Err(value["error"]
                        .as_str()
                        .or_else(|| value["error"]["message"].as_str())
                        .unwrap_or("Window storage operation failed")
                        .to_owned()),
                    _ => Err("Invalid window storage reply".into()),
                }
            }
        }
    }

    async fn transfer(&self, build: &Artifact, frame: &Value, name: &str) -> Value {
        let result = super::storage::transfer(
            name,
            &frame["payload"],
            |name, payload| self.storage_op(build, frame, name, payload),
            async {
                match self.upstream {
                    CallUpstream::Embedded(_) => Ok(self.bridge.leases.workspace.to_string()),
                    CallUpstream::Window { .. } => {
                        let origin = self
                            .storage_op(build, frame, "storage.origin", json!({}))
                            .await?;
                        origin
                            .as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| "The window did not supply a server HTTP origin".into())
                    }
                }
            },
        )
        .await;
        match result {
            Ok(value) => json!({"value":value}),
            Err(error) => json!({"error":format!("{error:#}")}),
        }
    }

    /// Native-only continuation. No arguments, including paths, MCP secrets
    /// or local action results, pass through the workspace or the window.
    async fn nested_action(
        &self,
        grant: &Arc<crate::local::database::Grant>,
        root: &Artifact,
        name: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let (plugin, method) = name.split_once('/').ok_or("Invalid action name")?;
        let depth = next_call_depth(self.action_depth + self.ancestors.len() - 1, name)?;
        let build = grant.artifact(plugin)?;
        let lease = self.bridge.leases.get(&build)?;
        let action = self.action.ok_or("Missing root action")?;
        let bridge = self.bridge.child(
            format!("{}/{action}", root.id),
            root.code_hash.clone(),
            &lease,
        );
        let frame = json!({
            "type":"invoke", "fn":method, "args":args,
            "note":{"thread":self.thread.get(), "depth":depth},
        });
        let result = Box::pin(invoke_root(self.pool, &bridge, self.root, &lease, frame)).await?;
        Ok(match action_value(result) {
            Ok(value) => json!({"value":value}),
            Err(error) => json!({"error":error.details.unwrap_or_else(||json!(error.message))}),
        })
    }

    async fn direct_operation(
        &self,
        grant: &Arc<crate::local::database::Grant>,
        host: &Host,
        name: String,
        frame: &mut Value,
    ) -> Result<Option<Value>, String> {
        if name == "plugin.call" && frame["payload"]["kind"] == "action" && !grant.embedded() {
            let target = frame["payload"]["name"]
                .as_str()
                .ok_or("Missing action name")?;
            let route = grant
                .nested
                .get(&host.build.id)
                .and_then(|actions| actions.get(target));
            match route {
                Some(server::protocol::ActionTarget::Caller) => {
                    return self
                        .nested_action(grant, &host.build, target, &frame["payload"]["args"])
                        .await
                        .map(Some);
                }
                Some(server::protocol::ActionTarget::Server) => {}
                _ => return Ok(None),
            }
        }
        let call = server::machine_wire::RunnerOperation {
            parents: self.bridge.parents.clone(),
            plugin: host.build.id.clone(),
            build: host.build.code_hash.clone(),
            root: self.action.ok_or("Missing root action")?.to_owned(),
            thread: self.thread.get().cloned(),
            depth: self.action_depth + self.ancestors.len() - 1,
            name,
            payload: frame["payload"].take(),
        };
        grant.workspace_operation(&host.build, call).await.map(Some)
    }

    async fn granted_operation(
        &self,
        host: &Host,
        frame: &mut Value,
        invocation: &Invocation<'_>,
    ) -> Result<Option<Value>, String> {
        if let Some(grant) = &self.bridge.grant {
            if grant.owns_operation(frame) {
                return grant
                    .operation(&host.build, frame, &self.scope)
                    .await
                    .map(Some);
            }
            if frame["name"] == "plugin.call"
                && frame["payload"]["kind"] == "action"
                && frame["payload"]["on"] == "server"
                && let Some(target) = frame["payload"]["name"].as_str()
                && grant
                    .nested
                    .get(&host.build.id)
                    .and_then(|actions| actions.get(target))
                    == Some(&server::protocol::ActionTarget::Server)
            {
                // Explicit server placement may only confirm a server action
                // already admitted for this caller. Never retarget a local one.
                frame["payload"]
                    .as_object_mut()
                    .expect("action payload")
                    .remove("on");
            }
            if grant.auth.user.role == server::identity::Role::Owner
                && matches!(self.upstream, CallUpstream::Window { .. })
                && matches!(
                    invocation,
                    Invocation::Root | Invocation::WindowAction { .. }
                )
                && frame["payload"].get("on").is_none()
                && let Some(
                    name @ ("plugin.call" | "functions.list" | "functions.call"
                    | "callerGrant.mint" | "callerGrant.revoke"),
                ) = frame["name"].as_str()
            {
                return self
                    .direct_operation(grant, host, name.to_owned(), frame)
                    .await;
            }
            if frame["name"] == "auth.current"
                && matches!(self.upstream, CallUpstream::Window { .. })
            {
                let mut auth = json!(grant.auth);
                if frame["payload"]["call"] != true {
                    return Ok(Some(json!({"value": auth})));
                }
                self.attach_continuation(frame, true);
                if let Invocation::WindowAction { plan, .. } = invocation {
                    auth["hookPoints"] = json!(plan.point_names().collect::<Vec<_>>());
                }
                auth["depth"] = json!(self.action_depth + self.ancestors.len() - 1);
                if let Some(thread) = self.thread.get() {
                    auth["threadId"] = json!(thread);
                }
                return Ok(Some(json!({"value":auth})));
            }
        } else if frame["name"] == "runner.flush"
            || (frame["name"] == "plugin.call" && frame["payload"]["placement"] == "runner")
            || (frame["name"] == "plugin.call"
                && self
                    .pool
                    .databases
                    .current(&self.bridge.leases.workspace)
                    .is_some_and(|g| g.owns_operation(frame)))
        {
            return Err("Runner database requires an authenticated binding".into());
        }
        Ok(None)
    }

    fn identify_caller(
        &self,
        host: &Host,
        frame: &mut Value,
        invocation: &Invocation<'_>,
    ) -> Result<(), String> {
        // Only a native nested dispatch can establish a new root identity
        // on the outer action's socket. Never forward a plugin's own claim.
        frame
            .as_object_mut()
            .ok_or("Malformed operation")?
            .remove("nativeCaller");
        if !self.bridge.parents.is_empty()
            && matches!(
                invocation,
                Invocation::Root | Invocation::WindowAction { .. }
            )
        {
            frame["plugin"] = json!(host.build.id);
            frame["nativeCaller"] = json!(host.build);
        } else if frame["plugin"].is_null() && self.ancestors.len() > 1 {
            frame["plugin"] = json!(host.build.id);
        }
        Ok(())
    }

    async fn operation(
        &self,
        here: &Peer,
        mut frame: Value,
        opening: Option<OpenChannel<'_>>,
        invocation: &Invocation<'_>,
    ) -> Result<Value, String> {
        let host = &here.host;
        host.authorize(&frame["plugin"])?;
        if let Some(value) = self.granted_operation(host, &mut frame, invocation).await? {
            return Ok(value);
        }
        self.identify_caller(host, &mut frame, invocation)?;
        if let Some(name @ ("storage.uploadFile" | "storage.downloadTo")) = frame["name"].as_str() {
            return Ok(self.transfer(&host.build, &frame, name).await);
        }
        if let Some(name) = frame["name"].as_str()
            && (name == "action.env" || name.starts_with("crypto."))
            && !matches!(self.upstream, CallUpstream::Embedded(upstream) if !upstream.is_connected())
        {
            let ops = host
                .action_ops
                .get_or_init(|| WindowActionOps::new(self.pool, &host.build))
                .as_ref()
                .map_err(Clone::clone)?;
            return Ok(
                match ops
                    .operations
                    .dispatch(name, frame["payload"].clone())
                    .await
                {
                    Ok(value) => json!({"value":value}),
                    Err(error) => json!({"error":ops.env.redact(error)}),
                },
            );
        }

        let window = match self.upstream {
            CallUpstream::Embedded(upstream) => {
                return self
                    .embedded_operation(upstream, here, frame, opening)
                    .await;
            }
            CallUpstream::Window { connection, .. } => connection,
        };
        let wants_note = frame["name"] == "auth.current" && frame["payload"]["call"] == true;
        self.attach_continuation(&mut frame, wants_note);
        let reply = window
            .request(frame.clone(), self.root, &host.build)
            .await?;
        let lease = match reply {
            Reply::Route(lease) => Some(lease),
            // An admitted call can use its own build while that build drains.
            // Reuse the running host without starting or leasing it again.
            Reply::Here => None,
            Reply::Result(mut value) => {
                if wants_note && value["value"].is_object() {
                    let note = value["value"].as_object_mut().expect("object checked");
                    note.remove("threadId");
                    if let Some(thread_id) = self.thread.get() {
                        note.insert("threadId".into(), json!(thread_id));
                    }
                    value["value"]["depth"] = json!(self.action_depth + self.ancestors.len() - 1);
                    if let Invocation::WindowAction { plan, .. } = invocation {
                        value["value"]["hookPoints"] =
                            json!(plan.point_names().collect::<Vec<_>>());
                    }
                }
                return Ok(value);
            }
        };
        self.invoke(
            lease.as_deref(),
            here,
            frame,
            opening,
            self.thread.get().map(String::as_str),
            None,
        )
        .await
    }

    async fn embedded_operation(
        &self,
        upstream: &server::RunnerActionUpstream,
        here: &Peer,
        mut frame: Value,
        opening: Option<OpenChannel<'_>>,
    ) -> Result<Value, String> {
        let name = frame["name"].as_str().ok_or("Missing host operation")?;
        let payload = &frame["payload"];
        let value = match name {
            "local.contracts" => upstream.local_contracts(payload).await?,
            "local.contract.call" | "local.contract.describe" => {
                let plugin = payload["plugin"]
                    .as_str()
                    .ok_or("Missing provider plugin")?;
                let label = contract_target_name(plugin, payload);
                let route = upstream.local_contract(&label, payload).await?;
                let artifact = Artifact {
                    id: plugin.to_owned(),
                    entry_hash: route.entry_hash,
                    code_hash: route.code_hash,
                };
                let lease = if artifact == here.host.build {
                    None
                } else {
                    Some(self.bridge.leases.get(&artifact)?)
                };
                return self
                    .invoke(
                        lease.as_deref(),
                        here,
                        frame,
                        opening,
                        None,
                        Some(&route.upstream),
                    )
                    .await;
            }
            _ => {
                let operation = name.to_owned();
                match upstream.dispatch(&operation, frame["payload"].take()).await {
                    Ok(value) => value,
                    Err(error) => {
                        return Ok(
                            json!({"error": error.details.unwrap_or_else(|| json!(error.message))}),
                        );
                    }
                }
            }
        };
        Ok(json!({"value":value}))
    }

    fn attach_continuation(&self, frame: &mut Value, wants_note: bool) {
        let Some(fields) = frame.as_object_mut() else {
            return;
        };
        fields.remove("continuation");
        // The host dispatcher identifies a typed ID before running the handler.
        // Check it against the admitted arguments and retain the first thread in Rust.
        let candidate = fields.remove("threadId");
        if wants_note
            && self.thread.get().is_none()
            && let Some(thread) = candidate.as_ref().and_then(Value::as_str)
            && thread.starts_with(CHAT_THREAD_ID_PREFIX)
            && contains_string(self.args, thread)
        {
            let _ = self.thread.set(thread.to_owned());
        }

        if matches!(
            fields.get("name").and_then(Value::as_str),
            Some(
                "plugin.call"
                    | "functions.list"
                    | "functions.call"
                    | "callerGrant.mint"
                    | "callerGrant.revoke"
                    | "machines.list"
                    | "storage.get"
                    | "storage.byPath"
                    | "storage.list"
                    | "storage.url"
                    | "storage.upload"
            )
        ) {
            let mut continuation = json!({
                "depth": self.action_depth + self.ancestors.len() - 1,
                "thread": self.thread.get(),
            });
            if let Some(scope) = self.hook_scope {
                continuation["hookScope"] = json!(scope);
            }
            if let Some(proof) = self.window_proof {
                continuation["proof"] = json!(proof);
            }
            fields.insert("continuation".into(), continuation);
        }
    }

    async fn invoke(
        &self,
        lease: Option<&Lease>,
        here: &Peer,
        mut frame: Value,
        opening: Option<OpenChannel<'_>>,
        thread_id: Option<&str>,
        upstream: Option<&server::RunnerActionUpstream>,
    ) -> Result<Value, String> {
        let Self {
            pool,
            bridge,
            root,
            ancestors,
            ..
        } = *self;
        let mut target = frame["payload"].take();
        let args = if frame["name"] == "local.contract.call" {
            target
                .as_object_mut()
                .and_then(|payload| payload.remove("args"))
                .filter(Value::is_array)
                .ok_or("Local contract arguments must be plain data in an array")?
        } else {
            Value::Null
        };
        if opening.is_some() {
            target["channel"] = json!(true);
        } else if let Some(target) = target.as_object_mut() {
            target.remove("channel");
        }
        let artifact = lease.map_or(&here.host.build, |lease| &lease.build);
        let name = contract_target_name(&artifact.id, &target);
        next_call_depth(self.action_depth + ancestors.len() - 1, &name)?;
        if lease.is_some() && ancestors.contains(&artifact.id) {
            return Err(format!(
                "Local contract call cycle or depth limit at plugin {}",
                artifact.id
            ));
        }
        let frame = json!({
            "type":"invoke", "fn":"", "contract":target, "args":args, "threadId":thread_id, "hookScope":self.hook_scope, "actionDepth":self.action_depth, "windowProof":self.window_proof,
        });
        let mut ancestors = ancestors.to_vec();
        ancestors.push(artifact.id.clone());
        let other = match lease {
            None => here.host.clone(),
            Some(lease) => match pool.host(&lease.build, &lease.slot, true).await {
                Ok(other) => other,
                Err(error) => return Ok(json!({"error":error, "unavailable":true})),
            },
        };
        let response = if let Some(open) = &opening {
            let _slot = pool
                .linked
                .try_acquire()
                .map_err(|_| too_many_turns(TURN_CAPACITY))?;
            let origin = Peer {
                channel: Some(open.id),
                ..here.clone()
            };
            let response = tokio::select! {
                biased;
                () = open.channel.closed.cancelled() => return Err("Local contract channel closed".into()),
                response = Box::pin(run(pool, bridge, root, &other, frame, &ancestors, Invocation::Linked {
                    origin,
                    channel: &open.channel,
                    upstream,
                })) => response,
            };
            if response.is_ok() {
                open.keep_program_control();
            }
            response
        } else {
            Box::pin(run(
                pool,
                bridge,
                root,
                &other,
                frame,
                &ancestors,
                Invocation::Ordinary { upstream },
            ))
            .await
        };
        Ok(provider_result(response, &artifact.id, opening.is_some()))
    }
}

fn provider_result(response: Result<Value, String>, plugin: &str, linked: bool) -> Value {
    let response = match response {
        Ok(response) => response,
        Err(error) => return json!({"error":error, "unavailable":true}),
    };
    if let Some(error) = response["error"].as_str() {
        // An agent's error becomes the persisted turn reason.
        let error = if linked {
            error.to_owned()
        } else {
            format!("Plugin {plugin}: {error}")
        };
        return json!({"error":error, "providerError":true});
    }
    json!({"value":response["value"]})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn build(id: String) -> Artifact {
        Artifact {
            id,
            entry_hash: String::new(),
            code_hash: String::new(),
        }
    }

    #[tokio::test]
    async fn continuation_uses_only_the_admitted_ancestry_and_thread() {
        let pool = Pool::new(
            Default::default(),
            Default::default(),
            CancellationToken::new(),
        );
        let (output, _) = mpsc::channel(1);
        let window = Arc::new(WindowUpstream::new(output));
        let bridge = Bridge {
            parents: Vec::new(),
            budget: engine::HookBudget::default(),
            grant: None,
            leases: Arc::new(Leases::new(&pool, "".into())),
            retiring: CancellationToken::new(),
            source_retiring: None,
            upstream: Upstream::Window(window.clone()),
        };
        let route = CallRoute {
            scope: uuid::Uuid::new_v4().to_string(),
            action: None,
            pool: &pool,
            bridge: &bridge,
            root: 1,
            ancestors: &["first".into(), "second".into()],
            thread: OnceLock::new(),
            action_depth: 0,
            hook_scope: None,
            window_proof: None,
            args: &json!({"selection": "chat/threads:admitted"}),
            upstream: CallUpstream::Window {
                connection: &window,
                action_ops: None,
            },
        };
        let mut auth = json!({
            "name": "auth.current",
            "payload": {"call": true},
            "continuation": {"depth": 0, "thread": "chat/threads:forged"},
            "threadId": "chat/threads:forged",
        });
        route.attach_continuation(&mut auth, true);
        assert_eq!(
            auth,
            json!({"name": "auth.current", "payload": {"call": true}})
        );
        assert!(route.thread.get().is_none());

        let mut query = json!({
            "name": "plugin.call",
            "continuation": {"depth": 0, "thread": "chat/threads:forged"},
            "threadId": "chat/threads:forged",
        });
        route.attach_continuation(&mut query, false);
        assert_eq!(
            query,
            json!({"name": "plugin.call", "continuation": {"depth": 1, "thread": null}})
        );
    }

    #[tokio::test]
    async fn a_full_process_pool_reports_a_hook_provider_as_unavailable() {
        let pool = Pool::new(
            Default::default(),
            Default::default(),
            CancellationToken::new(),
        );
        let (output, _) = mpsc::channel(1);
        let window = Arc::new(WindowUpstream::new(output));
        let bridge = Bridge {
            parents: Vec::new(),
            budget: engine::HookBudget::default(),
            grant: None,
            leases: Arc::new(Leases::new(&pool, "".into())),
            retiring: CancellationToken::new(),
            source_retiring: None,
            upstream: Upstream::Window(window.clone()),
        };
        for index in 0..WORKER_CAPACITY {
            bridge.leases.get(&build(format!("busy-{index}"))).unwrap();
        }
        let (answer, response) = oneshot::channel();
        lock(&window.pending).insert(
            1,
            Pending {
                target: Some(Target::Other("hook".into())),
                answer,
            },
        );
        window.route(
            &bridge.leases,
            &json!(1),
            json!({"id":"hook", "entryHash":"", "codeHash":""}),
        );
        let Reply::Result(value) = response.await.unwrap() else {
            panic!("a full pool cannot lease a hook provider");
        };
        assert_eq!(
            value,
            json!({
                "error": "Plugin hook process: local plugin process limit reached",
                "unavailable": true,
            })
        );
        pool.stopping.cancel();
        pool.wait().await;
    }
}
