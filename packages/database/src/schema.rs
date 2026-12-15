//! Typed table placement and installation. The same transaction validates pre-existing
//! data and persists the accepted schema, index changes and reference metadata.
use crate::{DataSpace, REF_INDEX_PREFIX, Reference, Table, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod rules;
pub(crate) use rules::{ActiveSchema, Rules};
#[derive(Debug)]
pub enum SchemaError {
    Invalid(String),
    IndexBackfill(String),
}
impl std::fmt::Display for SchemaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::IndexBackfill(message) => f.write_str(message),
        }
    }
}
impl std::error::Error for SchemaError {}
use SchemaError as Error;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Store {
    Server,
    Runner,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Schema {
    #[serde(default)]
    version: Option<u32>,
    #[serde(default)]
    tables: BTreeMap<String, TableSchema>,
}
#[derive(Clone, Deserialize, Serialize)]
struct TableSchema {
    #[serde(default)]
    placement: Option<Store>,
    #[serde(default)]
    legacy: bool,
    #[serde(default)]
    sync: Option<Publication>,
    #[serde(default)]
    description: Value,
    #[serde(default)]
    indexes: Vec<Index>,
    #[serde(default, rename = "searchIndexes")]
    search_indexes: Vec<SearchIndex>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Publication {
    mode: String,
    writer: String,
    destination: String,
    pub(crate) visible_fields: Vec<String>,
    pub(crate) allow_append: bool,
    pub(crate) allow_update: bool,
    allow_delete: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Index {
    name: String,
    fields: Vec<String>,
    unique: bool,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchIndex {
    name: String,
    search_field: String,
    #[serde(default)]
    filter_fields: Vec<String>,
}
// The schema is produced by plugin code, so its size is untrusted. Installing
// it runs natively under the catalog gate, outside the JS execution budget, and
// every installed index is maintained on every later write to its table. These
// caps bound the declarations before any transaction is opened.
const MAX_TABLES: usize = 256;
const MAX_INDEXES_PER_TABLE: usize = 32;
const MAX_INDEX_FIELDS: usize = 16;
const MAX_NAME_BYTES: usize = 64;

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}
fn identifier(name: &str) -> bool {
    name.as_bytes()
        .first()
        .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}
fn validate_index<'a>(
    table: &str,
    definition: &TableSchema,
    index: &'a Index,
    names: &mut BTreeSet<&'a String>,
) -> Result<(), Error> {
    if index.name.len() > MAX_NAME_BYTES {
        return Err(invalid(format!(
            "Invalid schema table {table}: index names are at most {MAX_NAME_BYTES} bytes"
        )));
    }
    let fail = |reason| {
        invalid(format!(
            "Invalid schema index {table}.{}: {reason}",
            index.name
        ))
    };
    if !identifier(&index.name) {
        return Err(fail("name must match [A-Za-z_][A-Za-z0-9_]*"));
    }
    if !names.insert(&index.name) {
        return Err(fail("duplicate name"));
    }
    if index.fields.is_empty() {
        return Err(fail("at least one field is required"));
    }
    if index.fields.len() > MAX_INDEX_FIELDS {
        return Err(fail("at most 16 fields are allowed"));
    }
    let mut fields = BTreeSet::new();
    for field in &index.fields {
        if !identifier(field)
            || field == "_id"
            || field == "_creationTime"
            || definition.description["kind"] != "object"
            || !definition.description["fields"]
                .as_object()
                .is_some_and(|f| f.contains_key(field))
        {
            return Err(fail("fields must be declared top-level ASCII identifiers"));
        }
        if !fields.insert(field) {
            return Err(fail("repeated field"));
        }
    }
    Ok(())
}

fn validate_search_index<'a>(
    table: &str,
    definition: &TableSchema,
    index: &'a SearchIndex,
    names: &mut BTreeSet<&'a String>,
) -> Result<(), Error> {
    if index.name.len() > MAX_NAME_BYTES {
        return Err(invalid(format!(
            "Invalid schema table {table}: search index names are at most {MAX_NAME_BYTES} bytes"
        )));
    }
    let fail = |reason| {
        invalid(format!(
            "Invalid schema search index {table}.{}: {reason}",
            index.name
        ))
    };
    if !identifier(&index.name) {
        return Err(fail("name must match [A-Za-z_][A-Za-z0-9_]*"));
    }
    if !names.insert(&index.name) {
        return Err(fail("duplicate name"));
    }
    if index.filter_fields.len() > MAX_INDEX_FIELDS {
        return Err(fail("at most 16 filter fields are allowed"));
    }
    let is_declared = |field: &str| {
        identifier(field)
            && field != "_id"
            && field != "_creationTime"
            && definition.description["kind"] == "object"
            && definition.description["fields"]
                .as_object()
                .is_some_and(|f| f.contains_key(field))
    };
    if !is_declared(&index.search_field) {
        return Err(fail(
            "searchField must be a declared top-level ASCII identifier",
        ));
    }
    let mut seen = BTreeSet::new();
    for field in &index.filter_fields {
        if !is_declared(field) {
            return Err(fail(
                "filterFields must be declared top-level ASCII identifiers",
            ));
        }
        if !seen.insert(field) {
            return Err(fail("repeated filter field"));
        }
    }
    Ok(())
}

pub struct RefTargets<'a> {
    pub depends: &'a BTreeMap<String, String>,
    pub declares: &'a (dyn Fn(&str, &str) -> bool + Sync),
}

