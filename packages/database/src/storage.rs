//! The storage owner has no query engine, node bootstrap, or maintenance loop.
//! Catalog IDs are resolved once at open; every application operation afterwards
//! shares its caller's storage transaction and snapshot.
use std::sync::{
    Arc, RwLock as SyncRwLock,
    atomic::{AtomicU64, Ordering},
};
use surrealdb_datastore::{
    factory::TransactionFactory, sequences::Sequences, triggers::CommitTriggers,
};
use surrealdb_idx::catalog::{DatabaseId, NamespaceId, providers::DatabaseProvider};
use surrealdb_kvs::{TransactionBuilder, TransactionType};
use surrealdb_kvs_any::{mem, surrealkv};
use tokio::sync::RwLock;

pub(super) struct StorageCore {
    pub journal: bool,
    pub factory: TransactionFactory,
    pub sequences: Sequences,
    pub ns: NamespaceId,
    pub db: DatabaseId,
    pub config: surrealdb_idx::config::IdxConfig,
    pub stores: surrealdb_idx::trees::store::IndexStores,
    pub node: uuid::Uuid,
    pub catalog_gate: Arc<RwLock<()>>,
    pub catalog_epoch: AtomicU64,
    pub write_epoch: AtomicU64,
    pub references: SyncRwLock<super::transaction::References>,
    #[cfg(feature = "remote")]
    pub remote: Option<Arc<super::remote::RemoteSync>>,
    pub remote_write_lock: Option<Arc<tokio::sync::Mutex<()>>>,
}

impl StorageCore {
    // Capture before opening the storage snapshot, never afterwards: a catalog
    // commit between those steps must cause a conservative retry, not let an
    // old snapshot claim to contain the new definitions.
    pub fn epochs(&self) -> (u64, u64) {
        (
            self.catalog_epoch.load(Ordering::Acquire),
            self.write_epoch.load(Ordering::Acquire),
        )
    }

