use super::*;
use crate::json_object;
use serde_json::json;

fn accepted_id(space: &DataSpace) -> Result<Id> {
    Id::new(
        DataSpace::plugin("tokamaq.host")?.table(&Table::new("schemas")?)?,
        if space.owner().is_none() {
            "standalone"
        } else {
            space.prefix()
        },
    )
}

impl References {
    /// An owner may have deleted a target while this plugin was disabled.
    /// Only recheck those cross-plugin sources when their guard is reattached.
    fn reattached(&self, space: &DataSpace, refs: &[Reference]) -> BTreeSet<Table> {
        let installed = self.outgoing.get(&space.owner().map(str::to_owned));
        refs.iter()
            .filter(|r| r.space != *space && !installed.is_some_and(|old| old.contains(r)))
            .map(|r| r.source.clone())
            .collect()
    }
}

impl Transaction {
    pub(crate) async fn apply_schema(
        &mut self,
        schema: &Schema,
        space: &DataSpace,
        targets: crate::schema::RefTargets<'_>,
        store: Store,
        build: &str,
    ) -> std::result::Result<(), crate::schema::SchemaError> {
        // Keep the entire activation guarded, not just individual index operations.
        // Cancellation must poison the transaction even midway through scanning.
        let mut mutation = Mutation::new(self);
        let result = Box::pin(schema.stage(mutation.tx, space, targets, store, build)).await;
        mutation.complete = result.is_ok();
        result
    }

    /// Take a durable image for the host's install journal. Before accepting
    /// another build, journal both indexes and the corresponding rules.
    pub(crate) async fn accepted_schema(
        &self,
        space: &DataSpace,
    ) -> Result<Option<serde_json::Value>> {
        let id = accepted_id(space)?;
        let core = &self.state.storage;
        let rid = id.record();
        let row = self
            .inner
            .get_record(core.ns, core.db, &rid.table, &rid.key, None)
            .await?;
        if row.data == StoredValue::None {
            return Ok(None);
        }
        let doc = Document::decode(row.data.clone())?;
        Ok(Some(Value::Object(doc.fields).into_json_value()))
    }

    pub(crate) async fn restore_accepted_schema(
        &mut self,
        space: &DataSpace,
        prior: Option<&serde_json::Value>,
    ) -> Result<()> {
        let id = accepted_id(space)?;
        let current = self.get(&id).await?;
        match (prior, current) {
            (Some(value), Some(_)) => self.replace(&id, json_object(value)?).await?,
            (Some(value), None) => {
                self.insert_keyed(&id, json_object(value)?).await?;
            }
            (None, Some(_)) => self.delete(&id).await?,
            (None, None) => {}
        }
        Ok(())
    }

    pub(crate) async fn stage_schema(
        &mut self,
        space: &DataSpace,
        schema: &Schema,
        store: Store,
        build: &str,
        active: Option<ActiveSchema>,
        references: Vec<Reference>,
    ) -> Result<()> {
        self.ready(true)?;
        let existing = self.accepted_schema(space).await?;
        let Some(active) = active else {
            if existing.is_some() {
                return Err(Error::Invalid(
                    "typed schema requires an explicit migration before loading a legacy build",
                ));
            }
            // The install journal may have restored a pre-v2 build after a
            // candidate was committed but its filesystem swap failed.
            if self.with_registry(|r| r.active.contains_key(space.prefix())) {
                self.catalog(true)?;
                let registry = self.reference_registry();
                self.references
                    .get_or_insert(registry)
                    .active
                    .remove(space.prefix());
                self.catalog_changed = true;
            }
            return self.set_references(space, references);
        };
        let plugin = space.owner().unwrap_or("<standalone>");
        let error = |reason: &str| Error::Schema(format!("Plugin {plugin}: {reason}"));
        let previous = if let Some(row) = &existing {
            if row["plugin"] != plugin || row["store"] != json!(store) || row["version"] != 2 {
                return Err(error(
                    "accepted schema does not match the plugin, store or version",
                ));
            }
            let old: Schema = serde_json::from_str(
                row["shape"]
                    .as_str()
                    .ok_or_else(|| error("missing accepted schema"))?,
            )
            .map_err(|_| error("invalid accepted schema"))?;
            schema
                .check_change(&old)
                .map_err(|e| error(&e.to_string()))?;
            Some(old)
        } else {
            None
        };

        let shape = serde_json::to_string(schema).map_err(|_| error("could not encode schema"))?;
        let same = existing.as_ref().is_some_and(|row| row["shape"] == shape);
        let registry = self.reference_registry();
        let recheck = registry.reattached(space, &references);
        if registry.active.values().any(|a| a.store != store) {
            return Err(error("cannot mix workspace and Runner stores"));
        }
        if registry.active.get(space.prefix()).map(AsRef::as_ref) != Some(&active) {
            self.catalog(true)?;
            self.references
                .get_or_insert(registry)
                .active
                .insert(space.prefix().to_owned(), Arc::new(active.clone()));
            self.catalog_changed = true;
        }
        self.set_references(space, references)?;
        if !same || !recheck.is_empty() {
            self.catalog(true)?;
            self.validate_existing(space, schema, previous.as_ref(), &active, &recheck)
                .await?;
        }
        if !same || existing.as_ref().is_none_or(|row| row["build"] != build) {
            let metadata =
                json!({"shape":shape,"plugin":plugin,"store":store,"version":2,"build":build});
            self.restore_accepted_schema(space, Some(&metadata)).await?;
        }
        Ok(())
    }

    async fn validate_existing(
        &self,
        space: &DataSpace,
        schema: &Schema,
        previous: Option<&Schema>,
        active: &ActiveSchema,
        recheck: &BTreeSet<Table>,
    ) -> Result<()> {
        let core = &self.state.storage;
        for table in self.inner.all_tb(core.ns, core.db, None).await?.iter() {
            let Some(name) = table.name.as_str().strip_prefix(space.prefix()) else {
                continue;
            };
            if space.owner().is_none() && !DataSpace::physical_prefix(name).is_empty() {
                continue;
            }
            let physical = Table::new(table.name.as_str())?;
            let Some(rule) = active.tables.get(&physical) else {
                if let Some(row) = self.scan_page(&physical, None, 1).await?.0.first() {
                    let plugin = space.owner().unwrap_or("<standalone>");
                    return Err(Error::Schema(format!(
                        "Plugin {plugin}, row {name}:{}: cannot remove or move a populated table; migrate explicitly",
                        row.id.key()
                    )));
                }
                continue;
            };
            if rule.legacy
                || (!recheck.contains(&physical)
                    && previous.is_some_and(|old| !schema.changed_shape(old, name)))
            {
                continue;
            }
            let mut cursor = None;
            loop {
                let (rows, next) = self.scan_page(&physical, cursor.as_deref(), 64).await?;
                for row in rows {
                    self.validate_references(None, &row).await?;
                }
                cursor = next;
                if cursor.is_none() {
                    break;
                }
            }
        }
        Ok(())
    }
}
