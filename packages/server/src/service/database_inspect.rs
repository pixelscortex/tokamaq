use super::*;
use crate::data::{Order, Table};
use crate::schema::{Schema, Store};
use serde::Serialize;
use serde_json::{Map, Value as JsonValue, json};
use std::time::Instant;

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

#[derive(Clone, Debug)]
pub(crate) struct TableRowsQuery {
    pub plugin: String,
    pub table: String,
    pub index: Option<String>,
    pub order: Order,
    pub filter_field: Option<String>,
    pub filter_op: Option<String>,
    pub filter_value: Option<String>,
    pub limit: usize,
    pub offset: usize,
}

pub(crate) enum DatabaseInspect {
    Tables(Option<JsonValue>, oneshot::Sender<Result<JsonValue, Error>>),
    Rows(
        TableRowsQuery,
        Option<JsonValue>,
        oneshot::Sender<Result<JsonValue, Error>>,
    ),
    Record(String, oneshot::Sender<Result<JsonValue, Error>>),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FieldSpec {
    pub name: String,
    pub type_label: String,
    pub validator: String,
    pub optional: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_target: Option<String>,
    pub indexed_by: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexSpec {
    pub name: String,
    pub fields: Vec<String>,
    pub unique: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TableSummary {
    pub plugin: String,
    pub table: String,
    pub row_count: usize,
    pub fields: Vec<FieldSpec>,
    pub indexes: Vec<IndexSpec>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginTableGroup {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub tables: Vec<TableSummary>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DistinctCount {
    pub value: JsonValue,
    pub count: usize,
}

impl Coordinator {
    pub(super) async fn inspect_database(&mut self, request: DatabaseInspect) {
        use tokamaq_telemetry::tracing::{self, Instrument as _};
        match request {
            DatabaseInspect::Tables(fallback_schema, reply) => {
                let span = tracing::info_span!("database.inspect_tables");
                let _ = reply.send(
                    self.inspect_tables(fallback_schema.as_ref())
                        .instrument(span)
                        .await,
                );
            }
            DatabaseInspect::Rows(query, fallback_schema, reply) => {
                let span = tracing::info_span!(
                    "database.inspect_rows",
                    plugin = %query.plugin,
                    table = %query.table,
                );
                let _ = reply.send(
                    self.inspect_rows(query, fallback_schema.as_ref())
                        .instrument(span)
                        .await,
                );
            }
            DatabaseInspect::Record(id, reply) => {
                let span = tracing::info_span!("database.inspect_record");
                let _ = reply.send(self.inspect_record(&id).instrument(span).await);
            }
        }
    }

    async fn inspect_tables(
        &self,
        fallback_schema: Option<&JsonValue>,
    ) -> Result<JsonValue, Error> {
        let tx = self
            .database
            .read_only()
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let mut groups = Vec::new();
        if let Some(loaded) = &self.plugins {
            for id in &loaded.catalog.order {
                let Some(artifact) = loaded.catalog.plugins.get(id) else {
                    continue;
                };
                let Some(schema) = loaded.plugin_schema(id) else {
                    continue;
                };
                let space = DataSpace::plugin(id).map_err(|e| Error::Invalid(e.to_string()))?;
                let tables = collect_plugin_tables(&tx, id, &space, schema).await?;
                if tables.is_empty() {
                    continue;
                }
                groups.push(PluginTableGroup {
                    id: id.clone(),
                    title: artifact
                        .manifest
                        .plugin
                        .name
                        .clone()
                        .unwrap_or_else(|| id.clone()),
                    version: Some(artifact.manifest.plugin.version.to_string()),
                    tables,
                });
            }
        } else if let Some(tables_val) = fallback_schema {
            let tables = collect_plugin_tables(&tx, "app", &self.space, tables_val).await?;
            if !tables.is_empty() {
                groups.push(PluginTableGroup {
                    id: "app".into(),
                    title: "App".into(),
                    version: None,
                    tables,
                });
            }
        }
        let _ = tx.commit().await;
        Ok(json!({ "groups": groups }))
    }

    async fn inspect_rows(
        &self,
        query: TableRowsQuery,
        fallback_schema: Option<&JsonValue>,
    ) -> Result<JsonValue, Error> {
        let started = Instant::now();
        let (plugin_title, plugin_version, space, schema) =
            self.resolve_plugin(&query.plugin, fallback_schema)?;
        let mut tx = self
            .database
            .read_only()
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let schema = inspector_schema(&tx, schema)?;
        let table_def = schema["tables"].get(&query.table).ok_or_else(|| {
            Error::Invalid(format!("Unknown table: {}/{}", query.plugin, query.table))
        })?;
        let logical = Table::new(&query.table).map_err(|e| Error::Invalid(e.to_string()))?;
        let physical = space
            .table(&logical)
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let (fields, indexes) = parse_table_spec(table_def);
        if let Some(index_name) = &query.index
            && !indexes.iter().any(|idx| idx.name == *index_name)
        {
            return Err(Error::Invalid(format!("Unknown index: {index_name}")));
        }

        let mut runner = tx.query(&physical).order(query.order);
        if let Some(index_name) = &query.index {
            runner = runner.with_index(index_name);
        }
        let docs = runner
            .collect()
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let _ = tx.commit().await;

        let presented: Vec<JsonValue> = docs
            .into_iter()
            .map(|doc| space.document(doc))
            .collect::<crate::data::Result<_>>()
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let result = page_rows(
            &query,
            plugin_title,
            plugin_version,
            presented,
            fields,
            indexes,
            started.elapsed().as_secs_f64() * 1000.0,
        );
        Ok(result)
    }

    async fn inspect_record(&self, raw_id: &str) -> Result<JsonValue, Error> {
        let (plugin, space, table_name) = self.resolve_record_space(raw_id)?;
        let physical = space
            .id(raw_id)
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let mut tx = self
            .database
            .read_only()
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let doc = tx
            .get(&physical)
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let _ = tx.commit().await;
        let record = doc
            .map(|row| space.document(row))
            .transpose()
            .map_err(|e| Error::Invalid(e.to_string()))?;
        Ok(json!({
            "id": raw_id,
            "plugin": plugin,
            "table": table_name,
            "record": record,
        }))
    }

    fn resolve_plugin<'a>(
        &'a self,
        plugin: &str,
        fallback_schema: Option<&'a JsonValue>,
    ) -> Result<(String, Option<String>, DataSpace, &'a JsonValue), Error> {
        if let Some(loaded) = &self.plugins {
            let artifact = loaded
                .catalog
                .plugins
                .get(plugin)
                .ok_or_else(|| Error::Invalid(format!("Unknown plugin: {plugin}")))?;
            let schema = loaded
                .plugin_schema(plugin)
                .ok_or_else(|| Error::Invalid(format!("Plugin {plugin} has no schema")))?;
            let space = DataSpace::plugin(plugin).map_err(|e| Error::Invalid(e.to_string()))?;
            return Ok((
                artifact
                    .manifest
                    .plugin
                    .name
                    .clone()
                    .unwrap_or_else(|| plugin.to_owned()),
                Some(artifact.manifest.plugin.version.to_string()),
                space,
                schema,
            ));
        }
        let schema = fallback_schema.ok_or_else(|| Error::Invalid("App has no schema".into()))?;
        Ok(("App".into(), None, self.space.clone(), schema))
    }

    fn resolve_record_space(&self, raw_id: &str) -> Result<(String, DataSpace, String), Error> {
        if let Some((plugin, rest)) = raw_id.split_once('/') {
            let Some((table, _)) = rest.split_once(':') else {
                return Err(Error::Invalid("Invalid record id".into()));
            };
            if let Some(loaded) = &self.plugins
                && !loaded.catalog.plugins.contains_key(plugin)
            {
                return Err(Error::Invalid(format!("Unknown plugin: {plugin}")));
            }
            let space = DataSpace::plugin(plugin).map_err(|e| Error::Invalid(e.to_string()))?;
            return Ok((plugin.to_owned(), space, table.to_owned()));
        }
        let Some((table, _)) = raw_id.split_once(':') else {
            return Err(Error::Invalid("Invalid record id".into()));
        };
        Ok(("app".into(), self.space.clone(), table.to_owned()))
    }
}

fn inspector_schema<'a>(
    tx: &crate::data::Transaction,
    schema: &'a JsonValue,
) -> Result<std::borrow::Cow<'a, JsonValue>, Error> {
    if schema["version"] != 2 {
        return Ok(std::borrow::Cow::Borrowed(schema));
    }
    let store = if tx.is_runner_store() {
        Store::Runner
    } else {
        Store::Server
    };
    let selected = Schema::parse(schema)?.for_store(store);
    serde_json::to_value(selected)
        .map(std::borrow::Cow::Owned)
        .map_err(|e| Error::Invalid(e.to_string()))
}

async fn collect_plugin_tables(
    tx: &crate::data::Transaction,
    plugin_id: &str,
    space: &DataSpace,
    schema: &JsonValue,
) -> Result<Vec<TableSummary>, Error> {
    let schema = inspector_schema(tx, schema)?;
    let Some(tables_map) = schema.get("tables").and_then(JsonValue::as_object) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(tables_map.len());
    for (name, definition) in tables_map {
        let logical = Table::new(name).map_err(|e| Error::Invalid(e.to_string()))?;
        let physical = space
            .table(&logical)
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let row_count = tx
            .count_table(&physical)
            .await
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let (fields, indexes) = parse_table_spec(definition);
        out.push(TableSummary {
            plugin: plugin_id.to_owned(),
            table: name.clone(),
            row_count,
            fields,
            indexes,
        });
    }
    Ok(out)
}

pub(crate) fn page_rows(
    query: &TableRowsQuery,
    plugin_title: String,
    plugin_version: Option<String>,
    rows: Vec<JsonValue>,
    fields: Vec<FieldSpec>,
    indexes: Vec<IndexSpec>,
    duration_ms: f64,
) -> JsonValue {
    let total_count = rows.len();
    let filtered: Vec<JsonValue> = match (&query.filter_field, &query.filter_value) {
        (Some(field), Some(raw_value)) if !field.is_empty() => {
            let op = query.filter_op.as_deref().unwrap_or("eq");
            rows.iter()
                .filter(|row| matches_filter(row.get(field), op, raw_value))
                .cloned()
                .collect()
        }
        _ => rows.clone(),
    };
    let matched_count = filtered.len();
    let distinct_values = if matched_count == 0 {
        query
            .filter_field
            .as_deref()
            .filter(|f| !f.is_empty())
            .map(|field| compute_distinct(&rows, field))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let limit = query.limit.clamp(1, MAX_LIMIT);
    let offset = query.offset.min(matched_count);
    let end = (offset + limit).min(matched_count);
    let page = filtered[offset..end].to_vec();
    let has_more = end < matched_count;
    json!({
        "plugin": query.plugin,
        "pluginTitle": plugin_title,
        "pluginVersion": plugin_version,
        "table": query.table,
        "rows": page,
        "totalCount": total_count,
        "matchedCount": matched_count,
        "hasMore": has_more,
        "nextOffset": has_more.then_some(end),
        "durationMs": (duration_ms * 100.0).round() / 100.0,
        "fields": fields,
        "indexes": indexes,
        "distinctValues": distinct_values,
    })
}

pub(crate) fn clamp_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

fn compute_distinct(rows: &[JsonValue], field: &str) -> Vec<DistinctCount> {
    let mut counts: BTreeMap<String, (JsonValue, usize)> = BTreeMap::new();
    for row in rows {
        let value = row.get(field).cloned().unwrap_or(JsonValue::Null);
        let key = value.to_string();
        counts
            .entry(key)
            .and_modify(|(_, count)| *count += 1)
            .or_insert((value, 1));
    }
    let mut list: Vec<DistinctCount> = counts
        .into_values()
        .map(|(value, count)| DistinctCount { value, count })
        .collect();
    list.sort_by_key(|entry| std::cmp::Reverse(entry.count));
    list.truncate(8);
    list
}

fn matches_filter(cell: Option<&JsonValue>, op: &str, raw_value: &str) -> bool {
    let actual = cell.unwrap_or(&JsonValue::Null);
    if op == "contains" {
        return match actual {
            JsonValue::String(text) => text
                .to_ascii_lowercase()
                .contains(&raw_value.to_ascii_lowercase()),
            other => other
                .to_string()
                .to_ascii_lowercase()
                .contains(&raw_value.to_ascii_lowercase()),
        };
    }
    let expected = parse_filter_operand(raw_value);
    match op {
        "eq" => values_equal(actual, &expected, raw_value),
        "neq" => !values_equal(actual, &expected, raw_value),
        "gt" | "gte" | "lt" | "lte" => compare_values(actual, &expected, op),
        _ => values_equal(actual, &expected, raw_value),
    }
}

fn parse_filter_operand(raw: &str) -> JsonValue {
    let trimmed = raw.trim();
    if trimmed == "null" {
        return JsonValue::Null;
    }
    if trimmed == "true" {
        return JsonValue::Bool(true);
    }
    if trimmed == "false" {
        return JsonValue::Bool(false);
    }
    if let Ok(number) = trimmed.parse::<f64>()
        && let Some(num) = serde_json::Number::from_f64(number)
    {
        return JsonValue::Number(num);
    }
    JsonValue::String(trimmed.to_owned())
}

fn values_equal(actual: &JsonValue, expected: &JsonValue, raw: &str) -> bool {
    if actual == expected {
        return true;
    }
    match (actual, expected) {
        (JsonValue::Number(a), JsonValue::Number(b)) => a.as_f64() == b.as_f64(),
        (JsonValue::String(text), _) => text == raw.trim(),
        _ => false,
    }
}

fn compare_values(actual: &JsonValue, expected: &JsonValue, op: &str) -> bool {
    let ord = match (actual, expected) {
        (JsonValue::Number(a), JsonValue::Number(b)) => a
            .as_f64()
            .zip(b.as_f64())
            .and_then(|(x, y)| x.partial_cmp(&y)),
        (JsonValue::String(a), JsonValue::String(b)) => Some(a.cmp(b)),
        _ => None,
    };
    let Some(ord) = ord else {
        return false;
    };
    match op {
        "gt" => ord.is_gt(),
        "gte" => ord.is_ge(),
        "lt" => ord.is_lt(),
        "lte" => ord.is_le(),
        _ => false,
    }
}

fn parse_table_spec(definition: &JsonValue) -> (Vec<FieldSpec>, Vec<IndexSpec>) {
    let indexes: Vec<IndexSpec> = definition
        .get("indexes")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.to_owned();
                    let fields = item
                        .get("fields")?
                        .as_array()?
                        .iter()
                        .filter_map(|f| f.as_str().map(str::to_owned))
                        .collect();
                    let unique = item
                        .get("unique")
                        .and_then(JsonValue::as_bool)
                        .unwrap_or(false);
                    Some(IndexSpec {
                        name,
                        fields,
                        unique,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut fields = vec![
        FieldSpec {
            name: "_id".into(),
            type_label: "id".into(),
            validator: "system".into(),
            optional: false,
            ref_target: None,
            indexed_by: vec!["primary".into()],
        },
        FieldSpec {
            name: "_creationTime".into(),
            type_label: "timestamp".into(),
            validator: "system".into(),
            optional: false,
            ref_target: None,
            indexed_by: vec!["default order".into()],
        },
    ];
    let declared = definition
        .get("description")
        .and_then(|d| d.get("fields"))
        .and_then(JsonValue::as_object);
    if let Some(map) = declared {
        for (name, desc) in map {
            fields.push(build_field_spec(name, desc, &indexes));
        }
    }
    (fields, indexes)
}

fn build_field_spec(name: &str, desc: &JsonValue, indexes: &[IndexSpec]) -> FieldSpec {
    let optional = desc.get("kind").and_then(JsonValue::as_str) == Some("optional");
    let inner = if optional {
        desc.get("inner").unwrap_or(desc)
    } else {
        desc
    };
    let ref_target = extract_ref_target(inner);
    let indexed_by = indexes
        .iter()
        .filter(|idx| idx.fields.iter().any(|f| f == name))
        .map(|idx| idx.name.clone())
        .collect();
    FieldSpec {
        name: name.to_owned(),
        type_label: format_short_type(inner, optional),
        validator: format_validator(desc),
        optional,
        ref_target,
        indexed_by,
    }
}

fn extract_ref_target(desc: &JsonValue) -> Option<String> {
    match desc.get("kind").and_then(JsonValue::as_str)? {
        "id" | "ref" => desc
            .get("table")
            .and_then(JsonValue::as_str)
            .map(str::to_owned),
        "array" => desc.get("item").and_then(extract_ref_target),
        _ => None,
    }
}

fn format_short_type(desc: &JsonValue, optional: bool) -> String {
    let base = match desc
        .get("kind")
        .and_then(JsonValue::as_str)
        .unwrap_or("any")
    {
        "string" => "string".into(),
        "number" => "number".into(),
        "boolean" => "boolean".into(),
        "null" => "null".into(),
        "file" => "file".into(),
        "id" | "ref" => {
            let table = desc
                .get("table")
                .and_then(JsonValue::as_str)
                .unwrap_or("id");
            format!("id<{table}>")
        }
        "literal" => desc
            .get("value")
            .map_or_else(|| "literal".into(), JsonValue::to_string),
        "array" => {
            let item = desc
                .get("item")
                .map_or_else(|| "any".into(), |i| format_short_type(i, false));
            format!("{item}[]")
        }
        "object" => "object".into(),
        "union" => "union".into(),
        _ => "any".into(),
    };
    if optional {
        format!("{base}?")
    } else {
        base
    }
}

fn format_validator(desc: &JsonValue) -> String {
    match desc
        .get("kind")
        .and_then(JsonValue::as_str)
        .unwrap_or("any")
    {
        "string" => "v.string()".into(),
        "number" => "v.number()".into(),
        "boolean" => "v.boolean()".into(),
        "null" => "v.null()".into(),
        "any" => "v.any()".into(),
        "file" => "v.file()".into(),
        "literal" => format!(
            "v.literal({})",
            desc.get("value")
                .map_or_else(|| "null".into(), JsonValue::to_string)
        ),
        "id" => format!(
            "v.id(\"{}\")",
            desc.get("table").and_then(JsonValue::as_str).unwrap_or("")
        ),
        "ref" => format!(
            "v.ref(\"{}\")",
            desc.get("table").and_then(JsonValue::as_str).unwrap_or("")
        ),
        "optional" => format!(
            "v.optional({})",
            desc.get("inner")
                .map_or_else(|| "v.any()".into(), format_validator)
        ),
        "array" => format!(
            "v.array({})",
            desc.get("item")
                .map_or_else(|| "v.any()".into(), format_validator)
        ),
        "union" => {
            let parts: Vec<String> = desc
                .get("members")
                .and_then(JsonValue::as_array)
                .map(|m| m.iter().map(format_validator).collect())
                .unwrap_or_default();
            format!("v.union({})", parts.join(", "))
        }
        "object" => {
            let keys = desc
                .get("fields")
                .and_then(JsonValue::as_object)
                .map_or(0, Map::len);
            format!("v.object({{{keys} fields}})")
        }
        other => format!("v.{other}()"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::{Database, Storage, json_object};

    #[tokio::test]
    async fn mixed_plugin_lists_server_rows_and_only_public_runner_fields() {
        let schema = json!({"version":2, "tables":{
            "threads":{"placement":"server","description":{"kind":"object","fields":{
                "title":{"kind":"string"}
            }}},
            "drafts":{"placement":"runner","description":{"kind":"object","fields":{
                "text":{"kind":"string"}
            }}},
            "output":{"placement":"runner","description":{"kind":"object","fields":{
                "text":{"kind":"string"},
                "path":{"kind":"optional","inner":{"kind":"string"}}
            }},"indexes":[
                {"name":"by_text","fields":["text"],"unique":false},
                {"name":"by_path","fields":["path"],"unique":false}
            ],"sync":{
                "mode":"one-way","writer":"single-runner","destination":"server",
                "visibleFields":["text"],"allowAppend":true,"allowUpdate":true,"allowDelete":false
            }}
        }});
        let db = Database::open(Storage::Memory).await.unwrap();
        let space = DataSpace::plugin("chat").unwrap();
        let physical = |name| space.table(&Table::new(name).unwrap()).unwrap();
        let mut tx = db.begin().await.unwrap();
        Schema::parse(&schema)
            .unwrap()
            .install(&mut tx, &space, Store::Server, "mixed")
            .await
            .unwrap();
        tx.insert(
            &physical("threads"),
            json_object(&json!({"title":"visible"})).unwrap(),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        let tx = db.read_only().await.unwrap();
        let tables = collect_plugin_tables(&tx, "chat", &space, &schema)
            .await
            .unwrap();
        assert_eq!(tables.len(), 2);
        let threads = tables.iter().find(|t| t.table == "threads").unwrap();
        assert_eq!(threads.row_count, 1);
        let output = tables.iter().find(|t| t.table == "output").unwrap();
        assert!(output.fields.iter().any(|f| f.name == "text"));
        assert!(!output.fields.iter().any(|f| f.name == "path"));
        assert_eq!(output.indexes.len(), 1);
        assert_eq!(output.indexes[0].name, "by_text");
        assert!(matches!(
            tx.count_table(&physical("drafts")).await,
            Err(crate::data::Error::AccessDenied)
        ));
        tx.rollback().await.unwrap();
    }
}