impl Schema {
    pub fn parse(value: &Value) -> Result<Self, Error> {
        // Legacy bundles without a schema exported null (or {}).
        let schema: Self = if value.is_null() {
            Self::default()
        } else {
            serde_json::from_value(value.clone())
                .map_err(|e| invalid(format!("Invalid plugin schema: {e}")))?
        };
        if !matches!(schema.version, None | Some(1 | 2)) {
            return Err(invalid("Unsupported plugin schema version"));
        }
        if schema.is_v2() {
            if !value["tables"].is_object() {
                return Err(invalid("Missing v2 table definitions"));
            }
            if !schema.tables.is_empty() && schema.tables.values().all(|t| t.legacy) {
                return Err(invalid("A mixed schema needs at least one typed table"));
            }
        }
        if schema.tables.len() > MAX_TABLES {
            return Err(invalid(format!(
                "Invalid plugin schema: at most {MAX_TABLES} tables are allowed"
            )));
        }
        for (table, definition) in &schema.tables {
            // Checked before the name is echoed, so an oversized name cannot
            // be copied into the error message.
            if table.len() > MAX_NAME_BYTES {
                return Err(invalid(format!(
                    "Invalid plugin schema: table names are at most {MAX_NAME_BYTES} bytes"
                )));
            }
            Table::new(table).map_err(|e| invalid(format!("Invalid schema table {table}: {e}")))?;
            if schema.is_v2() {
                schema.check_table(table, definition)?;
            } else if definition.placement.is_some()
                || definition.sync.is_some()
                || definition.legacy
            {
                return Err(invalid("Table placement requires plugin schema version 2"));
            }
            if definition.indexes.len() > MAX_INDEXES_PER_TABLE {
                return Err(invalid(format!(
                    "Invalid schema table {table}: at most {MAX_INDEXES_PER_TABLE} indexes are allowed"
                )));
            }
            let mut names = BTreeSet::new();
            for index in &definition.indexes {
                validate_index(table, definition, index, &mut names)?;
            }
            if definition.search_indexes.len() > MAX_INDEXES_PER_TABLE {
                return Err(invalid(format!(
                    "Invalid schema table {table}: at most {MAX_INDEXES_PER_TABLE} search indexes are allowed"
                )));
            }
            let mut search_names = BTreeSet::new();
            for search_index in &definition.search_indexes {
                validate_search_index(table, definition, search_index, &mut search_names)?;
            }
        }
        Ok(schema)
    }
    pub fn is_v2(&self) -> bool {
        self.version == Some(2)
    }

