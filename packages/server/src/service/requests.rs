use super::action_coordination::ActionCall;
use super::*;
use crate::{
    actions::Placement,
    identity::{AuthContext, CallNote},
};

struct RequestCaller {
    auth: AuthContext,
    note: CallNote,
    placement: Placement,
}

enum CallerOperation {
    Value(Json),
    Call(String, FunctionKind),
}

impl Coordinator {
    pub(super) async fn action(&mut self, session: u64, auth: SessionAuth, action: Action) {
        // Admission transfers call ownership to the coordinator. Disconnect
        // retires subscriptions and delivery, not accepted mutations waiting in
        // the command queue. Shutdown must drain those calls too.
        if !self.sessions.contains_key(&session)
            && !matches!(&action, Action::Call { .. } | Action::RunnerTransaction(_))
        {
            return;
        }

        match action {
            Action::RunnerTransaction(tx) => {
                self.runner_transaction(session, auth, tx).await;
            }
            Action::RunnerDb {
                id,
                kind,
                name,
                args,
                on,
            } => {
                if let Err(message) = self.start_runner(session, id, kind, name, args, &on) {
                    self.respond(session, id, Err(message.to_owned()));
                }
            }
            Action::Cancel(id) => self.cancel_action(session, id),
            Action::HookStage { id, scope, done } => self.hook_stage(session, id, scope, done),
            Action::Plugins(id) => {
                let result = self.catalog_page(None, 0);
                self.respond(session, id, result);
            }
            Action::PluginsPage {
                id,
                revision,
                offset,
            } => {
                let result = self.catalog_page(Some(&revision), offset);
                self.respond(session, id, result);
            }
            Action::PluginAsset {
                id,
                plugin,
                name,
                revision,
                offset,
            } => {
                self.asset_page(session, id, plugin, name, revision, offset);
            }
            Action::Call {
                id,
                name,
                args,
                kind: expected,
                local_parent,
                placement,
            } => match self.request_caller(session, auth, &name, &args, local_parent, placement) {
                Ok(caller) if name == "tokamaq:runnerBinding" => {
                    let result = self.runner_binding(session, &caller.auth, expected, &args);
                    self.respond(session, id, result.map_err(str::to_owned));
                }
                Ok(caller) if name == "tokamaq:callerOperation" => {
                    self.respond_caller_operation(session, id, caller, expected, args)
                        .await;
                }
                Ok(caller) => self.call(session, id, name, args, expected, caller).await,
                Err(error) => self.respond(session, id, Err(error)),
            },
            Action::Subscribe { id, name, args } => {
                self.subscribe(session, id, name, args).await;
            }
            Action::Unsubscribe(id) => {
                let client = self.sessions.get_mut(&session).expect("checked session");
                client.subscriptions.remove(&id);
                client.relays.remove(&id);
                self.emit(session, Event::Unsubscribed { id });
            }
        }
    }

    async fn runner_transaction(&mut self, session: u64, auth: SessionAuth, tx: RunnerTransaction) {
        let expected = if tx.mutation {
            FunctionKind::Mutation
        } else {
            FunctionKind::Query
        };
        let result = if self.plugins.is_none()
            && self.space.owner() == Some(tx.plugin.as_str())
            && self.kinds.get(&tx.name) == Some(&expected)
            && !auth.revoked.is_cancelled()
        {
            let caller = auth.caller.read().expect("auth lock").clone();
            let mut note = crate::identity::CallNote::from(Some(caller));
            note.session_revoked = Some(auth.revoked.clone());
            crate::data::publication::within_action(
                tx.scope,
                self.invoke_function_in(None, &tx.name, tx.args, tx.mutation, note),
            )
            .await
        } else {
            Err("Runner transaction is unavailable in this scope".into())
        };
        self.drain_changes();
        self.refresh().await;
        self.respond_call(session, 1, result);
    }

    fn cancel_action(&mut self, session: u64, id: u64) {
        if let Some(client) = self.sessions.get_mut(&session) {
            client.relays.remove(&id);
            client.window_notes.retain(|_, (request, _)| *request != id);
            client.hook_scopes.remove(&id);
        }
        if let Some((cancel, _)) = self.action_cancellations.get(&(session, id)) {
            cancel.cancel();
        }
    }

