//! One invocation's SDK capabilities, including its explicit caller identity.
//! No SQL or client reaches JavaScript. Futures are boxed at the database boundary to keep the
//! embedded engine's large debug futures off the QuickJS runtime's native stack.

use crate::data::{self, DataSpace, Order, Table, Transaction, json_equal, json_object};
use crate::identity::CallNote;
use crate::protocol::{CallError, failure_kind};
use crate::storage::{Folder, RecordTables, Removed};
use engine::{Bundle, Determinism, ModuleCall, OpRegistry, Pool};
use serde_json::{Value as Json, json};
use std::sync::Arc;
use tokamaq_telemetry::tracing::{Instrument as _, Span};
use tokio::sync::{Mutex, OwnedMutexGuard};

pub(crate) use crate::data::ReadSet;

type SharedTransaction = Arc<Mutex<Option<Transaction>>>;
type TimeoutLabel = Arc<dyn Fn() -> engine::CallError + Send + Sync>;
type Failure = Arc<std::sync::Mutex<Option<engine::CallError>>>;

#[derive(Clone)]
struct TransactionContext {
    shared: SharedTransaction,
    observations: Arc<Mutex<Observations>>,
    failure: Failure,
    /// The innermost called function that failed, e.g. the tool behind MCP's relay.
    failed_in: Arc<std::sync::Mutex<Option<String>>>,
    span: Span,
    trigger_failure: Failure,
    active_stages: Arc<std::sync::Mutex<Vec<TimeoutLabel>>>,
    reads: Arc<Mutex<ReadSet>>,
    machines: Arc<crate::actions::Machines>,
    storage: RecordTables,
    removed_files: Arc<Mutex<Vec<String>>>,
}

impl TransactionContext {
    fn new(
        tx: Transaction,
        machines: Arc<crate::actions::Machines>,
        storage: RecordTables,
    ) -> Self {
        Self {
            shared: Arc::new(Mutex::new(Some(tx))),
            observations: Arc::default(),
            failure: Arc::default(),
            failed_in: Arc::default(),
            span: Span::current(),
            trigger_failure: Arc::default(),
            active_stages: Arc::default(),
            reads: Arc::default(),
            machines,
            storage,
            removed_files: Arc::default(),
        }
    }

    fn poison(&self, error: engine::CallError) {
        self.failure
            .lock()
            .expect("failure lock")
            .get_or_insert(error);
    }

    fn function_failed(&self, span: &Span, name: &str, error: engine::CallError) {
        tokamaq_telemetry::plugin_outcome(span, "error");
        // Inner calls fail first, so the first name is where it threw.
        self.failed_in
            .lock()
            .expect("failed function lock")
            .get_or_insert_with(|| name.to_owned());
        self.poison(error);
    }

    fn trigger_failed(&self) -> Option<engine::CallError> {
        self.trigger_failure
            .lock()
            .expect("trigger failure lock")
            .clone()
    }

    fn stage_scope(&self) -> Self {
        Self {
            observations: Arc::default(),
            failure: Arc::default(),
            failed_in: Arc::default(),
            ..self.clone()
        }
    }

    fn result(
        &self,
        result: Result<Json, CallError>,
        mutation: bool,
        observed: &Observations,
    ) -> Result<Json, CallError> {
        let result = self
            .trigger_failed()
            .map_or(result, |error| Err(error.into()));
        let nested = self.failure.lock().expect("failure lock").clone();
        if mutation && let Some(error) = nested.as_ref().filter(|error| error.details.is_some()) {
            Err(error.clone().into())
        } else {
            result.and_then(|value| {
                if let Some(error) = &observed.error {
                    Err(error.clone().into())
                } else if let Some(error) = nested {
                    Err(error.into())
                } else {
                    Ok(value)
                }
            })
        }
    }

    fn call_error(&self, error: engine::Error) -> CallError {
        if matches!(error, engine::Error::Timeout { phase: "call" })
            && let Some(stage) = self
                .active_stages
                .lock()
                .expect("active stages lock")
                .last()
        {
            return stage().into();
        }
        engine::CallError::from(error).into()
    }
}

#[derive(Default)]
struct Observations {
    // Boundary errors must poison the call even when feature code catches them.
    error: Option<String>,
    conflict: bool,
}

// Dropping a pending SDK request does not retract a statement already sent to
// its transaction actor. If JS returns without awaiting it, poison the WHOLE
// invocation; otherwise COMMIT could save a write whose footprint was never
// recorded. Rollback is queued after those statements on the same transaction.
struct Operation<'a> {
    observed: tokio::sync::MutexGuard<'a, Observations>,
    completed: bool,
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.observed.error = Some("host operation abandoned before completion".into());
            self.observed.conflict = false;
        }
    }
}

pub(crate) struct Call {
    pub result: Result<Json, CallError>,
    pub reads: ReadSet,
    pub conflict: bool,
}

