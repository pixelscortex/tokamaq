use super::response::{answer, failure};
use super::*;
use crate::{
    data::Order,
    service::database_inspect::{
        FieldSpec, IndexSpec, PluginTableGroup, TableRowsQuery, TableSummary, clamp_limit,
        page_rows,
    },
};
use axum::extract::Query as HttpQuery;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Instant;

pub(super) const TABLES: &str = "/database/tables";
pub(super) const TABLE_ROWS: &str = "/database/tables/{plugin}/{table}";
pub(super) const RECORD: &str = "/database/record/{*id}";

pub(super) fn matches_path(path: Option<&str>) -> bool {
    matches!(path, Some(TABLES | TABLE_ROWS | RECORD))
}

pub(super) fn routes() -> Router<Adapter> {
    Router::new()
        .route(TABLES, get(list_tables))
        .route(TABLE_ROWS, get(table_rows))
        .route(RECORD, get(get_record))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowsParams {
    index: Option<String>,
    order: Option<String>,
    filter_field: Option<String>,
    filter_op: Option<String>,
    filter_value: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn list_tables(State(adapter): State<Adapter>) -> Response {
    let members = adapter.identities.inspect_members();
    let devices = adapter.identities.inspect_devices();
    let host_group = PluginTableGroup {
        id: "host".into(),
        title: "Host".into(),
        version: None,
        tables: vec![
            TableSummary {
                plugin: "host".into(),
                table: "members".into(),
                row_count: members.len(),
                fields: host_member_fields(),
                indexes: vec![],
            },
            TableSummary {
                plugin: "host".into(),
                table: "devices".into(),
                row_count: devices.len(),
                fields: host_device_fields(),
                indexes: vec![],
            },
        ],
    };
    match adapter.server.inspect_tables().await {
        Ok(mut payload) => {
            let mut groups = vec![json!(host_group)];
            if let Some(plugin_groups) = payload.get_mut("groups").and_then(Value::as_array_mut) {
                groups.append(plugin_groups);
            }
            answer(StatusCode::OK, json!({ "groups": groups }))
        }
        Err(error) => failure(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
    }
}

async fn table_rows(
    State(adapter): State<Adapter>,
    Path((plugin, table)): Path<(String, String)>,
    HttpQuery(params): HttpQuery<RowsParams>,
) -> Response {
    let order = match params.order.as_deref() {
        Some("asc") => Order::Asc,
        _ => Order::Desc,
    };
    let query = TableRowsQuery {
        plugin: plugin.clone(),
        table: table.clone(),
        index: params.index.filter(|v| !v.is_empty()),
        order,
        filter_field: params.filter_field.filter(|v| !v.is_empty()),
        filter_op: params.filter_op.filter(|v| !v.is_empty()),
        filter_value: params.filter_value,
        limit: clamp_limit(params.limit),
        offset: params.offset.unwrap_or(0),
    };
    if plugin == "host" {
        return host_table_rows(&adapter, query);
    }
    match adapter.server.inspect_table_rows(query).await {
        Ok(payload) => answer(StatusCode::OK, payload),
        Err(error) => failure(StatusCode::BAD_REQUEST, &error.to_string()),
    }
}

async fn get_record(State(adapter): State<Adapter>, Path(id): Path<String>) -> Response {
    if let Some(rest) = id.strip_prefix("host/") {
        return host_record(&adapter, &id, rest);
    }
    match adapter.server.inspect_record(id).await {
        Ok(payload) => answer(StatusCode::OK, payload),
        Err(error) => failure(StatusCode::BAD_REQUEST, &error.to_string()),
    }
}

fn host_table_rows(adapter: &Adapter, query: TableRowsQuery) -> Response {
    let started = Instant::now();
    let (mut rows, fields) = match query.table.as_str() {
        "members" => (adapter.identities.inspect_members(), host_member_fields()),
        "devices" => (adapter.identities.inspect_devices(), host_device_fields()),
        other => {
            return failure(
                StatusCode::BAD_REQUEST,
                &format!("Unknown host table: {other}"),
            );
        }
    };
    rows.sort_by(|a, b| {
        let ta = a.get("_creationTime").and_then(Value::as_u64).unwrap_or(0);
        let tb = b.get("_creationTime").and_then(Value::as_u64).unwrap_or(0);
        ta.cmp(&tb)
    });
    if matches!(query.order, Order::Desc) {
        rows.reverse();
    }
    let payload = page_rows(
        &query,
        "Host".into(),
        None,
        rows,
        fields,
        Vec::<IndexSpec>::new(),
        started.elapsed().as_secs_f64() * 1000.0,
    );
    answer(StatusCode::OK, payload)
}

fn host_record(adapter: &Adapter, full_id: &str, rest: &str) -> Response {
    let Some((table, _)) = rest.split_once(':') else {
        return failure(StatusCode::BAD_REQUEST, "Invalid host record id");
    };
    let rows = match table {
        "members" => adapter.identities.inspect_members(),
        "devices" => adapter.identities.inspect_devices(),
        _ => return failure(StatusCode::BAD_REQUEST, "Unknown host table"),
    };
    let record = rows
        .into_iter()
        .find(|row| row.get("_id").and_then(Value::as_str) == Some(full_id));
    answer(
        StatusCode::OK,
        json!({
            "id": full_id,
            "plugin": "host",
            "table": table,
            "record": record,
        }),
    )
}

fn host_member_fields() -> Vec<FieldSpec> {
    vec![
        sys_field("_id", "id"),
        sys_field("_creationTime", "timestamp"),
        host_field("id", "string", "v.string()", false, None),
        host_field("name", "string", "v.string()", false, None),
        host_field(
            "role",
            "string",
            "v.union(\"owner\", \"admin\", \"member\")",
            false,
            None,
        ),
        host_field("createdAt", "timestamp", "v.number()", false, None),
    ]
}

fn host_device_fields() -> Vec<FieldSpec> {
    vec![
        sys_field("_id", "id"),
        sys_field("_creationTime", "timestamp"),
        host_field("id", "string", "v.string()", false, None),
        host_field("name", "string", "v.string()", false, None),
        host_field(
            "memberId",
            "id<host/members>",
            "v.id(\"host/members\")",
            false,
            Some("host/members"),
        ),
        host_field("memberName", "string", "v.string()", false, None),
        host_field("online", "boolean", "v.boolean()", false, None),
        host_field(
            "lastSeen",
            "timestamp?",
            "v.optional(v.number())",
            true,
            None,
        ),
    ]
}

fn sys_field(name: &str, type_label: &str) -> FieldSpec {
    FieldSpec {
        name: name.into(),
        type_label: type_label.into(),
        validator: "system".into(),
        optional: false,
        ref_target: None,
        indexed_by: vec![],
    }
}

fn host_field(
    name: &str,
    type_label: &str,
    validator: &str,
    optional: bool,
    ref_target: Option<&str>,
) -> FieldSpec {
    FieldSpec {
        name: name.into(),
        type_label: type_label.into(),
        validator: validator.into(),
        optional,
        ref_target: ref_target.map(str::to_owned),
        indexed_by: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_projections_omit_credentials_and_bootstrap_secrets() {
        let identities = Identities::bootstrap("super-secret-bootstrap-token-1234567890");
        let members = identities.inspect_members();
        assert_eq!(members.len(), 1);
        let owner = &members[0];
        assert!(owner.get("token_hash").is_none());
        assert!(owner.get("tokenHash").is_none());
        assert!(owner.get("accounts").is_none());
        assert_eq!(owner["role"], "owner");
        assert!(owner["_id"].as_str().unwrap().starts_with("host/members:"));

        // Bootstrap device is excluded from host/devices inspection.
        let devices = identities.inspect_devices();
        assert!(devices.is_empty());

        let owner_id = owner["id"].as_str().unwrap().to_owned();
        let (_dev, _key) = identities.issue_device(&owner_id, "MacBook").unwrap();
        let devices = identities.inspect_devices();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0]["name"], "MacBook");
        assert!(devices[0].get("token_hash").is_none());
        assert!(devices[0].get("tokenHash").is_none());
        assert_eq!(
            devices[0]["memberId"].as_str().unwrap(),
            format!("host/members:{owner_id}")
        );
    }

    #[test]
    fn page_rows_filters_and_reports_distinct_values_on_no_match() {
        let rows = vec![
            json!({"_id": "chat/threads:1", "title": "Alpha", "archived": false, "count": 5}),
            json!({"_id": "chat/threads:2", "title": "Beta", "archived": true, "count": 12}),
            json!({"_id": "chat/threads:3", "title": "Gamma", "archived": false, "count": 20}),
        ];
        let query = TableRowsQuery {
            plugin: "chat".into(),
            table: "threads".into(),
            index: None,
            order: Order::Desc,
            filter_field: Some("archived".into()),
            filter_op: Some("eq".into()),
            filter_value: Some("false".into()),
            limit: 1,
            offset: 0,
        };
        let res = page_rows(
            &query,
            "Chat".into(),
            Some("0.3.1".into()),
            rows.clone(),
            vec![],
            vec![],
            0.4,
        );
        assert_eq!(res["totalCount"], 3);
        assert_eq!(res["matchedCount"], 2);
        assert_eq!(res["rows"].as_array().unwrap().len(), 1);
        assert_eq!(res["hasMore"], true);
        assert_eq!(res["nextOffset"], 1);

        let no_match = TableRowsQuery {
            filter_field: Some("title".into()),
            filter_op: Some("eq".into()),
            filter_value: Some("Nope".into()),
            ..query
        };
        let empty = page_rows(&no_match, "Chat".into(), None, rows, vec![], vec![], 0.2);
        assert_eq!(empty["matchedCount"], 0);
        assert_eq!(empty["distinctValues"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn database_routes_are_owner_only() {
        assert!(role_allowed(Role::Owner, TABLES, true, false));
        assert!(!role_allowed(Role::Admin, TABLES, true, false));
        assert!(!role_allowed(Role::Member, TABLES, true, false));
    }
}