    fn hook_stage(&mut self, session: u64, id: u64, scope: u64, done: bool) {
        let client = self.sessions.get_mut(&session).expect("checked session");
        let allowed = if done {
            client.hook_scopes.remove(&scope).is_some()
        } else {
            client
                .hook_scopes
                .get(&scope)
                .is_some_and(|budget| budget.take())
        };
        self.respond(session, id, Ok(serde_json::json!(allowed)));
    }

    fn request_caller(
        &self,
        session_id: u64,
        session: SessionAuth,
        name: &str,
        args: &Json,
        local_parent: Option<WindowParent>,
        placement: Placement,
    ) -> Result<RequestCaller, String> {
        // A socket may already have admitted a write when its member
        // was revoked. It must not recreate rows after cleanup.
        if matches!(
            name,
            window_state::WRITE | "tokamaq:callerStorage" | "tokamaq:callerOperation"
        ) && session.revoked.is_cancelled()
        {
            return Err("Session has been revoked".into());
        }
        let auth = session.caller.read().expect("auth lock").clone();
        let mut note = if let Some(WindowParent {
            depth,
            thread,
            proof,
            hook_scope,
        }) = local_parent
            && (session.local_continuations || proof.is_some())
        {
            let args_use_caller_depth =
                name != "tokamaq:callerOperation" || args["operation"] == "functions.call";
            let (name, args) =
                if name == "tokamaq:callerOperation" && args["operation"] == "functions.call" {
                    (
                        args["payload"]["name"]
                            .as_str()
                            .ok_or("Missing public function name")?,
                        &args["payload"]["args"],
                    )
                } else {
                    (name, args)
                };
            let validator = self
                .plugins
                .as_ref()
                .and_then(|loaded| loaded.targets.get(name))
                .map(|target| target.args.as_ref());
            let client = self.sessions.get(&session_id).ok_or("Session closed")?;
            let parent = if let Some(proof) = proof {
                let (_, note) = client
                    .window_notes
                    .get(&proof)
                    .ok_or("Unknown window action continuation")?;
                note.as_window_continuation(auth.clone(), depth)
            } else {
                let mut note = CallNote::from_local_parent(&auth, depth, thread)?;
                if let Some(scope) = hook_scope {
                    let budget = client
                        .hook_scopes
                        .get(&scope)
                        .ok_or("Runner hook scope is no longer active")?;
                    note.scope_hooks(scope, budget.clone());
                }
                note
            };
            parent.check_grant()?;
            if args_use_caller_depth {
                parent
                    .enter(name, validator, args)
                    .map_err(|error| error.to_string())?
            } else {
                parent
            }
        } else {
            // A caller action in a hosted window can make public calls without
            // letting the socket supply inherited context.
            Some(auth.clone()).into()
        };
        note.session_revoked = Some(session.revoked.clone());
        Ok(RequestCaller {
            auth,
            note,
            placement,
        })
    }

    async fn call(
        &mut self,
        session: u64,
        id: u64,
        name: String,
        args: Json,
        expected: Option<FunctionKind>,
        RequestCaller {
            auth,
            note,
            placement,
        }: RequestCaller,
    ) {
        if name == "tokamaq:callerStorage" {
            let result = Box::pin(self.caller_storage(&note, expected, &args)).await;
            self.respond(session, id, result);
            return;
        }
        if name == "tokamaq:callerMachines" {
            let result = match (
                expected,
                note.window_plugin.as_deref(),
                args["plugin"].as_str(),
            ) {
                (Some(FunctionKind::Query), Some(owner), Some(plugin)) if owner == plugin => {
                    Ok(self.runner.list(owner, Some(&auth.user.id), false))
                }
                _ => Err("A matching window action continuation is required".into()),
            };
            self.respond(session, id, result);
            return;
        }
        if let Some(query) = builtin_queries::resolve(&name, &args) {
            let result = if expected.is_none_or(|kind| kind == FunctionKind::Query) {
                query.map(|read| read(&auth)).map_err(str::to_owned)
            } else {
                Err("auth caller identity requires a query".into())
            };
            self.respond(session, id, result);
            return;
        }
        if name == "tokamaq:whoami" {
            let result = if expected.is_none_or(|kind| kind == FunctionKind::Query)
                && args == serde_json::json!({})
            {
                Ok(serde_json::json!(auth.user))
            } else {
                Err("whoami requires a query with empty arguments".into())
            };
            self.respond(session, id, result);
            return;
        }
        if matches!(name.as_str(), window_state::READ | window_state::WRITE) {
            // Keep the database transaction future off the coordinator's stack.
            let result = Box::pin(window_state::call(
                &self.database,
                self.plugins.as_ref().map(|loaded| &loaded.catalog),
                &auth.user.id,
                &name,
                expected,
                args,
            ))
            .await;
            self.respond(session, id, result);
            return;
        }
        let result = match self.client_kind(&name) {
            None => Err(format!("unknown function: {name}").into()),
            Some(kind) if expected.is_some_and(|expected| expected != kind) => {
                Err("function kind does not match request".into())
            }
            Some(FunctionKind::Action) => {
                self.start_action(session, id, name, args, ActionCall { note, placement });
                return;
            }
            Some(kind) => {
                self.invoke_function_in(
                    self.plugins.clone(),
                    &name,
                    args,
                    kind == FunctionKind::Mutation,
                    note,
                )
                .await
            }
        };
        self.drain_changes();
        self.refresh().await; // Writer barrier precedes response on the SAME queue.
        self.respond_call(session, id, result);
    }

