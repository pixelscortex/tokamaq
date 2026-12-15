use super::*;
use crate::schema::Store;
use crate::{host::action_process::Source, plugins::StartupPolicy};
use sha2::{Digest, Sha256};

struct Startup {
    bundle: Option<Arc<Bundle>>,
    legacy_action_source: Option<Arc<Source>>,
    space: DataSpace,
    descriptor: Json,
    kinds: BTreeMap<String, FunctionKind>,
    single_bundle_private: BTreeSet<String>,
    plugins: Option<Arc<crate::plugins::Loaded>>,
    plugin_root: Option<std::path::PathBuf>,
}

async fn hydrate_cloud_plugins(
    root: &std::path::Path,
    database: &Database,
) -> Result<Option<crate::plugins::install::Sources>, Error> {
    let Some(remote) = database.remote() else {
        return Ok(None);
    };
    let Some(broker) = crate::storage::StorageBroker::from_env()
        .map_err(|error| Error::Invalid(format!("Storage broker config: {error}")))?
    else {
        return Ok(None);
    };
    let sources = crate::plugins::cloud_sync::hydrate(root, &remote, &broker)
        .await
        .map_err(|error| Error::Invalid(format!("Hydrate cloud plugins: {error}")))?;
    Ok(Some(sources))
}

impl Server {
    pub async fn load(
        database: Database,
        pool: Arc<Pool>,
        bundle: Arc<Bundle>,
    ) -> Result<Self, Error> {
        Self::load_in_space(database, pool, bundle, DataSpace::default()).await
    }

    /// Kernel-selected plugin space. Callers cannot select it in request payloads.
    pub async fn load_in_space(
        database: Database,
        pool: Arc<Pool>,
        bundle: Arc<Bundle>,
        space: DataSpace,
    ) -> Result<Self, Error> {
        Self::load_standalone(database, pool, bundle, space, Store::Server).await
    }

    /// The verified local host chooses the Runner store; bundle metadata alone
    /// cannot grant access to either a local database or the workspace.
    pub async fn load_runner_in_space(
        database: Database,
        pool: Arc<Pool>,
        bundle: Arc<Bundle>,
        space: DataSpace,
    ) -> Result<Self, Error> {
        Self::load_standalone(database, pool, bundle, space, Store::Runner).await
    }

    async fn load_standalone(
        mut database: Database,
        pool: Arc<Pool>,
        bundle: Arc<Bundle>,
        space: DataSpace,
        store: Store,
    ) -> Result<Self, Error> {
        let Some(transactions) = bundle.transactions() else {
            let error = Error::Invalid(
                "QuickJS actions require a transaction bundle; rebuild the feature".into(),
            );
            return Err(startup_error(&mut database, error).await);
        };
        let inspected = async {
            let inspected = inspect(&pool, transactions.clone()).await?;

            check_placement(&inspected.descriptor, store)?;
            let legacy_action_source = if inspected
                .kinds
                .values()
                .any(|kind| *kind == FunctionKind::Action)
            {
                let source = Source::legacy(bundle)?;
                source.inspect().await?;
                Some(source)
            } else {
                None
            };
            let build = format!("{:x}", Sha256::digest(transactions.source().as_bytes()));
            initialize_standalone_schema(&database, &space, &inspected.descriptor, store, &build)
                .await?;
            Ok((inspected, legacy_action_source))
        }
        .await;

        let (
            InspectedBundle {
                mut descriptor,
                kinds,
                visibility,
            },
            legacy_action_source,
        ) = match inspected {
            Ok(inspected) => inspected,
            Err(error) => {
                return Err(startup_error(&mut database, error).await);
            }
        };
        let single_bundle_private: BTreeSet<_> = visibility
            .into_iter()
            .filter_map(|(name, visibility)| (visibility != Visibility::Public).then_some(name))
            .collect();
        // The single-bundle action bridge needs every kind for nested calls;
        // the client descriptor and routing must still omit internal functions.
        descriptor["functions"]
            .as_array_mut()
            .expect("inspected")
            .retain(|function| {
                !single_bundle_private.contains(function["name"].as_str().expect("inspected"))
            });
        Self::start(
            database,
            pool,
            Startup {
                bundle: Some(transactions),
                legacy_action_source,
                space,
                descriptor,
                kinds,
                single_bundle_private,
                plugins: None,
                plugin_root: None,
            },
        )
        .await
    }

    /// All static manifests resolve before any plugin module is evaluated.
    pub async fn load_plugins(
        database: Database,
        pool: Arc<Pool>,
        root: &std::path::Path,
    ) -> Result<Self, Error> {
        Self::load_plugin_catalog(database, pool, root, StartupPolicy::Strict).await
    }

