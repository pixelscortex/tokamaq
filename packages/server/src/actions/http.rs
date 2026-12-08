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
        if target.kind != FunctionKind::Action {
            return Err("nested function kind does not match request".into());
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        data::DataSpace,
        identity::AuthContext,
        plugins::{Catalog, StartupPolicy, Target},
        service::Visibility,
    };

    #[tokio::test]
    async fn http_call_rechecks_action_kind_after_the_catalog_changes() {
        let name = "target/ops:work";
        let [previous, current] = catalogs_with_changed_target(name).await;
        let runner = Arc::new(Machines::default());
        runner.update_plugins(Some(previous.clone())).unwrap();
        runner
            .configure(
                Arc::new(crate::identity::Identities::local(None)),
                None,
                true,
            )
            .unwrap();
        let credential = runner
            .caller_grant(
                &previous.catalog.plugins["caller"],
                &CallNote::from(Some(AuthContext::local())),
                "callerGrant.mint",
                &serde_json::json!({"ttlMs":60_000}),
            )
            .unwrap();
        let (commands, rx) = mpsc::channel(2);
        let control = tokio::spawn(answer_catalog_reads(rx, [previous.clone(), current]));
        let mut calls = HttpCalls {
            generation: previous,
            owner: Arc::from("caller"),
            commands: commands.downgrade(),
            runner,
            process: None,
            grant: None,
        };
        calls.admit_grant(credential.as_str().unwrap()).unwrap();
        let error = calls
            .call(
                serde_json::json!({"name":name,"args":{}}),
                CancellationToken::new(),
                true,
            )
            .await
            .unwrap_err();
        assert_eq!(error.message, "nested function kind does not match request");
        control.await.unwrap();
    }

    async fn answer_catalog_reads(mut rx: mpsc::Receiver<Command>, generations: [Arc<Loaded>; 2]) {
        for generation in generations {
            let Some(Command::CurrentPlugins(reply)) = rx.recv().await else {
                panic!("expected a catalog read");
            };
            assert!(reply.send(Some(generation)).is_ok());
        }
    }

    async fn catalogs_with_changed_target(name: &str) -> [Arc<Loaded>; 2] {
        let root = tempfile::tempdir().unwrap();
        for (id, permissions) in [
            ("caller", vec!["functions:call", "caller-grants:manage"]),
            ("target", vec![]),
        ] {
            let folder = root.path().join(id);
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(
                folder.join("manifest.json"),
                serde_json::json!({
                    "formatVersion": 1,
                    "plugin": {"id": id, "version":"1.0.0", "permissions": permissions},
                    "entries": {},
                    "hashes": {},
                })
                .to_string(),
            )
            .unwrap();
        }
        let catalog = Catalog::read(root.path()).unwrap();
        let pool = engine::Pool::new(engine::PoolConfig::default()).unwrap();
        let mut previous = Loaded::load(catalog.clone(), &pool, StartupPolicy::Strict)
            .await
            .unwrap();
        let mut current = Loaded::load(catalog, &pool, StartupPolicy::Strict)
            .await
            .unwrap();
        let target = Target {
            owner: "target".into(),
            local_name: "ops:work".into(),
            args: Arc::new(serde_json::json!({"kind":"object","fields":{}})),
            result: None,
            derived_result_warning: None,
            points: Arc::default(),
            mutation: false,
            visibility: Visibility::Public,
            kind: FunctionKind::Action,
            on: ActionTarget::Server,
            bundle: Arc::new(
                engine::Bundle::new("export const invoke = () => null;", None).unwrap(),
            ),
            space: DataSpace::plugin("target").unwrap(),
        };
        previous.targets.insert(name.into(), target.clone());
        current.targets.insert(
            name.into(),
            Target {
                kind: FunctionKind::Query,
                ..target
            },
        );
        [Arc::new(previous), Arc::new(current)]
    }
}