pub(crate) struct Invocation<'a> {
    pub bundle: Option<Arc<Bundle>>,
    pub name: &'a str,
    pub args: Json,
    pub mutation: bool,
    pub space: &'a DataSpace,
    pub plugins: Option<Arc<crate::plugins::Loaded>>,
    pub determinism: Determinism,
    pub note: CallNote,
    pub machines: Arc<crate::actions::Machines>,
    pub storage: RecordTables,
    pub storage_folder: &'a Folder,
}

pub(crate) async fn invoke(db: &data::Database, pool: &Pool, invocation: Invocation<'_>) -> Call {
    if invocation.name.ends_with("/publication:receive") {
        return Call {
            conflict: false,
            result: Err("publication receivers can only be invoked by the host".into()),
            reads: ReadSet::new(),
        };
    }
    let tx = if invocation.mutation {
        Box::pin(db.begin()).await
    } else {
        Box::pin(db.read_only()).await
    };
    match tx {
        Ok(tx) => invoke_transaction(tx, pool, invocation).await.0,
        Err(e) => Call {
            conflict: e.is_retryable_conflict(),
            result: Err(e.to_string().into()),
            reads: ReadSet::new(),
        },
    }
}

/// Time one query or mutation, and report it with its stack when it throws.
pub(crate) async fn invoke_transaction(
    tx: Transaction,
    pool: &Pool,
    invocation: Invocation<'_>,
) -> (Call, bool) {
    let kind = if invocation.mutation {
        "mutation"
    } else {
        "query"
    };
    let (plugin, function) = invocation
        .name
        .split_once('/')
        .unwrap_or(("", invocation.name));
    let span = tokamaq_telemetry::plugin_span(kind, plugin, function);
    let (call, rejected, failed_in) = run_transaction(tx, pool, invocation)
        .instrument(span.clone())
        .await;
    match &call.result {
        // The caller retries a conflict, so it is not a failure.
        Err(_) if call.conflict => tokamaq_telemetry::plugin_outcome(&span, "conflict"),
        Err(error) => {
            let (plugin, function) = failed_in
                .as_deref()
                .and_then(|name| name.split_once('/'))
                .unwrap_or((plugin, function));
            tokamaq_telemetry::plugin_failure(&span, kind, plugin, function, &error.to_string());
        }
        Ok(value) if failure_kind(value).is_some() => {
            tokamaq_telemetry::plugin_outcome(&span, "rejected");
        }
        Ok(_) => tokamaq_telemetry::plugin_outcome(&span, "ok"),
    }
    (call, rejected)
}

/// Publication stages a projection and a writer receipt before running its
/// private authorization/summary hook. Both commit only if the hook succeeds.
async fn run_transaction(
    tx: Transaction,
    pool: &Pool,
    invocation: Invocation<'_>,
) -> (Call, bool, Option<String>) {
    let Invocation {
        bundle,
        name,
        args,
        mutation,
        space,
        plugins,
        determinism,
        note,
        machines,
        storage,
        storage_folder,
    } = invocation;
    let note = match plugins.as_ref().and_then(|loaded| loaded.targets.get(name)) {
        Some(target) => note.with_root_args(&target.args, &args),
        None => note,
    };
    let target_name = name;
    let (bundle, name, space, graph) = resolve_invocation(bundle, name, space, plugins);
    let context = TransactionContext::new(tx, machines, storage);

    let ops = operations(
        context.clone(),
        space,
        mutation,
        graph,
        CallContext {
            determinism: Some(determinism),
            note,
            scope: CallScope::default(),
            qualified: Some(target_name.to_owned()),
            span: context.span.clone(),
        },
    );
    let result = match pool.submit(bundle, "invoke", json!({"name":name,"args":args}), ops) {
        Ok(call) => call.await,
        Err(error) => Err(error),
    };
    // Keep operational failures distinct until we know whether the receiver
    // actually refused the write. Mapping to CallError erases overloads,
    // termination and timeout information.
    // invoke_export wraps thrown JS receiver errors in Error::Call too.
    let refused = matches!(
        &result,
        Err(engine::Error::JavaScript { .. }
            | engine::Error::InvalidInput(_)
            | engine::Error::Call(_))
    );
    let result = result.map_err(|error| context.call_error(error));

    let tx = context
        .shared
        .lock()
        .await
        .take()
        .expect("only invocation owner finishes");

    let mut observed = context.observations.lock().await;

    let result = context.result(result, mutation, &observed);
    // A commit error can have unknown outcome. Only business rejection is
    // terminal; all failures after entering commit need a receipt lookup.
    let rejected = (refused && observed.error.is_none())
        || result
            .as_ref()
            .is_ok_and(|value| failure_kind(value).is_some());
    let result = finish_transaction(tx, result, mutation, &mut observed).await;
    if mutation
        && result
            .as_ref()
            .is_ok_and(|value| failure_kind(value).is_none())
    {
        let removed = std::mem::take(&mut *context.removed_files.lock().await);
        // The metadata is committed; unlink logs any failure without changing the call result.
        let _ = Removed::files(removed).unlink(storage_folder).await;
    }
    (
        Call {
            result,
            reads: std::mem::take(&mut *context.reads.lock().await),
            conflict: observed.conflict,
        },
        rejected,
        context
            .failed_in
            .lock()
            .expect("failed function lock")
            .take(),
    )
}

