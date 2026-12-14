use super::response::answer;
use super::*;
use axum::extract::Query as HttpQuery;
use serde::Deserialize;

pub(super) const EVENTS: &str = "/diagnostics/events";
pub(super) const EXPORT: &str = "/diagnostics/export";

pub(super) fn matches_path(path: Option<&str>) -> bool {
    matches!(path, Some(EVENTS | EXPORT))
}

pub(super) fn routes() -> Router<Adapter> {
    Router::new()
        .route(EVENTS, get(events))
        .route(EXPORT, get(export))
}

async fn export() -> Response {
    let bytes = tokio::task::spawn_blocking(|| {
        tokamaq_telemetry::export_jsonl(tokamaq_telemetry::EXPORT_BYTES)
    })
    .await
    .unwrap_or_default();
    (
        [
            ("content-type", "application/x-ndjson"),
            ("cache-control", "no-store"),
        ],
        bytes,
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsParams {
    after: Option<u64>,
    limit: Option<usize>,
    level: Option<String>,
    target: Option<String>,
}

async fn events(HttpQuery(params): HttpQuery<EventsParams>) -> Response {
    let page = tokamaq_telemetry::query_events(
        params.after.unwrap_or(0),
        params.limit.unwrap_or(100),
        params.level.as_deref(),
        params.target.as_deref(),
    );
    answer(StatusCode::OK, serde_json::json!(page))
}
