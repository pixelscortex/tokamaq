//! Nested workspace calls from a personal Runner. No window message grants
//! private plugin authority; the native bridge admits one operation at a time.
use super::*;
use crate::{
    RunnerActionUpstream,
    actions::{
        self, ActionContext,
        database_link::{direct_build, nested_build},
    },
    identity::{AuthContext, CallNote, Role},
    machine_wire::RunnerOperation,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

pub(crate) struct Admission {
    auth: AuthContext,
    call: RunnerOperation,
    lifetime: CancellationToken,
    session: CancellationToken,
    reply: oneshot::Sender<Result<(RunnerActionUpstream, RunnerOperation), String>>,
}

impl Server {
    /// Only native code and the authenticated /machine handler enter here.
    /// Drop (including cancellation of an in-flight machine RPC) retires the
    /// nested call without transferring a reusable capability to its caller.
    pub(crate) async fn runner_operation(
        &self,
        auth: &AuthContext,
        call: RunnerOperation,
    ) -> Result<Json, String> {
        if auth.is_on_this_machine() {
            return Err("A connected Runner requires an issued device".into());
        }
        let link = self.runner.database_link(auth, &auth.device.id)?;
        let lease = link.action_lease(&self.runner.generation(), auth, &call.plugin)?;
        self.scoped_operation(auth, call, lease).await
    }

    pub async fn local_runner_operation(
        &self,
        auth: &AuthContext,
        call: RunnerOperation,
        session: CancellationToken,
    ) -> Result<Json, String> {
        if !auth.is_on_this_machine() {
            return Err("Expected an embedded Runner".into());
        }
        self.scoped_operation(auth, call, session).await
    }

    async fn scoped_operation(
        &self,
        auth: &AuthContext,
        call: RunnerOperation,
        session: CancellationToken,
    ) -> Result<Json, String> {
        // An embedded caller grant survives its mint RPC. Bind it to the
        // supplied Runner lifetime, never to this operation's drop guard.
        let lifetime = session.child_token();
        let _retire = lifetime.clone().drop_guard();
        let (reply, result) = oneshot::channel();
        let request = Admission {
            auth: auth.clone(),
            call,
            lifetime: lifetime.clone(),
            session,
            reply,
        };
        admit(&self.commands, Command::RunnerScope(Box::new(request)))
            .map_err(|e| e.to_string())?;
        let (upstream, call) = result.await.map_err(|_| "Workspace closed")??;
        tokio::select! {
            biased;
            () = lifetime.cancelled() => Err("Runner binding lost".into()),
            result = upstream.dispatch(&call.name, call.payload) => Ok(match result {
                Ok(value) => json!({"value":value}),
                Err(error) => json!({"error":error.details.unwrap_or_else(|| json!(upstream.redact(error.message)))}),
            }),
        }
    }
}

impl Coordinator {
    pub(super) fn admit_runner_scope(&self, request: Admission) {
        let Admission {
            auth,
            call,
            lifetime,
            session,
            reply,
        } = request;
        let result = self.direct_upstream(&auth, &call, lifetime, session);
        let _ = reply.send(result.map(|upstream| (upstream, call)));
    }

    fn direct_upstream(
        &self,
        auth: &AuthContext,
        call: &RunnerOperation,
        lifetime: CancellationToken,
        session: CancellationToken,
    ) -> Result<RunnerActionUpstream, String> {
        if !auth.is_person()
            || lifetime.is_cancelled()
            || call.depth >= tokamaq_worker::MAX_CALL_DEPTH
        {
            return Err("Invalid Runner continuation".into());
        }
        if !auth.is_on_this_machine() {
            // A device bearer authenticates the account, not the native binary.
            // Only the owner (already trusted to install workspace code) can
            // assert a private root here. Ordinary members keep public routes.
            if auth.user.role != Role::Owner {
                return Err("Direct workspace operations require an owner Runner".into());
            }
            let link = self.runner.database_link(auth, &auth.device.id)?;
            if &link.current(&self.plugins)? != auth {
                return Err("Runner binding lost".into());
            }
        }
        match call.name.as_str() {
            "plugin.call"
                if call.payload["placement"] != "runner" && call.payload.get("on").is_none() => {}
            "functions.list" | "functions.call" | "callerGrant.revoke" => {}
            "callerGrant.mint" if auth.is_on_this_machine() => {}
            "callerGrant.mint" => return Err(actions::caller_grants::CONNECTED_RUNNER_ERROR.into()),
            _ => return Err("Operation unavailable to direct Runner actions".into()),
        }
        let loaded = self.plugins.as_ref().ok_or("Plugin catalog unavailable")?;
        let root = format!("{}/{}", call.plugin, call.root);
        if !valid_origin(loaded, call, &root) {
            return Err("Unknown or retired direct Runner action".into());
        }
        let mut note = CallNote::from_runner_parent(auth, call.depth, call.thread.clone())?;
        note.session_revoked = Some(session);
        let environment = Arc::new(crate::environment::Snapshot::new(
            Some(loaded),
            Some(&call.plugin),
        ));
        let upstream = actions::operations(
            self.commands.clone(),
            Some(loaded.clone()),
            Some(call.plugin.clone()),
            environment,
            self.action_process()?.clone(),
            ActionContext {
                note,
                runner: self.runner.clone(),
                lifetime: Some(lifetime),
                qualified: Some(root),
                dispatch: None,
            },
        )
        .map_err(|e| e.to_string())?;
        Ok(RunnerActionUpstream::embedded(upstream))
    }
}

fn valid_origin(loaded: &crate::plugins::Loaded, call: &RunnerOperation, root: &str) -> bool {
    if call.parents.len() > call.depth {
        return false;
    }
    let mut parent = None;
    let steps = call
        .parents
        .iter()
        .map(|(name, hash)| (name.as_str(), hash.as_str()))
        .chain(std::iter::once((root, call.build.as_str())));
    for (name, build) in steps {
        let expected = match parent {
            None => direct_build(loaded, name),
            Some(action) => nested_build(loaded, action, name),
        };
        if expected != Some(build) {
            return false;
        }
        parent = Some(name);
    }
    root.split_once('/')
        .is_some_and(|(owner, _)| owner == call.plugin)
}