type Graph = Option<(Arc<crate::plugins::Loaded>, String)>;

struct CallContext {
    determinism: Option<Determinism>,
    note: CallNote,
    scope: CallScope,
    qualified: Option<String>,
    span: Span,
}

// A child holds its parent's gate, so siblings and parent DB operations cannot
// enter its savepoint. The child has its own gate for calls made inside it.
#[derive(Clone, Default)]
struct CallScope {
    closed: Arc<Mutex<bool>>,
}

impl CallScope {
    async fn enter(self) -> Result<OwnedMutexGuard<bool>, String> {
        let closed = self.closed.lock_owned().await;
        if *closed {
            return Err("plugin call has already returned".into());
        }
        Ok(closed)
    }

    async fn close(self) {
        *self.closed.lock().await = true;
    }

    fn nest(
        self,
        child: Self,
        transaction: TransactionContext,
        mutation: bool,
        call: ModuleCall,
        span: Span,
    ) -> ModuleCall {
        let opening = transaction.clone();
        call.with_scope(
            async move {
                let guard = self.enter().await?;
                let savepoint = if mutation {
                    let mut shared = opening.shared.lock().await;
                    let tx = shared
                        .as_mut()
                        .ok_or("invocation transaction is finished")?;
                    let mark = Box::pin(tx.savepoint()).await.map_err(|e| e.to_string())?;
                    Some((mark, opening.removed_files.lock().await.len()))
                } else {
                    None
                };
                Ok((guard, savepoint))
            },
            move |(parent, savepoint), value| async move {
                let _parent = parent;
                // Settle this scope before other calls can enter the parent.
                child.close().await;
                if let Some((mark, removed_count)) = savepoint {
                    let mut shared = transaction.shared.lock().await;
                    let tx = shared
                        .as_mut()
                        .ok_or("invocation transaction is finished")?;
                    let rollback = failure_kind(&value).is_some();
                    Box::pin(tx.finish_savepoint(mark, rollback))
                        .await
                        .map_err(|e| e.to_string())?;
                    if rollback {
                        transaction
                            .removed_files
                            .lock()
                            .await
                            .truncate(removed_count);
                    }
                }
                let outcome = failure_kind(&value).map_or("ok", |_| "rejected");
                tokamaq_telemetry::plugin_outcome(&span, outcome);
                Ok(value)
            },
        )
    }
}

fn operations(
    tx: TransactionContext,
    space: DataSpace,
    writable: bool,
    graph: Graph,
    context: CallContext,
) -> Arc<OpRegistry> {
    let mut ops = OpRegistry::new();
    database_operations::register(&mut ops, &tx, &context, space, writable, &graph);

    hooks::register_point_operations(&mut ops, &tx, &graph, &context);

    let CallContext {
        note,
        determinism,
        scope,
        qualified,
        span,
    } = context;
    if let Some(inputs) = determinism {
        ops.set_determinism(inputs);
    }

    if let Some((plugins, owner)) = graph {
        storage_operations::register(&mut ops, &tx, &scope, writable, plugins.clone(), &owner);
        tx.machines
            .register_list(&mut ops, owner.clone(), &note)
            .expect("unique operation");
        crate::plugins::register_contract_list(&mut ops, plugins.clone(), owner.clone())
            .expect("unique operation");
        if let Some(hooks) = hooks::TransactionHooks::for_target(&plugins, qualified, &note, &tx) {
            ops = ops.with_transforms(hooks);
        }
        for operation in ["callerGrant.mint", "callerGrant.revoke"] {
            ops.register_sync(operation, |_| {
                Err(crate::actions::caller_grants::ACTION_ONLY_ERROR.into())
            })
            .expect("unique operation");
        }
        let list_plugins = plugins.clone();
        let list_owner = owner.clone();
        ops.register_sync("functions.list", move |_| {
            list_plugins.public_functions(&list_owner)
        })
        .expect("unique operation");
        for (operation, public) in [("plugin.call", false), ("functions.call", true)] {
            let nested = TransactionCalls {
                tx: tx.clone(),
                plugins: plugins.clone(),
                owner: owner.clone(),
                note: note.clone(),
                scope: scope.clone(),
                span: span.clone(),
                writable,
            };
            ops.register_module_call(operation, move |payload| nested.call(payload, public))
                .expect("unique operation");
        }
    }
    Arc::new(ops)
}

