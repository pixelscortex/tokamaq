use serde::Serialize;
use serde_json::{Map, Value};
use std::{
    collections::VecDeque,
    sync::{
        OnceLock, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tracing::{Event, Subscriber, field::Visit, span};
use tracing_subscriber::{Layer, layer::Context, registry::LookupSpan};

const DEFAULT_CAPACITY: usize = 2_000;
const MAX_FIELD_LEN: usize = 256;
const MAX_STACK_LEN: usize = 4 * 1024;
/// Quick plugin calls that succeed would push everything else out.
const SLOW_CALL_MS: f64 = 100.0;

/// Redact any field whose key looks like a credential or secret material.
fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("api_key")
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEvent {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub service: String,
    pub kind: &'static str,
    pub level: String,
    pub target: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub fields: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsPage {
    pub events: Vec<TelemetryEvent>,
    pub dropped: u64,
    pub latest_seq: u64,
}

struct RingStore {
    service: String,
    capacity: usize,
    seq: AtomicU64,
    dropped: AtomicU64,
    items: RwLock<VecDeque<TelemetryEvent>>,
}

impl RingStore {
    fn new(service: String, capacity: usize) -> Self {
        Self {
            service,
            capacity,
            seq: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            items: RwLock::new(VecDeque::with_capacity(capacity.min(256))),
        }
    }

    fn push(&self, mut event: TelemetryEvent) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        event.seq = seq;
        crate::file_sink::push(&event);
        if let Ok(mut guard) = self.items.write() {
            while guard.len() >= self.capacity {
                guard.pop_front();
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
            guard.push_back(event);
        }
    }

    fn query(
        &self,
        after_seq: u64,
        limit: usize,
        min_level: Option<&str>,
        target_prefix: Option<&str>,
    ) -> EventsPage {
        let cap = limit.clamp(1, 500);
        let min_rank = min_level.map(level_rank).unwrap_or(0);
        let events = self
            .items
            .read()
            .map(|guard| {
                guard
                    .iter()
                    .filter(|ev| ev.seq > after_seq)
                    .filter(|ev| level_rank(&ev.level) >= min_rank)
                    .filter(|ev| target_prefix.is_none_or(|prefix| ev.target.starts_with(prefix)))
                    .take(cap)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        EventsPage {
            events,
            dropped: self.dropped.load(Ordering::Relaxed),
            latest_seq: self.seq.load(Ordering::Relaxed),
        }
    }
}

fn level_rank(level: &str) -> u8 {
    match level.to_ascii_lowercase().as_str() {
        "error" => 4,
        "warn" | "warning" => 3,
        "info" => 2,
        "debug" => 1,
        _ => 0,
    }
}

static GLOBAL_RING: OnceLock<RingStore> = OnceLock::new();

pub(crate) fn export(max_bytes: usize) -> Vec<u8> {
    GLOBAL_RING
        .get()
        .and_then(|store| store.items.read().ok())
        .map(|items| crate::recent_jsonl(&items, max_bytes))
        .unwrap_or_default()
}

pub(crate) fn init_ring(service: &'static str) {
    let _ = GLOBAL_RING.set(RingStore::new(service.to_owned(), DEFAULT_CAPACITY));
}

pub fn query_events(
    after_seq: u64,
    limit: usize,
    min_level: Option<&str>,
    target_prefix: Option<&str>,
) -> EventsPage {
    match GLOBAL_RING.get() {
        Some(store) => store.query(after_seq, limit, min_level, target_prefix),
        None => EventsPage {
            events: Vec::new(),
            dropped: 0,
            latest_seq: 0,
        },
    }
}

struct SpanData {
    started: Instant,
    fields: Map<String, Value>,
}

struct FieldCollector {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl FieldCollector {
    fn new() -> Self {
        Self {
            message: None,
            fields: Map::new(),
        }
    }

    fn record_value(&mut self, name: &str, value: Value) {
        // A number under such a name is a count, e.g. `input_tokens`.
        if is_sensitive_key(name) && !value.is_number() {
            self.fields
                .insert(name.to_owned(), Value::String("[redacted]".into()));
            return;
        }
        if name == "message"
            && let Value::String(text) = value
        {
            self.message = Some(truncate_str(&text, MAX_FIELD_LEN));
            return;
        }
        let cleaned = match value {
            Value::String(text) if name == "exception.stacktrace" => {
                Value::String(truncate_str(&text, MAX_STACK_LEN))
            }
            Value::String(text) => Value::String(truncate_str(&text, MAX_FIELD_LEN)),
            other => other,
        };
        self.fields.insert(name.to_owned(), cleaned);
    }
}

fn truncate_str(input: &str, limit: usize) -> String {
    if input.len() <= limit {
        return input.to_owned();
    }
    let mut end = limit;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &input[..end])
}

impl Visit for FieldCollector {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.record_value(field.name(), Value::String(format!("{value:?}")));
    }

    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        self.record_value(field.name(), Value::String(value.to_owned()));
    }

    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.record_value(field.name(), Value::from(value));
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        self.record_value(field.name(), Value::from(value));
    }

    fn record_f64(&mut self, field: &tracing::field::Field, value: f64) {
        self.record_value(field.name(), Value::from(value));
    }

    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.record_value(field.name(), Value::from(value));
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn active_trace_ids() -> (Option<String>, Option<String>) {
    use opentelemetry::trace::TraceContextExt;
    use tracing_opentelemetry::OpenTelemetrySpanExt;
    let ctx = tracing::Span::current().context();
    let span_ref = ctx.span();
    let sc = span_ref.span_context();
    if sc.is_valid() {
        (
            Some(sc.trace_id().to_string()),
            Some(sc.span_id().to_string()),
        )
    } else {
        (None, None)
    }
}

pub(crate) struct RingLayer;

impl<S> Layer<S> for RingLayer
where
    S: Subscriber + for<'lookup> LookupSpan<'lookup>,
{
    fn on_new_span(&self, attrs: &span::Attributes<'_>, id: &span::Id, ctx: Context<'_, S>) {
        if let Some(span) = ctx.span(id) {
            let mut collector = FieldCollector::new();
            attrs.record(&mut collector);
            span.extensions_mut().insert(SpanData {
                started: Instant::now(),
                fields: collector.fields,
            });
        }
    }

    fn on_record(&self, id: &span::Id, values: &span::Record<'_>, ctx: Context<'_, S>) {
        if let Some(span) = ctx.span(id) {
            let mut collector = FieldCollector::new();
            values.record(&mut collector);
            if let Some(data) = span.extensions_mut().get_mut::<SpanData>() {
                for (k, v) in collector.fields {
                    data.fields.insert(k, v);
                }
            }
        }
    }

    fn on_close(&self, id: span::Id, ctx: Context<'_, S>) {
        let Some(store) = GLOBAL_RING.get() else {
            return;
        };
        let Some(span) = ctx.span(&id) else {
            return;
        };
        let target = span.metadata().target();
        if !should_capture_target(target) {
            return;
        }
        let (duration_ms, fields) = span
            .extensions()
            .get::<SpanData>()
            .map(|data| {
                (
                    Some((data.started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0),
                    data.fields.clone(),
                )
            })
            .unwrap_or((None, Map::new()));
        if target == crate::plugin::TARGET
            && fields.get("plugin.outcome").is_some_and(|v| v == "ok")
            && duration_ms.is_some_and(|ms| ms < SLOW_CALL_MS)
        {
            return;
        }
        let (trace_id, span_id) = active_trace_ids();
        store.push(TelemetryEvent {
            seq: 0,
            timestamp_ms: now_ms(),
            service: store.service.clone(),
            kind: "span",
            level: span.metadata().level().as_str().to_ascii_lowercase(),
            target: target.to_owned(),
            name: span.name().to_owned(),
            message: None,
            duration_ms,
            trace_id,
            span_id,
            fields,
        });
    }

    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let Some(store) = GLOBAL_RING.get() else {
            return;
        };
        let target = event.metadata().target();
        if !should_capture_target(target) {
            return;
        }
        let mut collector = FieldCollector::new();
        event.record(&mut collector);
        let (trace_id, span_id) = active_trace_ids();
        store.push(TelemetryEvent {
            seq: 0,
            timestamp_ms: now_ms(),
            service: store.service.clone(),
            kind: "log",
            level: event.metadata().level().as_str().to_ascii_lowercase(),
            target: target.to_owned(),
            name: event.metadata().name().to_owned(),
            message: collector.message,
            duration_ms: None,
            trace_id,
            span_id,
            fields: collector.fields,
        });
    }
}

fn should_capture_target(target: &str) -> bool {
    target.starts_with("server")
        || target.starts_with("tokamaq")
        || target.starts_with("engine")
        || target.starts_with("host")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_fields_are_redacted() {
        let mut collector = FieldCollector::new();
        collector.record_value("authorization", Value::String("Bearer secret".into()));
        collector.record_value("access_token", Value::String("abc".into()));
        collector.record_value("table", Value::String("threads".into()));
        assert_eq!(collector.fields["authorization"], "[redacted]");
        assert_eq!(collector.fields["access_token"], "[redacted]");
        assert_eq!(collector.fields["table"], "threads");
        collector.record_value("input_tokens", Value::from(1200));
        assert_eq!(collector.fields["input_tokens"], 1200);
    }
}
