//! Timing for plugin functions, shared by the server and the Runner.
use tracing::{Span, field::Empty};

pub(crate) const TARGET: &str = "tokamaq::plugin";

/// A span for one plugin function call. Finish it with
/// [`plugin_outcome`] or [`plugin_failure`].
pub fn plugin_span(kind: &str, plugin: &str, function: &str) -> Span {
    tracing::info_span!(
        target: TARGET,
        "plugin.call",
        otel.name = format!("{kind} {plugin}/{function}"),
        otel.status_code = Empty,
        plugin.kind = kind,
        plugin.id = plugin,
        plugin.function = function,
        plugin.outcome = Empty,
    )
}

/// `ok`, `error`, or why there is no result without a failure, e.g. `conflict`.
pub fn plugin_outcome(span: &Span, outcome: &str) {
    span.record("plugin.outcome", outcome);
    if outcome == "error" {
        span.record("otel.status_code", "ERROR");
    }
}

/// Mark the call failed and report `error`, which may end with a stack.
/// `plugin` and `function` say where it threw: a function this call ran, or itself.
pub fn plugin_failure(span: &Span, kind: &str, plugin: &str, function: &str, error: &str) {
    plugin_outcome(span, "error");
    let (message, stack) = crate::split_stack(error);
    span.in_scope(|| {
        crate::report_error(&crate::ErrorReport {
            source: &format!("plugin.{kind}"),
            kind: "Error",
            message,
            stack,
            plugin: Some(plugin),
            function: Some(function),
        });
    });
}
