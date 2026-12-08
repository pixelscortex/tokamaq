use super::*;
use crate::data::{Database, Id, PluginIndexes, Table, Transaction, json_object};

struct Grant {
    id: String,
    version: String,
    count: usize,
}

pub(crate) struct LocalGrants {
    tx: Transaction,
    granted: Vec<Grant>,
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct GrantUndo {
    inserted: Vec<(String, String)>,
    indexes: Vec<PluginIndexes>,
}

impl GrantUndo {
    pub(crate) async fn restore(&self, database: &Database) -> Result<(), Error> {
        if self.inserted.is_empty() && self.indexes.is_empty() {
            return Ok(());
        }
        let mut tx = database
            .begin()
            .await
            .map_err(|error| invalid(error.to_string()))?;
        let result = async {
            let table = grant_table()?;
            for (id, version) in &self.inserted {
                let record = grant_id(&table, &format!("{id}@{version}"))?;
                if tx
                    .get(&record)
                    .await
                    .map_err(|e| invalid(e.to_string()))?
                    .is_some()
                {
                    tx.delete(&record)
                        .await
                        .map_err(|e| invalid(e.to_string()))?;
                }
            }
            for indexes in &self.indexes {
                Box::pin(indexes.restore(&mut tx))
                    .await
                    .map_err(|e| invalid(e.to_string()))?;
            }
            Ok::<_, Error>(())
        }
        .await;
        match result {
            Ok(()) => tx.commit().await.map_err(|e| invalid(e.to_string())),
            Err(error) => {
                tx.rollback()
                    .await
                    .map_err(|e| invalid(format!("{error}; undo rollback failed: {e}")))?;
                Err(error)
            }
        }
    }
}

impl LocalGrants {
    pub(crate) async fn commit(self) -> Result<(), Error> {
        Box::pin(self.tx.commit())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        log_grants(self.granted);
        Ok(())
    }

    pub(crate) async fn rollback(self) -> Result<(), Error> {
        Box::pin(self.tx.rollback())
            .await
            .map_err(|e| invalid(e.to_string()))
    }
}

fn log_grants(granted: Vec<Grant>) {
    for Grant { id, version, count } in granted {
        eprintln!(
            "Auto-granted {count} declared capabilities to {id}@{version} (trusted local plugins)"
        );
    }
}

struct InstallFailure {
    plugin: Option<String>,
    error: Error,
}

impl From<Error> for InstallFailure {
    fn from(error: Error) -> Self {
        Self {
            plugin: None,
            error,
        }
    }
}

impl Loaded {
    pub async fn record_grants(
        &mut self,
        database: &crate::data::Database,
        previous: Option<&Self>,
    ) -> Result<(), Error> {
        // Try skipped plugins again in case their rows were repaired. Roll back
        // and retry without plugins whose indexes fail to fill, so the published
        // reload still has one commit.
        loop {
            let failure =
                match Box::pin(self.record_grants_for(database, previous, &self.catalog.order))
                    .await
                {
                    // A reload turns a reset reason into an error, so the list is empty.
                    Ok(_) => return Ok(()),
                    Err(failure) => failure,
                };
            let Some(id) = failure.plugin.filter(|id| {
                matches!(&failure.error, Error::IndexBackfill(_))
                    || previous.is_some_and(|old| old.skipped.contains_key(id))
            }) else {
                return Err(failure.error);
            };
            self.skip(id, failure.error.to_string());
            self.skip_dependents();
            self.prune_skipped()?;
        }
    }

    pub async fn record_startup_grants(
        &mut self,
        database: &crate::data::Database,
    ) -> Result<(), Error> {
        // Catalog order puts required dependencies before their dependents.
        let mut resets = Vec::new();
        for id in self.catalog.order.clone() {
            if let Some(reason) = self.skipped_dependency(&id) {
                self.skip(id, reason);
                continue;
            }
            match Box::pin(self.record_grants_for(database, None, std::slice::from_ref(&id))).await
            {
                Err(InstallFailure {
                    error: Error::IndexBackfill(message),
                    ..
                }) => self.skip(id, message),
                result => resets.extend(result.map_err(|failure| failure.error)?),
            }
        }
        self.prune_skipped()?;

        // Resets need the incoming references and indexes of every active plugin.
        // No schema change asks for a reset yet, so this runs only in tests.
        for (id, reason) in resets {
            self.reset_startup_schema(database, &id, &reason).await?;
        }
        Ok(())
    }