    async fn respond_caller_operation(
        &mut self,
        session: u64,
        id: u64,
        caller: RequestCaller,
        expected: Option<FunctionKind>,
        args: Json,
    ) {
        let result = Box::pin(self.caller_operation(
            session,
            id,
            caller.note,
            caller.placement,
            expected,
            args,
        ))
        .await;
        if let Some(result) = result {
            self.respond_call(session, id, result);
        }
    }

    async fn caller_operation(
        &mut self,
        session: u64,
        id: u64,
        note: CallNote,
        placement: Placement,
        expected: Option<FunctionKind>,
        args: Json,
    ) -> Option<Result<Json, CallError>> {
        let Some(loaded) = self.plugins.clone() else {
            return Some(Err("Plugin catalog unavailable".into()));
        };
        let target = (|| -> Result<_, String> {
            let owner = note
                .window_plugin
                .as_deref()
                .filter(|owner| args["plugin"].as_str() == Some(*owner))
                .ok_or("A matching caller action is required")?;
            let artifact = note
                .window_artifact
                .as_ref()
                .and_then(std::sync::Weak::upgrade)
                .filter(|artifact| {
                    loaded
                        .catalog
                        .plugins
                        .get(owner)
                        .is_some_and(|active| Arc::ptr_eq(active, artifact))
                })
                .ok_or("Caller action belongs to a retired plugin build")?;
            let payload = &args["payload"];
            match args["operation"].as_str() {
                Some("functions.list") => {
                    loaded.public_functions(owner).map(CallerOperation::Value)
                }
                Some(operation @ ("callerGrant.mint" | "callerGrant.revoke")) => {
                    if operation == "callerGrant.mint"
                        && !self.sessions[&session].auth.local_continuations
                    {
                        return Err(crate::actions::caller_grants::CONNECTED_RUNNER_ERROR.into());
                    }
                    self.runner
                        .caller_grant(&artifact, &note, operation, payload)
                        .map(CallerOperation::Value)
                }
                Some("functions.call") => {
                    let name = payload["name"]
                        .as_str()
                        .ok_or("Missing public function name")?;
                    let target = loaded.public_target(owner, name, &note)?;
                    target.kind.check_nested(expected)?;
                    Ok(CallerOperation::Call(name.to_owned(), target.kind))
                }
                _ => Err("Unknown caller action operation".to_owned()),
            }
        })();
        let (name, kind) = match target {
            Ok(CallerOperation::Call(name, kind)) => (name, kind),
            Ok(CallerOperation::Value(value)) => return Some(Ok(value)),
            Err(error) => return Some(Err(error.into())),
        };
        let payload = args["payload"]["args"].clone();
        if kind == FunctionKind::Action {
            self.start_action(
                session,
                id,
                name,
                payload,
                ActionCall {
                    note,
                    placement: placement.declared_target(),
                },
            );
            return None;
        }
        let result = self
            .invoke_function_in(
                Some(loaded),
                &name,
                payload,
                kind == FunctionKind::Mutation,
                note,
            )
            .await;
        self.drain_changes();
        self.refresh().await;
        Some(result)
    }
}