struct TransactionCalls {
    tx: TransactionContext,
    plugins: Arc<crate::plugins::Loaded>,
    owner: String,
    note: crate::identity::CallNote,
    scope: CallScope,
    span: Span,
    writable: bool,
}

impl TransactionCalls {
    fn call(&self, payload: Json, public: bool) -> Result<ModuleCall, engine::CallError> {
        let resolved = self.resolve(payload, public);
        if let Err(error) = &resolved {
            self.tx.poison(error.clone());
        }
        resolved
    }

    fn resolve(&self, payload: Json, public: bool) -> Result<ModuleCall, engine::CallError> {
        let Self {
            tx,
            plugins,
            owner,
            note,
            scope,
            span,
            writable,
        } = self;
        if tx.failure.lock().expect("failure lock").is_some() {
            return Err("An earlier plugin operation failed".into());
        }

        note.check_grant()?;
        let name = text(&payload, "name").map_err(|e| e.to_string())?;

        let args = field(&payload, "args").map_err(|e| e.to_string())?.clone();

        let target = if public {
            let target = plugins.public_target(owner, name, note)?;
            target.check_transaction_kind(*writable)?;
            target
        } else {
            let target = plugins.target(
                owner,
                name,
                *writable,
                payload.get("contract").and_then(Json::as_str),
            )?;
            target.kind.check_requested(&payload)?;
            note.check_anonymous_scope(&target, owner)?;
            target
        };

        if target.local_name == "publication:receive" {
            return Err("publication receivers can only be invoked by the host".into());
        }
        let child_note = note.enter(name, Some(&target.args), &args)?;

        let kind = if target.mutation {
            "mutation"
        } else {
            "query"
        };
        let (plugin, function) = name.split_once('/').unwrap_or((owner, name));
        let child_span = span.in_scope(|| tokamaq_telemetry::plugin_span(kind, plugin, function));
        let child_scope = CallScope::default();
        let ops = operations(
            tx.clone(),
            target.space,
            target.mutation,
            Some((plugins.clone(), target.owner)),
            CallContext {
                determinism: None,
                note: child_note,
                scope: child_scope.clone(),
                qualified: Some(name.to_owned()),
                span: child_span.clone(),
            },
        );
        let failed = tx.clone();
        let failed_name = format!("{plugin}/{function}");
        let failed_span = child_span.clone();
        let call = ModuleCall::new(
            target.bundle,
            "invoke",
            json!({"name":target.local_name,"args":args}),
            ops,
            move |error| failed.function_failed(&failed_span, &failed_name, error),
        );
        let call = if target.mutation {
            call
        } else {
            call.catch_structured()
        };
        Ok(scope
            .clone()
            .nest(child_scope, tx.clone(), target.mutation, call, child_span))
    }
}

mod database_filter;
mod database_operations;
use database_operations::{field, text};

mod database_queries;
pub(crate) mod hooks;
mod storage_operations;
pub(crate) mod triggers;

pub(crate) mod process_frames;

async fn finish_transaction(
    tx: Transaction,
    result: Result<Json, CallError>,
    mutation: bool,
    observed: &mut Observations,
) -> Result<Json, CallError> {
    match result {
        Ok(value) if !mutation || failure_kind(&value).is_none() => {
            match Box::pin(tx.commit()).await {
                Ok(()) => Ok(value),
                Err(error) => {
                    observed.conflict |= error.is_retryable_conflict();

                    Err(
                        format!("transaction commit failed (outcome may be unknown): {error}")
                            .into(),
                    )
                }
            }
        }
        result => match Box::pin(tx.rollback()).await {
            Ok(()) => result,
            Err(rollback) => {
                // A failed rollback is not evidence that replay is safe.
                observed.conflict = false;

                let message = format!("transaction rollback failed: {rollback}");
                Err(match result {
                    Ok(_) => message.into(),
                    Err(error) => format!("{error}; {message}").into(),
                })
            }
        },
    }
}

fn resolve_invocation(
    bundle: Option<Arc<Bundle>>,
    name: &str,
    space: &DataSpace,
    plugins: Option<Arc<crate::plugins::Loaded>>,
) -> (Arc<Bundle>, String, DataSpace, Graph) {
    let (bundle, name, space, graph) = if let Some(plugins) = plugins {
        let target = plugins
            .targets
            .get(name)
            .expect("coordinator validated target")
            .clone();
        (
            target.bundle,
            target.local_name,
            target.space,
            Some((plugins, target.owner)),
        )
    } else {
        (
            bundle.expect("legacy bundle"),
            name.to_owned(),
            space.clone(),
            None,
        )
    };

    (bundle, name, space, graph)
}

pub(crate) mod action_process;
