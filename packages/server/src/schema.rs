//! File storage rules remain host-specific. Database schema checks are shared with Runners.
use crate::Error;
pub(crate) use crate::data::schema::{RefTargets, Schema, Store};
use serde::Deserialize;
use serde_json::Value;

impl From<crate::data::schema::SchemaError> for Error {
    fn from(error: crate::data::schema::SchemaError) -> Self {
        match error {
            crate::data::schema::SchemaError::IndexBackfill(message) => {
                Self::IndexBackfill(message)
            }
            crate::data::schema::SchemaError::Invalid(message) => Self::Invalid(message),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileRules {
    #[serde(default)]
    pub accept: Vec<String>,
    #[serde(default = "default_file_size")]
    pub max_size: u64,
}

fn default_file_size() -> u64 {
    100_000_000
}

pub(crate) fn file_rules(schema: &Value, field: &str) -> Result<FileRules, Error> {
    let (table, name) = field
        .split_once('.')
        .filter(|(table, name)| !table.is_empty() && !name.is_empty() && !name.contains('.'))
        .ok_or_else(|| invalid("Expected a storage field in table.field form"))?;
    let definition = schema["tables"]
        .get(table)
        .ok_or_else(|| invalid(format!("Unknown storage table {table}")))?;
    let description = definition["description"]["fields"]
        .get(name)
        .ok_or_else(|| invalid(format!("Unknown storage field {field}")))?;
    let description = if description["kind"] == "optional" {
        &description["inner"]
    } else {
        description
    };
    if description["kind"] != "file" {
        return Err(invalid(format!(
            "Storage field {field} must be declared with v.file()"
        )));
    }
    FileRules::deserialize(description)
        .map_err(|error| invalid(format!("Invalid v.file() rules for {field}: {error}")))
}

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}
