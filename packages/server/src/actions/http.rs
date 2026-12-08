//! Admission for the ordinary functions called by one HTTP handler.
use super::*;
use crate::environment::Snapshot;

pub(crate) struct HttpCalls {
    pub generation: Arc<Loaded>,
    pub owner: Arc<str>,
    pub commands: mpsc::WeakSender<Command>,
    pub runner: Arc<Machines>,
    pub process: Option<Arc<Supervisor>>,
    pub grant: Option<[u8; 32]>,
}

impl HttpCalls {
    pub(crate) fn admit_grant(&mut self, value: &str) -> Option<()> {
        self.grant = Some(super::caller_grants::digest(value)?);
        self.note().ok().map(|_| ())
    }

    fn note(&self) -> Result<CallNote, &'static str> {
        let note = match &self.grant {
            Some(digest) => self
                .runner
                .resolve_caller_grant(&self.generation.catalog.plugins[&*self.owner], digest)
                .ok_or("Invalid caller grant")?,
            None => CallNote::default(),
        };
        Ok(note.for_http(self.owner.clone()))
    }

    pub(crate) fn operations(
        self,
        environment: Arc<Snapshot>,
        lifetime: CancellationToken,
    ) -> Result<OpRegistry, engine::Error> {
        let mut ops = OpRegistry::new();
        environment.register_env(&mut ops)?;
        storage::register(
            &mut ops,
            self.commands.clone(),
            self.generation.clone(),
            &self.owner,
            self.runner.clone(),
        )?;
        let calls = Arc::new(self);
        let list = calls.clone();
        let list_lifetime = lifetime.clone();
        ops.register_call("functions.list", move |_| {
            let (list, lifetime) = (list.clone(), list_lifetime.clone());
            async move {
                list.note()?;
                list.generation
                    .require_permission(&list.owner, "functions:list")?;
                let current = current_plugins(&list.commands, &lifetime).await?;
                current.public_functions(&list.owner).map_err(Into::into)
            }
        })?;
        for (operation, public) in [("plugin.call", false), ("functions.call", true)] {
            let (calls, environment, lifetime) =
                (calls.clone(), environment.clone(), lifetime.clone());
            ops.register_call(operation, move |payload| {
                let calls = calls.clone();
                let environment = environment.clone();
                let lifetime = lifetime.clone();
                async move {
                    calls
                        .call_redacted(payload, lifetime, public, &environment)
                        .await
                }
            })?;
        }
        Ok(ops)
    }

    async fn call_redacted(
        &self,
        payload: Json,
        lifetime: CancellationToken,
        public: bool,
        environment: &Snapshot,
    ) -> Result<Json, engine::CallError> {
        self.call(payload, lifetime, public).await.map_err(|error| {
            CallError::from(error)
                .map_text(|text| environment.redact(text))
                .into()
        })
    }

    async fn call(
        &self,
        payload: Json,
        lifetime: CancellationToken,
        public: bool,
    ) -> Result<Json, engine::CallError> {
        let name = payload["name"]
            .as_str()
            .ok_or("HTTP action call requires a function name")?;
        let args = payload
            .get("args")
            .ok_or("HTTP action call requires args")?
            .clone();
        let note = self.note()?;
        let loaded = if public {
            self.generation
                .require_permission(&self.owner, "functions:call")?;
            current_plugins(&self.commands, &lifetime).await?
        } else {
            self.generation.clone()
        };
        let target = if public {
            loaded.public_target(&self.owner, name, &note)?
        } else {
            let target = loaded.action_target(&self.owner, name, None)?;
            if target.owner.as_str() != &*self.owner {
                return Err("HTTP actions can only call functions in their own plugin".into());
            }
            target.kind.check_requested(&payload)?;
            target
        };
        let note = note.with_root_args(&target.args, &args);
        let owner = self.owner.to_string();
        if target.kind != FunctionKind::Action {
            let (reply, wait) = oneshot::channel();
            return NestedCall::send(
                &self.commands,
                NestedCall {
                    http_root: true,
                    public,
                    note,
                    generation: Some(loaded),
                    lifetime: Some(lifetime),
                    owner: Some(owner),
                    name: name.into(),
                    args,
                    kind: target.kind,
                    contract: None,
                    reply,
                },
                wait,
            )
            .await
            .map_err(Into::into);
        }

        self.call_action(payload, lifetime, public, note, args)
            .await
    }

    async fn call_action(
        &self,
        payload: Json,
        lifetime: CancellationToken,
        public: bool,
        note: CallNote,
        args: Json,
    ) -> Result<Json, engine::CallError> {
        let name = payload["name"].as_str().ok_or("Missing function name")?;
        let owner = self.owner.to_string();
        let loaded = current_plugins(&self.commands, &lifetime).await?;
        if !Arc::ptr_eq(&loaded, &self.generation)
            && !loaded.same_plugin(&self.generation, &self.owner)
        {
            return Err("HTTP action belongs to a retired plugin generation".into());
        }
        let target = if public {
            loaded.public_target(&self.owner, name, &note)?
        } else {
            loaded.action_target(&self.owner, name, None)?
        };
        let on = if public {
            None
        } else {
            requested_placement(&payload)?
        };
        let process = self.process.clone().ok_or("Action process unavailable")?;
        run_nested_action(
            loaded,
            target,
            self.commands.clone(),
            process,
            ActionContext {
                note,
                runner: self.runner.clone(),
                lifetime: None,
                qualified: None,
                dispatch: None,
            },
            args,
            ((!public).then_some(owner), on),
        )
        .await
    }
}
