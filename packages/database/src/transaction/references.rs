use super::*;
use crate::schema::{ActiveSchema, Rules, Schema, Store};
mod installation;
use crate::{DataSpace, Document, Value};
use std::collections::BTreeMap;
use surrealdb_idx::{catalog::providers::*, val::Value as StoredValue};

#[derive(Clone, PartialEq, Eq)]
pub struct Reference {
    pub source: Table,
    pub field: String,
    pub index: String,
    pub target: Table,
    pub space: DataSpace,
    pub optional: bool,
}

#[derive(Default, Clone)]
pub(crate) struct References {
    outgoing: BTreeMap<Option<String>, Vec<Reference>>,
    // The catalog gate publishes validators with the exact indexes and refs they use.
    active: BTreeMap<String, Arc<ActiveSchema>>,
}

impl Transaction {
    pub fn set_references(&mut self, space: &DataSpace, references: Vec<Reference>) -> Result<()> {
        let owner = space.owner().map(str::to_owned);
        let registry = self.reference_registry();
        if registry
            .outgoing
            .get(&owner)
            .map(Vec::as_slice)
            .unwrap_or_default()
            == references
        {
            return Ok(());
        }

        self.catalog(true)?;
        let staged = self.references.get_or_insert(registry);
        if references.is_empty() {
            staged.outgoing.remove(&owner);
        } else {
            staged.outgoing.insert(owner, references);
        }
        self.catalog_changed = true;
        Ok(())
    }

    fn reference_registry(&self) -> References {
        self.references.as_ref().cloned().unwrap_or_else(|| {
            self.state
                .storage
                .references
                .read()
                .expect("references")
                .clone()
        })
    }

    fn with_registry<T>(&self, f: impl FnOnce(&References) -> T) -> T {
        if let Some(registry) = &self.references {
            f(registry)
        } else {
            f(&self.state.storage.references.read().expect("references"))
        }
    }

    fn rules(&self, table: &Table) -> Result<Option<Arc<Rules>>> {
        self.with_registry(|registry| {
            let prefix = DataSpace::physical_prefix(table.as_str());
            match registry.active.get(prefix) {
                Some(active) => active
                    .tables
                    .get(table)
                    .cloned()
                    .map(Some)
                    .ok_or(Error::AccessDenied),
                None => Ok(None),
            }
        })
    }

    pub(crate) fn check_table(&self, table: &Table) -> Result<()> {
        self.rules(table).map(drop)
    }

    /// Host-only: never exposed as a plugin database operation.
    pub fn allow_publication(&mut self) {
        self.allow_publication = true;
    }

    pub fn is_runner_store(&self) -> bool {
        self.with_registry(|r| {
            r.active
                .values()
                .next()
                .is_some_and(|s| s.store == Store::Runner)
        })
    }
    pub fn is_published(&self, table: &Table) -> bool {
        matches!(self.rules(table), Ok(Some(r)) if r.sync.is_some())
    }
    /// Project before enqueueing. Private fields never enter publication storage.
    pub fn published_record(&self, row: &Document) -> Option<Document> {
        let rules = self.rules(row.id.table()).ok()??;
        let sync = rules.sync.as_ref()?;
        let mut fields = crate::Object::new();
        for name in &sync.visible_fields {
            if let Some(value) = row.fields.get(name) {
                fields.insert(name.clone(), value.clone());
            }
        }
        Some(Document {
            id: row.id.clone(),
            creation_time: row.creation_time,
            fields,
        })
    }

    pub(super) fn guard_write(&self, table: &Table, delete: bool, update: bool) -> Result<()> {
        if let Some(rules) = self.rules(table)?
            && let Some(sync) = &rules.sync
        {
            if delete || (update && !sync.allow_update) {
                return Err(Error::Invalid("operation not enabled for published table"));
            }
            if !self.is_runner_store() && !self.allow_publication {
                return Err(Error::AccessDenied);
            }
        }
        Ok(())
    }

    fn references_matching(&self, predicate: impl Fn(&Reference) -> bool) -> Vec<Reference> {
        let committed;
        let registry = match &self.references {
            Some(staged) => staged,
            None => {
                committed = self.state.storage.references.read().expect("references");
                &committed
            }
        };
        registry
            .outgoing
            .values()
            .flatten()
            .filter(|reference| predicate(reference))
            .cloned()
            .collect()
    }

    pub(super) async fn validate_references(
        &self,
        before: Option<&Document>,
        after: &Document,
    ) -> Result<()> {
        let rules = self.rules(after.id.table())?;
        if let Some(rule) = &rules {
            rule.validate(after)?;
        }
        let outgoing = self.references_matching(|reference| &reference.source == after.id.table());
        for reference in outgoing {
            let value = after.fields.get(&reference.field);
            if before.is_some_and(|row| row.fields.get(&reference.field) == value) {
                continue;
            }
            let Some(value) = value else {
                if reference.optional {
                    continue;
                }
                return Err(Error::Invalid("required reference field is missing"));
            };

            let id = reference.target_id(value).ok_or(Error::Invalid(
                "reference must be an id of the declared table",
            ))?;
            if let Err(error) = self.guard_target(&id).await {
                if let Some(rule) = &rules
                    && matches!(error, Error::Invalid(_))
                {
                    return Err(rule.failure(
                        after,
                        &format!("{}: referenced row does not exist", reference.field),
                    ));
                }
                return Err(error);
            }
        }
        Ok(())
    }

    async fn guard_target(&self, id: &Id) -> Result<()> {
        let core = &self.state.storage;
        let rid = id.record();
        let record = self
            .inner
            .get_record(core.ns, core.db, &rid.table, &rid.key, None)
            .await?;
        if record.data == StoredValue::None {
            return Err(Error::Invalid("referenced row does not exist"));
        }

        self.inner
            .set(ref_guard(id).as_bytes().into(), vec![0])
            .await?;
        Ok(())
    }

    pub(super) async fn referring_rows(&mut self, id: &Id) -> Result<Vec<Id>> {
        let incoming = self.references_matching(|reference| &reference.target == id.table());
        if incoming.is_empty() {
            return Ok(Vec::new());
        }
        // Deleting the guard is still a write, so it conflicts with a concurrent
        // reference to this row, and no key outlives its target.
        self.inner.del(ref_guard(id).as_bytes().into()).await?;

        let mut ids = Vec::new();
        for reference in incoming {
            let value = reference.space.present_id(id)?;
            let rows = self
                .query(&reference.source)
                .matching_index(&reference.index, &reference.field, value)
                .await?;
            if !rows.is_empty() && self.rules(&reference.source)?.is_some_and(|r| !r.legacy) {
                return Err(Error::Invalid(
                    "a dependent row still references this record",
                ));
            }
            ids.extend(rows.into_iter().map(|row| row.id));
        }
        Ok(ids)
    }
}

impl Reference {
    fn target_id(&self, value: &Value) -> Option<Id> {
        let Value::String(text) = value else {
            return None;
        };
        if text.split_once('/').map(|(owner, _)| owner) != self.space.owner() {
            return None;
        }

        let id = self.space.id(text).ok()?;
        (id.table() == &self.target).then_some(id)
    }
}

/// Sits outside the datastore's catalog and record keyspaces.
fn ref_guard(id: &Id) -> String {
    format!("tokamaq/ref-guard/v1\0{id}")
}
