//! Shared OpenTelemetry + tracing initialization and bounded local event ring
//! for Tokamaq Rust executables (`tokamaq-server`, `tokamaq-runner`, `tokamaq-app`).

mod errors;
mod file_sink;
mod plugin;
mod ring;

pub use errors::{ErrorReport, report_error, split_stack};
pub use file_sink::{EXPORT_BYTES, export_jsonl, recent_jsonl, set_dir};
pub use opentelemetry::Context as OtelContext;
pub use plugin::{plugin_failure, plugin_outcome, plugin_span};
pub use ring::{EventsPage, TelemetryEvent, query_events};
pub use tracing;
pub use tracing_opentelemetry::OpenTelemetrySpanExt;

use opentelemetry::{
    global,
    propagation::{Extractor, Injector, TextMapPropagator},
    trace::TracerProvider as _,
};
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::{LogExporter, SpanExporter, WithExportConfig};
use opentelemetry_sdk::{
    Resource, logs::SdkLoggerProvider, propagation::TraceContextPropagator,
    trace::SdkTracerProvider,
};
use std::{collections::HashMap, path::PathBuf};
use tracing_subscriber::{EnvFilter, Layer, layer::SubscriberExt, util::SubscriberInitExt};

/// Shuts down OTLP batch exporters cleanly when dropped.
pub struct TelemetryGuard {
    tracer_provider: Option<SdkTracerProvider>,
    logger_provider: Option<SdkLoggerProvider>,
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        file_sink::flush();
        if let Some(provider) = self.tracer_provider.take() {
            let _ = provider.shutdown();
        }
        if let Some(provider) = self.logger_provider.take() {
            let _ = provider.shutdown();
        }
    }
}

/// Initializes process-wide tracing, W3C trace context propagation, the local
/// diagnostic ring buffer, and optional OTLP/HTTP protobuf export.
///
/// Logs go to `stderr` (never `stdout`) so stdout-based readiness protocols
/// remain clean. OTLP export activates when `TOKAMAQ_OTLP_ENDPOINT` or
/// `OTEL_EXPORTER_OTLP_ENDPOINT` is set (e.g. `http://127.0.0.1:4318`).
pub fn init(service_name: &'static str) -> TelemetryGuard {
    init_with_dir(
        service_name,
        std::env::var_os("TOKAMAQ_TELEMETRY_DIR").map(PathBuf::from),
    )
}

/// Initialize tracing, optionally persisting redacted events to a dedicated directory.
pub fn init_with_dir(service_name: &'static str, dir: Option<PathBuf>) -> TelemetryGuard {
    if let Some(dir) = dir {
        set_dir(dir);
    }
    ring::init_ring(service_name);
    global::set_text_map_propagator(TraceContextPropagator::new());

    let otlp_endpoint = std::env::var("TOKAMAQ_OTLP_ENDPOINT")
        .or_else(|_| std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT"))
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty());

    let (tracer_provider, logger_provider) = otlp_endpoint
        .as_deref()
        .map(|endpoint| build_otlp_providers(service_name, endpoint))
        .unwrap_or((None, None));

    let env_filter = EnvFilter::try_from_env("TOKAMAQ_LOG")
        .or_else(|_| EnvFilter::try_from_default_env())
        .unwrap_or_else(|_| {
            EnvFilter::new("warn,server=info,tokamaq=info,engine=info,tokamaq::error=off")
        });

    let stderr_layer = tracing_subscriber::fmt::layer()
        .with_writer(std::io::stderr)
        .with_target(true)
        .compact()
        .with_filter(env_filter);

    let otel_trace_layer = tracer_provider.as_ref().map(|provider| {
        let tracer = provider.tracer(service_name);
        tracing_opentelemetry::layer()
            .with_tracer(tracer)
            .with_filter(EnvFilter::new(
                "info,server=debug,tokamaq=debug,engine=info",
            ))
    });

    let otel_log_layer = logger_provider.as_ref().map(|provider| {
        OpenTelemetryTracingBridge::new(provider)
            .with_filter(EnvFilter::new("info,server=info,tokamaq=info,engine=info"))
    });

    let _ = tracing_subscriber::registry()
        .with(ring::RingLayer)
        .with(stderr_layer)
        .with(otel_trace_layer)
        .with(otel_log_layer)
        .try_init();
    errors::install_panic_hook();

    TelemetryGuard {
        tracer_provider,
        logger_provider,
    }
}