    pub(crate) async fn load_plugin_catalog(
        mut database: Database,
        pool: Arc<Pool>,
        root: &std::path::Path,
        policy: StartupPolicy,
    ) -> Result<Self, Error> {
        let cloud_sources = match hydrate_cloud_plugins(root, &database).await {
            Ok(sources) => sources,
            Err(error) => return Err(startup_error(&mut database, error).await),
        };
        if let Err(error) = Box::pin(crate::plugins::install::recover(root, &database)).await {
            let error = Error::Invalid(format!("Recover plugin folders: {error}"));
            return Err(startup_error(&mut database, error).await);
        }
        let loaded = match crate::plugins::Catalog::read_at_startup_with_sources(
            root,
            database.directory(),
            cloud_sources,
        ) {
            Ok(catalog) => crate::plugins::Loaded::load(catalog, &pool, policy).await,
            Err(error) => Err(error),
        };

        let loaded = match loaded {
            Ok(mut loaded) => {
                async {
                    Box::pin(loaded.record_startup_grants(&database, policy)).await?;
                    Ok(Arc::new(loaded))
                }
                .await
            }
            Err(error) => Err(error),
        };

        let loaded = match loaded {
            Ok(loaded) => loaded,
            Err(error) => {
                return Err(startup_error(&mut database, error).await);
            }
        };

        let kinds = loaded.client_kinds();
        Self::start(
            database,
            pool,
            Startup {
                bundle: None,
                legacy_action_source: None,
                space: DataSpace::default(),
                descriptor: loaded.descriptor.clone(),
                kinds,
                single_bundle_private: BTreeSet::new(),
                plugins: Some(loaded),
                plugin_root: Some(root.to_owned()),
            },
        )
        .await
    }

    async fn start(
        mut database: Database,
        pool: Arc<Pool>,
        startup: Startup,
    ) -> Result<Self, Error> {
        let Startup {
            bundle,
            legacy_action_source,
            space,
            descriptor,
            kinds,
            single_bundle_private,
            plugins,
            plugin_root,
        } = startup;
        let storage = Box::pin(initialize_host_state(&database, plugins.as_deref())).await;
        let (storage_folder, storage_records) = match storage {
            Ok(storage) => storage,
            Err(error) => return Err(startup_error(&mut database, error).await),
        };
        let action_process = match action_startup() {
            Ok(process) => process,
            Err(error) => return Err(startup_error(&mut database, error).await),
        };

        let remote = database.remote();
        let backup_reader = database.backup_reader();
        let changes = database.subscribe(); // Before any initial subscription run.
        let (commands, receiver) = mpsc::channel(COMMANDS);

        let (closing, close_receiver) = mpsc::channel(1);

        let cleanup = Arc::new(Notify::new());

        let (closed_sender, closed) = watch::channel(None);

        let runner = Arc::new(crate::actions::Machines::default());
        runner
            .update_plugins(plugins.clone())
            .map_err(|error| Error::Invalid(error.to_string()))?;
        let actor = Coordinator {
            storage_folder: storage_folder.clone(),
            storage_records,
            storage_unlinks: Default::default(),
            database,
            pool,
            bundle,
            kinds,
            single_bundle_private,
            space,
            plugins,
            plugin_root,
            plugin_problems: Default::default(),
            changes,
            action_process,
            legacy_action_source,
            runner: runner.clone(),
            action_jobs: tokio::task::JoinSet::new(),
            action_cancellations: BTreeMap::new(),
            commands: commands.downgrade(),
            sessions: BTreeMap::new(),
            next_session: 0,
            cleanup: cleanup.clone(),
            closed: closed_sender,
        };
        // Owning the task, rather than a caller future, shields accepted calls
        // through COMMIT, invalidation, and ordered delivery. Client cancellation
        // does not abort finalization. Process/runtime failure remains unknown.
        tokio::spawn(actor.run(receiver, close_receiver));

        Ok(Self {
            backup_reader,
            storage_folder,
            remote,
            commands,
            closing,
            descriptor,
            runner,
            cleanup,
            closed,
        })
    }
}

async fn initialize_host_state(
    database: &Database,
    plugins: Option<&crate::plugins::Loaded>,
) -> Result<(Arc<crate::storage::Folder>, crate::storage::Records), Error> {
    let storage_error = |error: crate::storage::Error| Error::Invalid(error.to_string());
    let folder = Arc::new(
        crate::storage::Folder::open(database.directory())
            .await
            .map_err(|error| Error::Invalid(error.to_string()))?,
    );
    let mut records = Box::pin(crate::storage::Records::initialize(
        database,
        plugins.is_some(),
    ))
    .await
    .map_err(storage_error)?;
    Box::pin(window_state::initialize(database, plugins.is_some()))
        .await
        .map_err(Error::Invalid)?;
    if let Some(loaded) = plugins {
        let plugins = &loaded.catalog.removed_plugins;
        Box::pin(window_state::remove_plugins(database, plugins))
            .await
            .map_err(Error::Invalid)?;
        let removed = Box::pin(records.remove_plugins(database, plugins))
            .await
            .map_err(storage_error)?;
        // Metadata is committed; an unlink failure is logged by storage.
        let _ = removed.unlink(&folder).await;
        loaded.catalog.persist_install_order(database.directory())?;
        crate::plugins::install::persist_sources(database.directory(), &loaded.catalog.sources)?;
    }
    Ok((folder, records))
}