    /// Install a standalone schema. Plugin catalogs pass explicit dependency checks to apply.
    pub async fn install(
        &self,
        tx: &mut Transaction,
        space: &DataSpace,
        store: Store,
        build: &str,
    ) -> Result<(), Error> {
        let empty = BTreeMap::new();
        self.apply(
            tx,
            space,
            RefTargets {
                depends: &empty,
                declares: &|_, _| false,
            },
            store,
            build,
        )
        .await
    }

    pub async fn apply(
        &self,
        tx: &mut Transaction,
        space: &DataSpace,
        targets: RefTargets<'_>,
        store: Store,
        build: &str,
    ) -> Result<(), Error> {
        tx.apply_schema(self, space, targets, store, build).await
    }

    pub(crate) async fn stage(
        &self,
        tx: &mut Transaction,
        space: &DataSpace,
        targets: RefTargets<'_>,
        store: Store,
        build: &str,
    ) -> Result<(), Error> {
        if store == Store::Runner && !self.is_v2() {
            return Err(invalid("Runner stores require schema version 2"));
        }
        if space.owner() == Some("tokamaq.host") {
            return Err(invalid("the host schema is reserved"));
        }
        let selected = self.for_store(store);
        let references = selected.references(space, targets)?;
        let active = selected.compile(space, store)?;
        tx.stage_schema(space, self, store, build, active, references.clone())
            .await
            .map_err(data_error)?;
        selected.apply_indexes(tx, space, &references).await
    }

    /// The tables, fields and indexes materialized in this store. Installation
    /// and owner inspection must agree even when a plugin spans both stores.
    pub fn for_store(&self, store: Store) -> Self {
        let mut selected = self.clone();
        selected
            .tables
            .retain(|_, t| t.placement.unwrap_or(Store::Server) == store || t.sync.is_some());
        if store == Store::Server {
            for table in selected.tables.values_mut() {
                table.project();
            }
        }
        selected
    }

    fn references(
        &self,
        space: &DataSpace,
        targets: RefTargets<'_>,
    ) -> Result<Vec<Reference>, Error> {
        let mut references = Vec::new();
        for (table, definition) in &self.tables {
            let Some(fields) = definition.description["fields"].as_object() else {
                continue;
            };

            for (field, description) in fields {
                let optional = description["kind"] == "optional";
                let description = if optional {
                    &description["inner"]
                } else {
                    description
                };

                if description["kind"] != "ref" && contains_ref(description) {
                    return Err(invalid(format!(
                        "Ref {table}.{field} must be a top-level table field"
                    )));
                }
                if description["kind"] != "ref" {
                    continue;
                }

                let qualified = description["table"].as_str().ok_or_else(|| {
                    invalid(format!("Invalid ref {table}.{field}: expected table"))
                })?;
                let (target_space, target) =
                    if self.is_v2() && !definition.legacy && !qualified.contains('.') {
                        (space.clone(), qualified)
                    } else {
                        resolve_ref_target(space, qualified, &targets, table, field)?
                    };

                references.push(Reference {
                    source: space
                        .table(&Table::new(table).map_err(data_error)?)
                        .map_err(data_error)?,
                    field: field.clone(),
                    index: definition
                        .indexes
                        .iter()
                        .find(|index| index.fields.first() == Some(field))
                        .map_or_else(
                            || format!("{REF_INDEX_PREFIX}{field}"),
                            |index| index.name.clone(),
                        ),
                    target: target_space
                        .table(&Table::new(target).map_err(data_error)?)
                        .map_err(data_error)?,
                    space: target_space,
                    optional,
                });
            }
        }
        Ok(references)
    }