    async fn record_grants_for(
        &self,
        database: &crate::data::Database,
        previous: Option<&Self>,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, InstallFailure> {
        let mut tx = Box::pin(database.begin())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        match Box::pin(self.stage_grants(&mut tx, previous, ids)).await {
            Ok((granted, resets)) => {
                LocalGrants { tx, granted }.commit().await?;
                Ok(resets)
            }
            Err(error) => {
                Box::pin(tx.rollback())
                    .await
                    .map_err(|e| invalid(format!("{}; grant rollback failed: {e}", error.error)))?;
                Err(error)
            }
        }
    }

    /// Check schema changes and historical grants in an uncommitted transaction
    /// before touching the installed folder. Unlike general reload, a local
    /// load cannot recover by skipping a plugin on a failed index backfill.
    pub(crate) async fn stage_local_grants(
        &self,
        database: &Database,
        previous: &Self,
    ) -> Result<(LocalGrants, GrantUndo), Error> {
        let mut tx = Box::pin(database.begin())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        let result = async {
            let mut indexes = Vec::new();
            for id in &self.catalog.order {
                indexes.push(
                    tx.plugin_indexes(id)
                        .await
                        .map_err(|e| invalid(e.to_string()))?,
                );
            }
            let (granted, _) =
                Box::pin(self.stage_grants(&mut tx, Some(previous), &self.catalog.order))
                    .await
                    .map_err(|failure| failure.error)?;
            let inserted = granted
                .iter()
                .map(|grant| (grant.id.clone(), grant.version.clone()))
                .collect();
            Ok::<_, Error>((granted, GrantUndo { inserted, indexes }))
        }
        .await;
        match result {
            Ok((granted, undo)) => Ok((LocalGrants { tx, granted }, undo)),
            Err(error) => {
                Box::pin(tx.rollback())
                    .await
                    .map_err(|e| invalid(format!("{error}; grant rollback failed: {e}")))?;
                Err(error)
            }
        }
    }

    pub(crate) async fn restore_local_references(
        &self,
        database: &Database,
        attempted: &Self,
    ) -> Result<(), Error> {
        let mut tx = Box::pin(database.begin())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        let result = async {
            self.clear_removed_references(&mut tx, Some(attempted))?;
            for id in &self.catalog.order {
                Box::pin(self.stage_schema(&mut tx, id, false)).await?;
            }
            Ok::<_, Error>(())
        }
        .await;
        match result {
            Ok(()) => tx.commit().await.map_err(|e| invalid(e.to_string())),
            Err(error) => {
                tx.rollback()
                    .await
                    .map_err(|e| invalid(format!("{error}; schema rollback failed: {e}")))?;
                Err(error)
            }
        }
    }

    async fn stage_grants(
        &self,
        tx: &mut Transaction,
        previous: Option<&Self>,
        ids: &[String],
    ) -> Result<(Vec<Grant>, Vec<(String, String)>), InstallFailure> {
        let table = grant_table()?;

        self.clear_removed_references(tx, previous)?;
        let mut resets = Vec::new();
        for id in ids {
            if let Some(reason) = Box::pin(self.stage_schema(tx, id, previous.is_none()))
                .await
                .map_err(|error| InstallFailure {
                    plugin: Some(id.clone()),
                    error,
                })?
            {
                resets.push((id.clone(), reason));
            }
        }
        let mut granted = Vec::new();
        for id in ids {
            let definition = &self.catalog.plugins[id].manifest.plugin;
            let old = previous.and_then(|old| old.catalog.plugins.get(id));
            if let Some(grant) =
                stage_grant(tx, &table, id, definition, old)
                    .await
                    .map_err(|error| InstallFailure {
                        plugin: Some(id.clone()),
                        error,
                    })?
            {
                granted.push(grant);
            }
        }
        Ok((granted, resets))
    }

    fn clear_removed_references(
        &self,
        tx: &mut Transaction,
        previous: Option<&Self>,
    ) -> Result<(), Error> {
        let Some(previous) = previous else {
            return Ok(());
        };

        for id in previous
            .catalog
            .plugins
            .keys()
            .filter(|id| !self.catalog.plugins.contains_key(*id))
        {
            let space = DataSpace::plugin(id).map_err(|e| invalid(e.to_string()))?;
            tx.set_references(&space, Vec::new())
                .map_err(|e| invalid(e.to_string()))?;
        }
        Ok(())
    }

    async fn stage_schema(
        &self,
        tx: &mut Transaction,
        id: &str,
        startup: bool,
    ) -> Result<Option<String>, Error> {
        let schema = self.schema(id)?;
        let space = DataSpace::plugin(id).map_err(|e| invalid(e.to_string()))?;
        let declares = |owner: &str, table: &str| {
            self.inspected.get(owner).is_some_and(|bundle| {
                bundle.descriptor["schema"]["tables"]
                    .as_object()
                    .is_some_and(|tables| tables.contains_key(table))
            })
        };
        let targets = crate::schema::RefTargets {
            depends: &self.catalog.plugins[id].manifest.plugin.depends,
            declares: &declares,
        };
        Box::pin(schema.apply(tx, &space, targets, startup)).await
    }

    fn schema(&self, id: &str) -> Result<crate::schema::Schema, Error> {
        match self.inspected.get(id) {
            Some(inspected) => crate::schema::Schema::parse(&inspected.descriptor["schema"]),
            None => Ok(crate::schema::Schema::default()),
        }
    }

    pub(super) async fn reset_startup_schema(
        &self,
        database: &crate::data::Database,
        id: &str,
        reason: &str,
    ) -> Result<(), Error> {
        let schema = self.schema(id)?;
        let space = DataSpace::plugin(id).map_err(|e| invalid(e.to_string()))?;
        let mut tx = Box::pin(database.begin())
            .await
            .map_err(|e| invalid(e.to_string()))?;

        let result = async {
            Box::pin(schema.reset(&mut tx, &space, reason)).await?;
            Box::pin(self.stage_schema(&mut tx, id, false)).await?;
            Ok::<_, Error>(())
        }
        .await;
        if let Err(error) = result {
            Box::pin(tx.rollback())
                .await
                .map_err(|e| invalid(format!("{error}; schema rollback failed: {e}")))?;
            return Err(error);
        }
        Box::pin(tx.commit())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        crate::schema::log_reset(reason);
        Ok(())
    }
}

fn grant_table() -> Result<Table, Error> {
    DataSpace::plugin("tokamaq.host")
        .and_then(|space| space.table(&Table::new("grants")?))
        .map_err(|e| invalid(e.to_string()))
}

fn grant_id(table: &Table, key: &str) -> Result<Id, Error> {
    Id::new(
        table.clone(),
        format!("{:x}", Sha256::digest(key.as_bytes())),
    )
    .map_err(|e| invalid(e.to_string()))
}

async fn stage_grant(
    tx: &mut Transaction,
    table: &Table,
    id: &str,
    definition: &Definition,
    previous: Option<&Arc<Artifact>>,
) -> Result<Option<Grant>, Error> {
    let mut permissions = definition.permissions.clone();
    permissions.sort();

    if previous.is_some_and(|old| {
        let mut granted = old.manifest.plugin.permissions.clone();
        granted.sort();

        old.manifest.plugin.version == definition.version && granted == permissions
    }) {
        return Ok(None);
    }

    let key = format!("{id}@{}", definition.version);

    let record_id = grant_id(table, &key)?;

    let existing = Box::pin(tx.get(&record_id))
        .await
        .map_err(|e| invalid(e.to_string()))?;

    if let Some(record) = existing.map(|row| row.into_json()) {
        if record["permissions"] != json!(permissions) {
            return Err(invalid(format!(
                "Permissions changed for {id}@{}; bump its version before granting",
                definition.version
            )));
        }

        return Ok(None);
    }

    let record = json_object(&json!({
        "key": key,
        "plugin": id,
        "version": definition.version,
        "permissions": permissions,
        "policy": "trusted-local-auto-grant"
    }))
    .map_err(|e| invalid(e.to_string()))?;

    Box::pin(tx.insert_keyed(&record_id, record))
        .await
        .map_err(|e| invalid(e.to_string()))?;

    Ok(Some(Grant {
        id: id.to_owned(),
        version: definition.version.clone(),
        count: permissions.len(),
    }))
}