    pub async fn open(path: Option<&str>) -> anyhow::Result<Self> {
        let builder: Box<dyn TransactionBuilder> = match path {
            None => Box::new(mem::Datastore::new(Default::default()).await?),
            Some(path) => {
                // SurrealKV sizes these for a dedicated server. A single desktop
                // can hold several independent stores; don't reserve GiBs per
                // Runner. Pass the literal path, never URI parameters.
                let config = surrealkv::SurrealKvConfig {
                    max_memtable_size: 16 * 1024 * 1024,
                    block_cache_capacity: 32 * 1024 * 1024,
                    ..Default::default()
                };
                Box::new(surrealkv::Datastore::new(path, config).await?)
            }
        };
        let factory = TransactionFactory::new(
            Arc::new(CommitTriggers::new()),
            builder,
            Arc::new(Default::default()),
        );
        let node = uuid::Uuid::new_v4();
        let sequences = Sequences::new(factory.clone(), node);
        let config = surrealdb_idx::config::IdxConfig::default();
        let stores = surrealdb_idx::trees::store::IndexStores::new(
            config.hnsw_cache_size,
            config.diskann_cache_size,
            config.graph_resolve_cache_size,
            config.fulltext_cache_size,
            config.segment_dictionary_path.clone(),
        );
        let setup = async {
            let tx = factory
                .transaction(TransactionType::Write, sequences.clone())
                .await?;
            let database = tx
                .get_or_add_db_upwards(None, "tokamaq", "tokamaq", true)
                .await?;
            tx.commit().await?;
            anyhow::Ok((database.namespace_id, database.database_id))
        }
        .await;
        match setup {
            Ok((ns, db)) => Ok(Self {
                journal: false,
                factory,
                sequences,
                ns,
                db,
                node,
                config,
                stores,
                catalog_gate: Arc::new(RwLock::new(())),
                catalog_epoch: AtomicU64::new(0),
                write_epoch: AtomicU64::new(0),
                references: SyncRwLock::default(),
                #[cfg(feature = "remote")]
                remote: None,
                remote_write_lock: None,
            }),
            Err(error) => {
                // A failed open must release the disk lock too. Retain both
                // errors when cleanup fails, because a retry may encounter it.
                match factory.shutdown().await {
                    Ok(()) => Err(error),
                    Err(cleanup) => {
                        Err(error.context(format!("startup cleanup failed: {cleanup}")))
                    }
                }
            }
        }
    }
    #[cfg(feature = "remote")]
    pub(super) async fn hydrate(
        &self,
        docs: Vec<super::remote::HydratedDoc>,
    ) -> anyhow::Result<()> {
        if docs.is_empty() {
            return Ok(());
        }
        use surrealdb_idx::catalog::{Record, providers::TableProvider};
        let tx = self
            .factory
            .transaction(TransactionType::Write, self.sequences.clone())
            .await?;
        for doc in docs {
            let row = super::Document {
                id: doc.id,
                creation_time: doc.creation_time,
                fields: doc.fields,
            };
            let rid = row.id.record();
            tx.get_or_add_tb(None, "tokamaq", "tokamaq", &rid.table, None)
                .await?;
            tx.set_record(
                self.ns,
                self.db,
                &rid.table,
                &rid.key,
                Arc::new(Record::new(row.stored())),
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Reconcile local records touched by an uncertain remote commit against
    /// authoritative remote state so the in-memory cache cannot diverge.
    #[cfg(feature = "remote")]
    pub(super) async fn reconcile_from_remote(
        &self,
        touched: &std::collections::BTreeSet<String>,
        remote: &super::remote::RemoteSync,
    ) -> anyhow::Result<Vec<super::Table>> {
        if touched.is_empty() {
            return Ok(Vec::new());
        }
        use surrealdb_idx::catalog::{Record, providers::TableProvider};
        let remote_docs: std::collections::BTreeMap<String, super::remote::HydratedDoc> = remote
            .load_all()
            .await?
            .into_iter()
            .map(|doc| (doc.id.to_string(), doc))
            .collect();
        let tx = self
            .factory
            .transaction(TransactionType::Write, self.sequences.clone())
            .await?;
        let mut tables = std::collections::BTreeSet::new();
        for full_id in touched {
            let Ok(id) = full_id.parse::<super::Id>() else {
                continue;
            };
            tables.insert(id.table().clone());
            let rid = id.record();
            if let Some(doc) = remote_docs.get(full_id) {
                let row = super::Document {
                    id: doc.id.clone(),
                    creation_time: doc.creation_time,
                    fields: doc.fields.clone(),
                };
                tx.get_or_add_tb(None, "tokamaq", "tokamaq", &rid.table, None)
                    .await?;
                tx.set_record(
                    self.ns,
                    self.db,
                    &rid.table,
                    &rid.key,
                    Arc::new(Record::new(row.stored())),
                )
                .await?;
            } else {
                let _ = tx.del_record(self.ns, self.db, &rid.table, &rid.key).await;
            }
        }
        tx.commit().await?;
        Ok(tables.into_iter().collect())
    }
}

/// Only b-tree value indexes are exposed, but IndexOperation requires this
/// environment even when no analyzer, vector tree, or compaction is used.
pub(super) struct IndexContext<'a> {
    pub tx: Arc<surrealdb_datastore::Transaction>,
    pub core: &'a StorageCore,
}
impl surrealdb_idx::catalog::providers::CancellationProbe for IndexContext<'_> {
    fn expect_not_timedout(
        &self,
    ) -> surrealdb_idx::catalog::providers::BoxProviderFut<'_, anyhow::Result<()>> {
        Box::pin(async { Ok(()) })
    }
}
impl surrealdb_idx::env::IndexEnv for IndexContext<'_> {
    fn tx(&self) -> Arc<surrealdb_datastore::Transaction> {
        self.tx.clone()
    }
    fn is_done(&self, _: Option<usize>) -> surrealdb_idx::env::BoxEnvFut<'_> {
        Box::pin(async { Ok(false) })
    }
    fn index_stores(&self) -> &surrealdb_idx::trees::store::IndexStores {
        &self.core.stores
    }
    fn node_id(&self) -> uuid::Uuid {
        self.core.node
    }
    fn sequences(&self) -> anyhow::Result<&Sequences> {
        Ok(&self.core.sequences)
    }
    fn config(&self) -> &surrealdb_idx::config::IdxConfig {
        &self.core.config
    }
    fn places(&self) -> surrealdb_idx::places::Ticket {
        surrealdb_idx::places::Ticket::serial()
    }
}
pub(super) struct NoAnalyzer;
impl surrealdb_idx::ft::analyzer::AnalyzerFunction for NoAnalyzer {
    fn call<'a>(
        &'a self,
        _: &'a str,
        _: surrealdb_idx::val::Strand,
    ) -> surrealdb_idx::ft::analyzer::BoxAnalyzerFut<'a> {
        Box::pin(async { anyhow::bail!("TokamaqDB does not support analyzer functions") })
    }
}