    async fn apply_indexes(
        &self,
        tx: &mut Transaction,
        space: &DataSpace,
        references: &[Reference],
    ) -> Result<(), Error> {
        let mut declared = BTreeMap::new();
        for (name, definition) in &self.tables {
            let table = space
                .table(&Table::new(name).map_err(|e| invalid(e.to_string()))?)
                .map_err(|e| invalid(e.to_string()))?;
            declared.insert(table, (name, definition));
        }

        let mut names: BTreeMap<_, BTreeSet<_>> = declared
            .iter()
            .map(|(table, (_, definition))| {
                (
                    table.as_str(),
                    definition
                        .indexes
                        .iter()
                        .map(|index| index.name.as_str())
                        .collect(),
                )
            })
            .collect();
        for reference in references {
            names
                .entry(reference.source.as_str())
                .or_default()
                .insert(&reference.index);
        }
        Box::pin(tx.drop_undeclared_indexes(space, &names))
            .await
            .map_err(|e| invalid(e.to_string()))?;

        for (table, (name, definition)) in &declared {
            for index in &definition.indexes {
                let fields = index.fields.iter().map(String::as_str).collect::<Vec<_>>();
                Box::pin(tx.define_index(table, &index.name, &fields, index.unique))
                    .await
                    .map_err(|error| index_error(space, name, &index.name, error, self.is_v2()))?;
            }
        }
        for reference in references
            .iter()
            .filter(|r| r.index.starts_with(REF_INDEX_PREFIX))
        {
            Box::pin(tx.define_ref_index(&reference.source, &reference.index, &reference.field))
                .await
                .map_err(data_error)?;
        }
        Ok(())
    }
}

impl TableSchema {
    /// A server projection contains only explicitly visible fields and their indexes.
    fn project(&mut self) {
        let Some(sync) = &self.sync else {
            return;
        };
        self.description["fields"]
            .as_object_mut()
            .expect("checked table")
            .retain(|field, _| sync.visible_fields.contains(field));
        self.indexes.retain(|index| {
            index
                .fields
                .iter()
                .all(|field| sync.visible_fields.contains(field))
        });
        self.search_indexes.retain(|index| {
            sync.visible_fields.contains(&index.search_field)
                && index
                    .filter_fields
                    .iter()
                    .all(|field| sync.visible_fields.contains(field))
        });
    }
}

fn resolve_ref_target<'a>(
    space: &DataSpace,
    qualified: &'a str,
    targets: &RefTargets<'_>,
    source: &str,
    field: &str,
) -> Result<(DataSpace, &'a str), Error> {
    let Some((owner, table)) = qualified.rsplit_once('.') else {
        return Err(invalid(format!(
            "Invalid ref {source}.{field}: expected plugin.table"
        )));
    };
    let reason = if owner == "tokamaq.host" {
        "the host is reserved"
    } else if !targets.depends.contains_key(owner) {
        "the owner must be in depends"
    } else if !(targets.declares)(owner, table) {
        "the owner does not declare that table"
    } else {
        return Ok((DataSpace::plugin(owner).map_err(data_error)?, table));
    };

    let plugin = space.owner().unwrap_or("<legacy>");
    Err(invalid(format!(
        "Plugin {plugin} cannot reference {owner}.{table}: {reason}"
    )))
}

fn data_error(error: crate::Error) -> Error {
    invalid(error.to_string())
}

fn contains_ref(description: &Value) -> bool {
    match description["kind"].as_str() {
        Some("ref") => true,
        Some("array") => contains_ref(&description["item"]),
        Some("optional") => contains_ref(&description["inner"]),
        Some("object") => description["fields"]
            .as_object()
            .is_some_and(|fields| fields.values().any(contains_ref)),
        Some("union") => description["members"]
            .as_array()
            .is_some_and(|members| members.iter().any(contains_ref)),
        _ => false,
    }
}

fn index_error(
    space: &DataSpace,
    table: &str,
    index: &str,
    error: crate::Error,
    typed: bool,
) -> Error {
    let plugin = space.owner().unwrap_or("<legacy>");
    if typed && matches!(error, crate::Error::BackfillUniqueViolation { .. }) {
        return Error::IndexBackfill(format!(
            "Plugin {plugin} schema index {table}.{index}: duplicate indexed value"
        ));
    }
    let message = format!("Plugin {plugin} schema index {table}.{index}: {error}");
    if matches!(error, crate::Error::BackfillUniqueViolation { .. }) {
        return Error::IndexBackfill(message);
    }
    invalid(message)
}