fn build_otlp_providers(
    service_name: &'static str,
    base_endpoint: &str,
) -> (Option<SdkTracerProvider>, Option<SdkLoggerProvider>) {
    let resource = Resource::builder().with_service_name(service_name).build();

    // Both HTTP builders read OTEL_EXPORTER_OTLP_HEADERS and signal-specific overrides.
    let traces_url = format!("{base_endpoint}/v1/traces");
    let tracer_provider = SpanExporter::builder()
        .with_http()
        .with_endpoint(traces_url)
        .build()
        .ok()
        .map(|exporter| {
            let provider = SdkTracerProvider::builder()
                .with_resource(resource.clone())
                .with_batch_exporter(exporter)
                .build();
            global::set_tracer_provider(provider.clone());
            provider
        });

    let logs_url = format!("{base_endpoint}/v1/logs");
    let logger_provider = LogExporter::builder()
        .with_http()
        .with_endpoint(logs_url)
        .build()
        .ok()
        .map(|exporter| {
            SdkLoggerProvider::builder()
                .with_resource(resource)
                .with_batch_exporter(exporter)
                .build()
        });

    (tracer_provider, logger_provider)
}

struct SingleHeaderExtractor<'a> {
    traceparent: &'a str,
}

impl Extractor for SingleHeaderExtractor<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        key.eq_ignore_ascii_case("traceparent")
            .then_some(self.traceparent)
    }

    fn keys(&self) -> Vec<&str> {
        vec!["traceparent"]
    }
}

/// Validates and extracts an incoming W3C `traceparent` header into an OTel Context.
/// Invalid or malformed values safely yield an empty root context.
pub fn extract_traceparent(traceparent: &str) -> OtelContext {
    let propagator = TraceContextPropagator::new();
    propagator.extract(&SingleHeaderExtractor { traceparent })
}

struct MapInjector(HashMap<String, String>);

impl Injector for MapInjector {
    fn set(&mut self, key: &str, value: String) {
        self.0.insert(key.to_ascii_lowercase(), value);
    }
}

/// Returns the active span's W3C `traceparent` string when inside a valid trace.
pub fn current_traceparent() -> Option<String> {
    let ctx = tracing::Span::current().context();
    let propagator = TraceContextPropagator::new();
    let mut injector = MapInjector(HashMap::new());
    propagator.inject_context(&ctx, &mut injector);
    injector.0.remove("traceparent")
}

/// Propagates `TRACEPARENT` into a child process when inside a valid trace.
pub fn inject_traceparent_env(command: &mut std::process::Command) {
    if let Some(tp) = current_traceparent() {
        command.env("TRACEPARENT", tp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry::trace::TraceContextExt;

    #[test]
    fn valid_traceparent_extracts_context_and_invalid_returns_empty() {
        let valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let ctx = extract_traceparent(valid);
        assert!(ctx.span().span_context().is_valid());
        assert_eq!(
            ctx.span().span_context().trace_id().to_string(),
            "4bf92f3577b34da6a3ce929d0e0e4736"
        );

        let invalid = extract_traceparent("not-a-traceparent");
        assert!(!invalid.span().span_context().is_valid());
    }

    // The batch threads have no Tokio runtime, so an async HTTP client panics
    // there and nothing is ever sent.
    #[test]
    fn otlp_providers_deliver_traces_and_logs() {
        use opentelemetry::{
            logs::{LogRecord as _, Logger as _, LoggerProvider as _},
            trace::Tracer as _,
        };
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (sent, received) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut head = [0; 14];
                stream.read_exact(&mut head).unwrap();
                sent.send(String::from_utf8_lossy(&head).into_owned())
                    .unwrap();
                let _ = stream.read(&mut [0; 16 * 1024]);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            }
        });

        let (tracer_provider, logger_provider) = build_otlp_providers("test", &endpoint);
        let guard = TelemetryGuard {
            tracer_provider,
            logger_provider,
        };
        let tracer = guard.tracer_provider.as_ref().unwrap().tracer("test");
        drop(tracer.start("span"));
        let logger = guard.logger_provider.as_ref().unwrap().logger("test");
        let mut record = logger.create_log_record();
        record.set_body("log".into());
        logger.emit(record);
        drop(guard);

        let wait = std::time::Duration::from_secs(5);
        let mut paths = [
            received.recv_timeout(wait).unwrap(),
            received.recv_timeout(wait).unwrap(),
        ];
        paths.sort();
        assert!(paths[0].starts_with("POST /v1/logs"), "{paths:?}");
        assert!(paths[1].starts_with("POST /v1/trace"), "{paths:?}");
    }
}