#[derive(Clone)]
pub(crate) struct InspectedBundle {
    pub descriptor: Json,
    pub kinds: BTreeMap<String, FunctionKind>,
    pub visibility: BTreeMap<String, Visibility>,
}

pub(crate) async fn inspect(pool: &Pool, bundle: Arc<Bundle>) -> Result<InspectedBundle, Error> {
    let descriptor = pool
        .submit(
            bundle.clone(),
            "describe",
            Json::Null,
            Arc::new(OpRegistry::new()),
        )
        .map_err(|e| Error::Invalid(e.to_string()))?
        .await
        .map_err(|e| Error::Invalid(e.to_string()))?;

    let mut kinds = BTreeMap::new();
    let mut visibility = BTreeMap::new();

    for function in descriptor
        .get("functions")
        .and_then(Json::as_array)
        .ok_or_else(|| Error::Invalid("bundle descriptor must list functions".into()))?
    {
        let name = function
            .get("name")
            .and_then(Json::as_str)
            .ok_or_else(|| Error::Invalid("invalid function name".into()))?;
        visibility.insert(name.to_owned(), Visibility::from_descriptor(function)?);
        if function
            .get("description")
            .is_some_and(|value| value.as_str().is_none_or(|value| value.len() > 1024))
        {
            return Err(Error::Invalid(
                "Function description must be a string of at most 1024 UTF-8 bytes".into(),
            ));
        }

        let kind = FunctionKind::from_wire(&function["kind"]).ok_or_else(|| {
            Error::Invalid("function kind must be query, mutation or action".into())
        })?;

        if let Some(on) = function.get("on")
            && (kind != FunctionKind::Action
                || serde_json::from_value::<ActionTarget>(on.clone()).is_err())
        {
            return Err(Error::Invalid("Invalid action target".into()));
        }

        if kinds.insert(name.to_owned(), kind).is_some() {
            return Err(Error::Invalid("duplicate function name".into()));
        }
    }

    if descriptor.get("schema").is_none() {
        return Err(Error::Invalid(
            "bundle descriptor must include schema".into(),
        ));
    }
    crate::schema::Schema::parse(&descriptor["schema"])?;

    Ok(InspectedBundle {
        descriptor,
        kinds,
        visibility,
    })
}

async fn startup_error(database: &mut Database, error: Error) -> Error {
    match Box::pin(database.close()).await {
        Ok(()) => error,
        Err(close) => Error::Invalid(format!("{error}; startup cleanup failed: {close}")),
    }
}

fn check_placement(descriptor: &Json, store: Store) -> Result<(), Error> {
    let functions = descriptor["functions"].as_array().expect("inspected");
    if store == Store::Runner
        && functions
            .iter()
            .any(|f| f["kind"] == "action" || f["placement"] != "runner")
    {
        return Err(Error::Invalid(
            "Runner database bundles may only export Runner queries and mutations".into(),
        ));
    }
    if store == Store::Server
        && functions
            .iter()
            .any(|f| f["kind"] != "action" && f["placement"] == "runner")
    {
        return Err(Error::Invalid(
            "Runner database functions cannot execute on the workspace".into(),
        ));
    }
    Ok(())
}

async fn initialize_standalone_schema(
    database: &Database,
    space: &DataSpace,
    descriptor: &Json,
    store: Store,
    build: &str,
) -> Result<(), Error> {
    let schema = crate::schema::Schema::parse(&descriptor["schema"])?;
    let mut tx = Box::pin(database.begin())
        .await
        .map_err(|e| Error::Invalid(e.to_string()))?;
    if let Err(error) = Box::pin(schema.install(&mut tx, space, store, build)).await {
        Box::pin(tx.rollback())
            .await
            .map_err(|e| Error::Invalid(format!("{error}; schema rollback failed: {e}")))?;
        return Err(error.into());
    }
    Box::pin(tx.commit())
        .await
        .map_err(|e| Error::Invalid(e.to_string()))
}

fn action_startup() -> Result<Option<Arc<crate::host::action_process::Supervisor>>, Error> {
    if tokamaq_worker::require_plugin_platform(std::env::consts::OS).is_err() {
        return Ok(None);
    }
    let host = tokamaq_worker::Process::action_host_path().map_err(Error::Invalid)?;
    let heap = tokamaq_worker::configured_action_heap_bytes().map_err(Error::Invalid)?;
    Ok(Some(crate::host::action_process::Supervisor::new(
        host, heap,
    )))
}
