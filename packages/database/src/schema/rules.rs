//! Compile and check a table once at activation. Validate normalized records before
//! persistence, without serializing the document or exposing field values in errors.
use super::*;
use crate::{Document, Object, Value as Data, json_equal};
use std::sync::Arc;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ActiveSchema {
    pub store: Store,
    pub tables: BTreeMap<Table, Arc<Rules>>,
}

#[derive(PartialEq, Eq)]
pub(crate) struct Rules {
    pub space: DataSpace,
    pub name: String,
    pub legacy: bool,
    pub sync: Option<Publication>,
    fields: BTreeMap<String, Field>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Field {
    String {
        #[serde(default)]
        format: Option<Format>,
    },
    Number,
    Boolean,
    Null,
    Any,
    File {
        #[serde(default)]
        accept: Vec<String>,
        #[serde(rename = "maxSize", default)]
        max_size: Option<u64>,
    },
    Id {
        table: String,
    },
    Ref {
        table: String,
    },
    Array {
        item: Box<Field>,
    },
    Literal {
        value: Value,
    },
    Union {
        members: Vec<Field>,
    },
    Optional {
        inner: Box<Field>,
    },
    Object {
        fields: BTreeMap<String, Field>,
    },
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Format {
    Datetime,
}

impl Schema {
    pub(super) fn check_table(&self, name: &str, table: &TableSchema) -> Result<(), Error> {
        let fail = |reason: &str| invalid(format!("Invalid schema table {name}: {reason}"));
        let Some(owner) = table.placement else {
            return Err(fail("v2 requires explicit placement"));
        };
        if table.legacy {
            if owner != Store::Server || table.sync.is_some() {
                return Err(fail("legacy tables must be server-only"));
            }
            return Ok(());
        }
        let fields = decode_fields(name, &table.description)?;
        for (key, field) in &fields {
            if key == "_id"
                || key == "_creationTime"
                || !identifier(key)
                || key.len() > MAX_NAME_BYTES
            {
                return Err(fail("invalid field name"));
            }
            field
                .check(self, table, true, true)
                .map_err(|why| fail(&format!("{key}: {why}")))?;
        }
        if let Some(sync) = &table.sync {
            if owner != Store::Runner
                || sync.mode != "one-way"
                || sync.writer != "single-runner"
                || sync.destination != "server"
                || sync.allow_delete
                || !sync.allow_append
            {
                return Err(fail(
                    "publication needs one Runner writer, append enabled and delete disabled",
                ));
            }
            let mut seen = BTreeSet::new();
            for key in &sync.visible_fields {
                if !fields.contains_key(key) || !seen.insert(key) {
                    return Err(fail("publication fields must be distinct declared fields"));
                }
                // Published rows arrive independently. A visible ref could
                // arrive before its target, even within one Runner mutation.
                if contains_ref(&table.description["fields"][key]) {
                    return Err(fail(&format!(
                        "{key}: publication cannot expose refs; use a typed ID instead"
                    )));
                }
            }
            if seen.is_empty()
                || fields.iter().any(|(key, field)| {
                    !seen.contains(key) && !matches!(field, Field::Optional { .. })
                })
            {
                return Err(fail("publication must include each required field"));
            }
        }
        Ok(())
    }

    pub(super) fn compile(
        &self,
        space: &DataSpace,
        store: Store,
    ) -> Result<Option<ActiveSchema>, Error> {
        if !self.is_v2() {
            return Ok(None);
        }
        let mut tables = BTreeMap::new();
        for (name, table) in &self.tables {
            let physical = space
                .table(&Table::new(name).map_err(data_error)?)
                .map_err(data_error)?;
            let fields = if table.legacy {
                BTreeMap::new()
            } else {
                decode_fields(name, &table.description)?
            };
            tables.insert(
                physical,
                Arc::new(Rules {
                    space: space.clone(),
                    name: name.clone(),
                    legacy: table.legacy,
                    sync: table.sync.clone(),
                    fields,
                }),
            );
        }
        Ok(Some(ActiveSchema { store, tables }))
    }

    pub(crate) fn check_change(&self, previous: &Schema) -> crate::Result<()> {
        for (name, old) in &previous.tables {
            if let Some(new) = self.tables.get(name) {
                if old.placement != new.placement || old.sync.is_some() != new.sync.is_some() {
                    return Err(crate::Error::Schema(format!(
                        "Table {name} changed its owner or publication mode; migrate explicitly"
                    )));
                }
                if !old.legacy && new.legacy {
                    return Err(crate::Error::Schema(format!(
                        "Table {name} cannot revert to unvalidated legacy writes"
                    )));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn changed_shape(&self, previous: &Schema, name: &str) -> bool {
        match (self.tables.get(name), previous.tables.get(name)) {
            (Some(now), Some(old)) => {
                now.description != old.description
                    || now.sync != old.sync
                    || now.legacy != old.legacy
            }
            _ => true,
        }
    }
}

fn decode_fields(name: &str, description: &Value) -> Result<BTreeMap<String, Field>, Error> {
    match Field::deserialize(description) {
        Ok(Field::Object { fields }) => Ok(fields),
        _ => Err(invalid(format!(
            "Invalid schema table {name}: expected an object of known field validators"
        ))),
    }
}

impl Field {
    fn check(
        &self,
        schema: &Schema,
        source: &TableSchema,
        top: bool,
        optional: bool,
    ) -> Result<(), &'static str> {
        match self {
            Self::Optional { inner } if optional => inner.check(schema, source, top, false),
            Self::Optional { .. } => Err("optional is only allowed once on an object field"),
            Self::Literal { value } if value.is_array() || value.is_object() => {
                Err("literal must be a scalar")
            }
            Self::Array { item } => item.check(schema, source, false, false),
            Self::Union { members } => {
                if members.is_empty() {
                    return Err("empty union");
                }
                members
                    .iter()
                    .try_for_each(|m| m.check(schema, source, false, false))
            }
            Self::Object { fields } => fields
                .values()
                .try_for_each(|f| f.check(schema, source, false, true)),
            Self::Id { table } => {
                let name = if let Some((plugin, name)) = table.rsplit_once('.') {
                    DataSpace::plugin(plugin).map_err(|_| "invalid ID target owner")?;
                    name
                } else {
                    table
                };
                Table::new(name).map(drop).map_err(|_| "invalid table ID")
            }
            Self::Ref { table } => {
                if !top {
                    return Err("refs must be top-level fields");
                }
                if let Some((plugin, name)) = table.rsplit_once('.') {
                    // A qualified reference needs the server catalog's dependency check
                    // in Schema::references. Runner stores are private per plugin.
                    if source.placement != Some(Store::Server)
                        || DataSpace::plugin(plugin).is_err()
                        || Table::new(name).is_err()
                    {
                        return Err("invalid cross-plugin reference");
                    }
                    return Ok(());
                }
                let Some(target) = schema.tables.get(table) else {
                    return Err("target is not registered");
                };
                if target.placement != source.placement {
                    return Err("refs require a target in the same store; use a typed ID instead");
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn validate(&self, value: &Data, space: &DataSpace, path: &str) -> Result<(), String> {
        let valid = match (self, value) {
            (Self::Any, _)
            | (Self::String { format: None } | Self::File { .. }, Data::String(_))
            | (Self::Number, Data::Number(_))
            | (Self::Boolean, Data::Bool(_))
            | (Self::Null, Data::Null) => true,
            (
                Self::String {
                    format: Some(Format::Datetime),
                },
                Data::String(s),
            ) => valid_datetime(s),
            (Self::Optional { inner }, v) => return inner.validate(v, space, path),
            (Self::Literal { value }, v) => json_equal(value, &v.clone().into_json_value()),
            (Self::Object { fields }, Data::Object(object)) => {
                return validate_fields(fields, object, space, path);
            }
            (Self::Array { item }, Data::Array(a)) => {
                for (i, v) in a.iter().enumerate() {
                    item.validate(v, space, &format!("{path}[{i}]"))?;
                }
                true
            }
            (Self::Union { members }, v) => {
                members.iter().any(|f| f.validate(v, space, path).is_ok())
            }
            (Self::Id { table } | Self::Ref { table }, Data::String(id)) => {
                let (owner, logical) = id
                    .split_once('/')
                    .map_or((None, id.as_str()), |(o, l)| (Some(o), l));
                let (matches_owner, expected) = if let Some((plugin, name)) = table.rsplit_once('.')
                {
                    (owner == Some(plugin), name)
                } else if matches!(self, Self::Ref { .. }) {
                    (owner == space.owner(), table.as_str())
                } else {
                    (
                        owner.is_none_or(|o| DataSpace::plugin(o).is_ok()),
                        table.as_str(),
                    )
                };
                matches_owner
                    && logical
                        .parse::<crate::Id>()
                        .is_ok_and(|id| id.table().as_str() == expected)
            }
            _ => false,
        };
        if valid {
            Ok(())
        } else {
            Err(format!("{path}: value does not match the declared type"))
        }
    }
}

fn valid_datetime(value: &str) -> bool {
    let b = value.as_bytes();
    if !(20..=35).contains(&b.len()) || b[10] != b'T' {
        return false;
    }
    let offset = if b.last() == Some(&b'Z') {
        1
    } else {
        6
    };
    let end = b.len() - offset;
    (end == 19 || (b[19] == b'.' && (21..=29).contains(&end)))
        && chrono::DateTime::parse_from_rfc3339(value).is_ok()
}

fn validate_fields(
    fields: &BTreeMap<String, Field>,
    object: &Object,
    space: &DataSpace,
    path: &str,
) -> Result<(), String> {
    for (name, field) in fields {
        match object.get(name) {
            Some(value) => field.validate(value, space, &format!("{path}.{name}"))?,
            None if matches!(field, Field::Optional { .. }) => {}
            None => return Err(format!("{path}.{name}: required field is missing")),
        }
    }
    for key in object.keys() {
        if !fields.contains_key(key) {
            return Err(format!(
                "{path}.{}: unexpected field",
                key.chars().take(MAX_NAME_BYTES).collect::<String>()
            ));
        }
    }
    Ok(())
}

impl Rules {
    pub(crate) fn validate(&self, row: &Document) -> crate::Result<()> {
        if self.legacy {
            return Ok(());
        }
        validate_fields(&self.fields, &row.fields, &self.space, &self.name)
            .map_err(|why| self.failure(row, &why))
    }
    pub(crate) fn failure(&self, row: &Document, why: &str) -> crate::Error {
        let plugin = self.space.owner().unwrap_or("<standalone>");
        crate::Error::Schema(format!(
            "Plugin {plugin}, row {}:{}: {why}",
            self.name,
            row.id.key()
        ))
    }
}
