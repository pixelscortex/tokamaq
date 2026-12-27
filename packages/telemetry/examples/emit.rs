//! Sends one of each signal, to check a collector:
//! `TOKAMAQ_OTLP_ENDPOINT=http://127.0.0.1:4318 cargo run -p tokamaq-telemetry --example emit`
use tokamaq_telemetry::{init, plugin_failure, plugin_outcome, plugin_span};

fn main() {
    let _telemetry = init("tokamaq-example");
    let ok = plugin_span("query", "example", "items:list");
    plugin_outcome(&ok, "ok");
    drop(ok);
    let failed = plugin_span("mutation", "example", "items:add");
    plugin_failure(
        &failed,
        "mutation",
        "example",
        "items:add",
        "bad token=abcd1234\n    at add (items.ts:3:1)",
    );
    drop(failed);
    let _ = std::thread::spawn(|| panic!("example panic")).join();
}
